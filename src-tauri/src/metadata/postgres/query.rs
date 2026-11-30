use super::QUERY_TIMEOUT;
use std::time::Duration;
use tokio_postgres::Client;

pub(in crate::metadata) fn catalog_error(error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") => {
            "Authentication failed. Check the username, password and server access rules."
        }
        Some("3D000") => "Database does not exist or is not accessible.",
        Some("57014") => "Reading object metadata timed out or was cancelled by the server.",
        Some("42501") => "The account is not allowed to read PostgreSQL catalog metadata.",
        Some(_) => "PostgreSQL rejected the metadata query. Check database permissions.",
        None => "Could not reach PostgreSQL to read object metadata. Check the host, network and TLS settings.",
    }
    .into()
}

pub(in crate::metadata) async fn query(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, String> {
    tokio::time::timeout(QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
        .map_err(catalog_error)
}

/// Submit a query whose client-side inactivity budget is owned by `pipeline`.
/// The connection also enforces PostgreSQL's per-statement timeout.
pub(in crate::metadata) async fn query_for_pipeline(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, String> {
    client.query(sql, params).await.map_err(catalog_error)
}

/// Pipeline a bounded batch without spawning detached work. A reply resets
/// the inactivity budget for queued statements; result order stays stable.
pub(in crate::metadata) async fn pipeline<F, T, const N: usize>(
    requests: [F; N],
    timeout_message: &str,
) -> [Result<T, String>; N]
where
    F: std::future::Future<Output = Result<T, String>>,
{
    pipeline_with_timeout(requests, QUERY_TIMEOUT, timeout_message).await
}

async fn pipeline_with_timeout<F, T, const N: usize>(
    requests: [F; N],
    budget: Duration,
    timeout_message: &str,
) -> [Result<T, String>; N]
where
    F: std::future::Future<Output = Result<T, String>>,
{
    use futures_util::{stream::FuturesUnordered, StreamExt};
    let mut pending: FuturesUnordered<_> = requests
        .into_iter()
        .enumerate()
        .map(|(index, request)| async move { (index, request.await) })
        .collect();
    let mut results: [Option<Result<T, String>>; N] = std::array::from_fn(|_| None);
    while !pending.is_empty() {
        match tokio::time::timeout(budget, pending.next()).await {
            Ok(Some((index, result))) => results[index] = Some(result),
            _ => break,
        }
    }
    results.map(|result| result.unwrap_or_else(|| Err(timeout_message.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_pipeline_starts_every_request_before_any_reply() {
        use std::cell::Cell;
        let started = Cell::new(0);
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 4, _>(|value| {
            let (send, receive) = tokio::sync::oneshot::channel::<()>();
            replies.push(send);
            let started = &started;
            async move {
                started.set(started.get() + 1);
                receive.await.unwrap();
                Ok(value)
            }
        });
        let batch = pipeline(requests, "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        assert_eq!(
            started.get(),
            4,
            "an independent query waits for an earlier reply"
        );
        for reply in replies.into_iter().rev() {
            reply.send(()).unwrap();
        }
        assert_eq!(batch.await, [Ok(0), Ok(1), Ok(2), Ok(3)]);
    }

    #[tokio::test]
    async fn catalog_pipeline_retains_errors_and_waits_for_remaining_replies() {
        let (send, receive) = tokio::sync::oneshot::channel();
        let mut receive = Some(receive);
        let requests = std::array::from_fn::<_, 3, _>(|index| {
            let reply = if index == 1 { receive.take() } else { None };
            async move {
                if let Some(reply) = reply {
                    reply.await.unwrap()
                } else if index == 0 {
                    Err("denied".into())
                } else {
                    Ok(30)
                }
            }
        });
        let batch = pipeline(requests, "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        send.send(Ok(20)).unwrap();
        assert_eq!(batch.await, [Err("denied".into()), Ok(20), Ok(30)]);
    }

    #[tokio::test]
    async fn dropping_catalog_pipeline_drops_pending_requests() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 3, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<()>();
            replies.push(send);
            async move {
                let _ = receive.await;
                Ok(())
            }
        });
        {
            let batch = pipeline(requests, "Timed out");
            tokio::pin!(batch);
            assert!(futures_util::poll!(&mut batch).is_pending());
        }
        assert!(replies.iter().all(tokio::sync::oneshot::Sender::is_closed));
    }

    #[tokio::test]
    async fn catalog_pipeline_allows_serial_replies_within_each_inactivity_budget() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 3, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<Result<usize, String>>();
            replies.push(send);
            async move { receive.await.unwrap() }
        });
        let batch = pipeline_with_timeout(requests, Duration::from_millis(100), "Timed out");
        tokio::pin!(batch);
        assert!(futures_util::poll!(&mut batch).is_pending());
        // Three replies span 180 ms, with only 60 ms of silence between them.
        for (index, reply) in replies.into_iter().enumerate() {
            tokio::time::sleep(Duration::from_millis(60)).await;
            reply.send(Ok(index)).unwrap();
            let result = futures_util::poll!(&mut batch);
            if index < 2 {
                assert!(
                    result.is_pending(),
                    "queued requests lost their inactivity budget"
                );
            } else {
                assert_eq!(result, std::task::Poll::Ready([Ok(0), Ok(1), Ok(2)]));
            }
        }
    }

    #[tokio::test]
    async fn catalog_pipeline_times_out_silent_requests_and_keeps_completed_replies() {
        let mut replies = Vec::new();
        let requests = std::array::from_fn::<_, 8, _>(|_| {
            let (send, receive) = tokio::sync::oneshot::channel::<Result<usize, String>>();
            replies.push(send);
            async move { receive.await.unwrap() }
        });
        replies.remove(0).send(Ok(10)).unwrap();
        let results = tokio::time::timeout(
            Duration::from_millis(200),
            pipeline_with_timeout(requests, Duration::from_millis(50), "Timed out"),
        )
        .await
        .expect("a silent batch must stop within one inactivity budget");
        assert_eq!(results[0], Ok(10));
        assert!(results[1..]
            .iter()
            .all(|result| result == &Err("Timed out".into())));
        assert!(replies.iter().all(tokio::sync::oneshot::Sender::is_closed));
    }
}
