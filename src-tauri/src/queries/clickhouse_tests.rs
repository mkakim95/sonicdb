use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn fixture(response: String) -> (ConnectionDraft, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut buf = [0; 4096];
        loop {
            let n = socket.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            request.extend_from_slice(&buf[..n]);
            if let Some(end) = request.windows(4).position(|x| x == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
                let len = headers
                    .lines()
                    .find_map(|x| x.strip_prefix("content-length: "))
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                if request.len() >= end + 4 + len {
                    break;
                }
            }
        }
        let request_text = String::from_utf8_lossy(&request);
        let target = request_text
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
        let query_id = url
            .query_pairs()
            .find(|(k, _)| k == "query_id")
            .unwrap()
            .1
            .to_string();
        let response = response.replace(
            "X-ClickHouse-Query-Id: fixture",
            &format!("X-ClickHouse-Query-Id: {query_id}"),
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        String::from_utf8(request).unwrap()
    });
    (draft, task)
}
fn response(body: &str, extra: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nX-ClickHouse-Query-Id: fixture\r\n{extra}\r\n{body}",body.len())
}
#[tokio::test]
async fn query_transport_is_bounded_authenticated_and_session_checked() {
    let (mut draft, server) = fixture(response("", "")).await;
    draft.database = "db & query=bad".into();
    let adapter = ClickHouseSession::connect(&draft, "fixture-secret")
        .await
        .unwrap();
    adapter
        .request("SELECT 1", "fixture", true, true)
        .await
        .unwrap();
    let request = server.await.unwrap();
    let first = request.lines().next().unwrap();
    assert!(first.contains("database=db+%26+query%3Dbad"));
    assert!(first.contains("session_id="));
    assert!(first.contains("session_check=1"));
    assert!(first.contains("default_format=Null"));
    assert!(first.contains("max_result_rows=100000"));
    assert!(!first.contains("fixture-secret"));
    assert!(request
        .to_lowercase()
        .contains("x-clickhouse-key: fixture-secret"));
    assert!(request.ends_with("SELECT 1"));
}
#[tokio::test]
async fn http_200_exception_and_nonempty_body_are_never_success() {
    for (body, header) in [
        ("Code: 60. DB::Exception", ""),
        ("", "X-ClickHouse-Exception-Code: 60\r\n"),
        ("1\n", ""),
    ] {
        let (draft, server) = fixture(response(body, header)).await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert!(adapter
            .request("SELECT 1", "fixture", true, false)
            .await
            .is_err());
        server.await.unwrap();
    }
}
#[tokio::test]
async fn cancellation_uses_independent_request_without_session_lock() {
    let (draft, server) = fixture(response("", "")).await;
    let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
    adapter.kill("unique-safe-id").await.unwrap();
    let request = server.await.unwrap();
    assert!(!request.lines().next().unwrap().contains("session_id"));
    assert!(request.ends_with("KILL QUERY WHERE query_id = 'unique-safe-id' SYNC FORMAT Null"));
}

fn control() -> Arc<QueryControl> {
    Arc::new(QueryControl::new(Arc::new(std::sync::Mutex::new(
        SessionSnapshot {
            profile_id: uuid::Uuid::new_v4().to_string(),
            engine: crate::connections::model::Engine::ClickHouse,
            activity: Activity::Running,
            transaction: Transaction::None,
            affinity: Affinity::Clean,
            connected: true,
            query_id: None,
            transaction_started_at: None,
            capabilities: vec![],
        },
    ))))
}
fn live_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("NIMBLEDB_TEST_CH_PORT")
        .expect("disposable CH port")
        .parse()
        .unwrap();
    draft.tls_mode = TlsMode::Disable;
    draft.username = "nimbledb".into();
    draft.database = "default".into();
    draft
}
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_session_state_and_expiration_detection() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
        .await
        .unwrap();
    for sql in [
        "CREATE TEMPORARY TABLE session_test (n UInt64)",
        "INSERT INTO session_test VALUES (42)",
        "SELECT throwIf(count() != 1) FROM session_test",
    ] {
        let result = session
            .execute(sql, &uuid::Uuid::new_v4().to_string(), control())
            .await;
        assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    }
    let mut separate = ClickHouseSession::connect(&draft, "nimbledb-test-only")
        .await
        .unwrap();
    let result = separate
        .execute(
            "SELECT * FROM session_test",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Failed);
    // A missing established ID is the exact protocol condition after server expiry.
    session.session_id = uuid::Uuid::new_v4().to_string();
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Failed);
    assert!(!result.reusable);
}
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_cancel_timeout_and_reuse() {
    let mut draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
        .await
        .unwrap();
    let initial = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(initial.status, QueryStatus::Completed, "{initial:?}");
    let cancel = control();
    let signal = cancel.clone();
    let task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        signal.cancel();
    });
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            cancel,
        )
        .await;
    task.await.unwrap();
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(result.reusable, "{result:?}");
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    draft.query_timeout_seconds = 1;
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
        .await
        .unwrap();
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert!(
        matches!(result.status, QueryStatus::TimedOut | QueryStatus::Failed),
        "{result:?}"
    );
    assert!(result.message.len() < 1024);
}

#[tokio::test]
async fn verified_cancel_and_timeout_are_distinct_from_transport_failure() {
    for (code, status) in [(394, QueryStatus::Cancelled), (159, QueryStatus::TimedOut)] {
        let (draft, server) = fixture(
            response(
                "safe test exception",
                &format!("X-ClickHouse-Exception-Code: {code}\r\n"),
            )
            .replace("200 OK", "500 Internal Server Error"),
        )
        .await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        let error = adapter
            .request("SELECT 1", "fixture", true, true)
            .await
            .unwrap_err();
        assert_eq!(error.status, status);
        assert!(error.session_confirmed);
        server.await.unwrap();
    }
    let (draft, server) =
        fixture(response("bad framing", "").replace("Content-Length: 11", "Content-Length: 100"))
            .await;
    let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
    let error = adapter
        .request("SELECT 1", "fixture", true, true)
        .await
        .unwrap_err();
    assert!(!error.session_confirmed);
    server.await.unwrap();
}
