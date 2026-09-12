use super::{model::*, summary};
use crate::connections::model::{ConnectionDraft, TlsMode};
use std::{sync::Arc, time::Duration};

#[derive(Debug)]
struct RequestFailure {
    status: QueryStatus,
    message: String,
    session_confirmed: bool,
}
impl From<String> for RequestFailure {
    fn from(message: String) -> Self {
        Self {
            status: QueryStatus::Failed,
            message,
            session_confirmed: false,
        }
    }
}
impl From<&str> for RequestFailure {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

pub struct ClickHouseSession {
    client: reqwest::Client,
    draft: ConnectionDraft,
    password: String,
    session_id: String,
    established: bool,
}
impl ClickHouseSession {
    pub async fn connect(draft: &ConnectionDraft, password: &str) -> Result<Self, String> {
        draft.validate()?;
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(draft.connect_timeout_seconds))
            .pool_max_idle_per_host(1);
        if let Some(pem) = &draft.ca_certificate_pem {
            builder = builder.add_root_certificate(
                reqwest::Certificate::from_pem(pem.as_bytes())
                    .map_err(|_| "Invalid CA certificate.")?,
            );
        }
        Ok(Self {
            client: builder
                .build()
                .map_err(|_| "Could not initialize verified HTTP transport.")?,
            draft: draft.clone(),
            password: password.into(),
            session_id: uuid::Uuid::new_v4().to_string(),
            established: false,
        })
    }
    fn url(&self, query_id: &str, session: bool, check: bool) -> Result<reqwest::Url, String> {
        let scheme = if self.draft.tls_mode == TlsMode::Disable {
            "http"
        } else {
            "https"
        };
        let mut url = reqwest::Url::parse(&format!("{scheme}://localhost/")).unwrap();
        let host = if self.draft.host.contains(':') {
            format!("[{}]", self.draft.host)
        } else {
            self.draft.host.clone()
        };
        url.set_host(Some(&host))
            .map_err(|_| "Invalid ClickHouse host.")?;
        url.set_port(Some(self.draft.port))
            .map_err(|_| "Invalid ClickHouse port.")?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .append_pair("database", &self.draft.database)
                .append_pair("query_id", query_id)
                .append_pair("default_format", "Null")
                .append_pair("wait_end_of_query", "1")
                .append_pair("buffer_size", "65536")
                .append_pair(
                    "max_execution_time",
                    &self.draft.query_timeout_seconds.to_string(),
                )
                .append_pair("max_result_rows", "100000")
                .append_pair("max_result_bytes", "67108864")
                .append_pair("result_overflow_mode", "throw")
                .append_pair("cancel_http_readonly_queries_on_client_close", "1");
            if session {
                pairs
                    .append_pair("session_id", &self.session_id)
                    .append_pair("session_timeout", "60")
                    .append_pair("session_check", if check { "1" } else { "0" });
            }
        }
        Ok(url)
    }
    async fn request(
        &self,
        sql: &str,
        query_id: &str,
        session: bool,
        check: bool,
    ) -> Result<u64, RequestFailure> {
        let mut response = self
            .client
            .post(self.url(query_id, session, check)?)
            .header("X-ClickHouse-User", &self.draft.username)
            .header("X-ClickHouse-Key", &self.password)
            .body(sql.to_owned())
            .send()
            .await
            .map_err(http_error)?;
        if response
            .headers()
            .get("X-ClickHouse-Query-Id")
            .and_then(|v| v.to_str().ok())
            != Some(query_id)
        {
            return Err("The response could not be verified as this ClickHouse query.".into());
        }
        let exception = response
            .headers()
            .get("X-ClickHouse-Exception-Code")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|code| *code != 0);
        if !response.status().is_success() || exception.is_some() {
            let http_status = response.status().as_u16();
            // Prove that this request finished; incomplete bodies never free a logical session.
            // Discard exception detail instead of reflecting SQL, values or secrets to the UI.
            let mut received = 0;
            while let Some(chunk) = response.chunk().await.map_err(http_error)? {
                received += chunk.len();
                if received > 8192 {
                    return Err("ClickHouse error response exceeded the safety limit. Session completion is unverified.".into());
                }
            }
            let status = match exception {
                Some(394) => QueryStatus::Cancelled,
                Some(159) => QueryStatus::TimedOut,
                _ => QueryStatus::Failed,
            };
            let message=match exception {
                Some(394)=>"ClickHouse confirmed query cancellation.".to_string(),
                Some(159)=>"ClickHouse query timeout reached.".to_string(),
                Some(code)=>format!("ClickHouse rejected the query (code {code}). Check SQL, permissions and session expiration; disconnect before retrying."),
                None=>format!("ClickHouse rejected the query (HTTP {http_status}). Completion is unverified; disconnect before retrying."),
            };
            return Err(RequestFailure {
                status,
                message,
                session_confirmed: matches!(exception, Some(394 | 159)),
            });
        }
        // Null output retains no row data. This tiny metadata header is not a JSON result stream.
        let rows = response
            .headers()
            .get("X-ClickHouse-Summary")
            .filter(|v| v.len() <= 4096)
            .and_then(|v| serde_json::from_slice::<serde_json::Value>(v.as_bytes()).ok())
            .and_then(|v| {
                v.get("read_rows")
                    .and_then(|v| v.as_str())
                    .and_then(|v| v.parse::<u64>().ok())
            })
            .unwrap_or(0);
        while let Some(chunk) = response.chunk().await.map_err(http_error)? {
            if !chunk.is_empty() {
                return Err("Unexpected query output or late ClickHouse exception. This block supports execution summaries only; remove explicit FORMAT clauses. Completion is unverified.".into());
            }
        }
        Ok(rows)
    }
    async fn kill(&self, query_id: &str) -> Result<(), String> {
        // query_id is generated/validated by the manager, never SQL supplied by a user.
        if !query_id
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || v == b'-')
        {
            return Err("Invalid cancellation identifier.".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let sql = format!("KILL QUERY WHERE query_id = '{query_id}' SYNC FORMAT Null");
        tokio::time::timeout(
            Duration::from_secs(5),
            self.request(&sql, &id, false, false),
        )
        .await
        .map_err(|_| "ClickHouse cancellation timed out.")?
        .map_err(|error| error.message)?;
        Ok(())
    }
    pub async fn execute(
        &mut self,
        sql: &str,
        query_id: &str,
        control: Arc<QueryControl>,
    ) -> ExecutionSummary {
        control.state.lock().unwrap().affinity = Affinity::Unknown;
        let result = {
            let request = self.request(sql, query_id, true, self.established);
            tokio::pin!(request);
            let deadline =
                tokio::time::sleep(Duration::from_secs(self.draft.query_timeout_seconds));
            tokio::pin!(deadline);
            let initial = tokio::select! {
                result=&mut request=>Ok(result),
                _=control.cancelled()=>Err(QueryStatus::Cancelled),
                _=&mut deadline=>Err(QueryStatus::TimedOut),
            };
            if let Ok(result) = initial {
                match result {
                    Ok(rows) => ExecutionSummary {
                        status: QueryStatus::Completed,
                        rows_seen: rows,
                        message: "Query completed. Row preview is not available yet.".into(),
                        reusable: true,
                    },
                    Err(error) => summary(
                        error.status,
                        &error.message,
                        self.established && error.session_confirmed,
                    ),
                }
            } else {
                let stop = initial.unwrap_err();
                control.activity(Activity::Cancelling);
                let killed = self.kill(query_id).await.is_ok();
                control.activity(Activity::Draining);
                let drained = tokio::time::timeout(Duration::from_secs(5), &mut request).await;
                let confirmed = match drained {
                    Ok(Ok(_)) => true,
                    Ok(Err(error)) => error.session_confirmed,
                    Err(_) => false,
                };
                let reusable = killed && confirmed && self.established;
                let message = if !reusable {
                    "Query stopped locally; server cancellation or session state could not be confirmed. The session was closed. Disconnect before retrying."
                } else if stop == QueryStatus::TimedOut {
                    "Query timeout reached. Cancellation requested; query may have completed before cancellation."
                } else {
                    "Cancellation requested; query may have completed before cancellation."
                };
                summary(stop, message, reusable)
            }
        };
        if result.status == QueryStatus::Completed {
            self.established = true;
        }
        result
    }
}
fn http_error(error: reqwest::Error) -> String {
    if error.is_timeout(){"ClickHouse request timed out. Completion is unverified."}
    else {"ClickHouse transport failed. Check host, network and verified TLS settings. Completion is unverified."}.into()
}
#[cfg(test)]
#[path = "clickhouse_tests.rs"]
mod tests;
