mod binary;
use super::{model::*, summary};
use crate::connections::clickhouse_transport::{
    clickhouse_client, clickhouse_url, open_clickhouse_forwarder,
};
use crate::connections::model::ConnectionDraft;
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

/// What a request is allowed to send back, which decides both the output
/// format asked for and how the body is consumed.
enum Reply<'a> {
    /// Nothing at all: cancellation control and readiness checks.
    Empty,
    /// Typed rows, decoded into the result store as they stream in.
    Rows(&'a Arc<QueryControl>),
    /// One short value this session reads for its own bookkeeping.
    Scalar(&'a mut String),
}

pub struct ClickHouseSession {
    client: reqwest::Client,
    forwarder: Option<crate::ssh::forward::Forwarder>,
    draft: ConnectionDraft,
    password: String,
    session_id: String,
    established: bool,
    /// Where the server-side session is, as far as this side knows: the
    /// profile's database once the session has been opened, and whatever a
    /// `USE` moved it to afterwards. `None` before the session exists, and
    /// again after a move that could not be read back.
    database: Option<String>,
    /// Where the last statement was submitted, which is where it ran even if
    /// it was the `USE` that moved the session somewhere else.
    ran_in: Option<String>,
}
impl ClickHouseSession {
    #[cfg(test)]
    pub async fn connect(draft: &ConnectionDraft, password: &str) -> Result<Self, String> {
        Self::connect_with_tunnel(draft, password, None).await
    }

    pub async fn connect_with_tunnel(
        draft: &ConnectionDraft,
        password: &str,
        tunnel: Option<crate::ssh::SshLease>,
    ) -> Result<Self, String> {
        draft.validate()?;
        if draft.ssh.is_some() && tunnel.is_none() {
            return Err("The SSH tunnel was not opened.".into());
        }
        let forwarder = if let Some(tunnel) = tunnel {
            open_clickhouse_forwarder(
                draft,
                Some(&tunnel),
                Duration::from_secs(draft.connect_timeout_seconds),
            )
            .await?
        } else {
            None
        };
        let builder = clickhouse_client(
            draft,
            forwarder.as_ref(),
            Duration::from_secs(draft.connect_timeout_seconds),
            None,
            1,
        )?;
        Ok(Self {
            forwarder,
            client: builder
                .build()
                .map_err(|_| "Could not initialize verified HTTP transport.")?,
            draft: draft.clone(),
            password: password.into(),
            session_id: uuid::Uuid::new_v4().to_string(),
            established: false,
            database: None,
            ran_in: None,
        })
    }
    fn url(&self, query_id: &str, session: bool, check: bool) -> Result<reqwest::Url, String> {
        // No `database` parameter. ClickHouse applies it to the single query it
        // arrives with and leaves the session where it was, so re-sending it on
        // every request would quietly undo a `USE` the user ran and point the
        // next statement at another database. `open_session` puts the session
        // on the profile's database once, and the server owns it from then on.
        // The name travels as a query parameter for that one statement to
        // substitute; the prefix keeps it from colliding with a parameter of
        // the user's own, and every other statement ignores it.
        let mut url = clickhouse_url(&self.draft, "", query_id)?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .append_pair("param_nimbledb_database", &self.draft.database)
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
        self.request_data(sql, query_id, session, check, Reply::Empty)
            .await
    }
    async fn request_data(
        &self,
        sql: &str,
        query_id: &str,
        session: bool,
        check: bool,
        reply: Reply<'_>,
    ) -> Result<u64, RequestFailure> {
        let mut url = self.url(query_id, session, check)?;
        // The base URL is built to suppress output; a reply that carries
        // content replaces the parameters that suppress it.
        match &reply {
            Reply::Empty => {}
            Reply::Rows(_) => replace_params(
                &mut url,
                &[
                    ("default_format", "RowBinaryWithNamesAndTypes"),
                    ("wait_end_of_query", "0"),
                    ("max_result_rows", "1000000"),
                    ("max_result_bytes", "268435456"),
                ],
            ),
            Reply::Scalar(_) => replace_params(
                &mut url,
                &[
                    ("default_format", "TabSeparatedRaw"),
                    ("max_result_rows", "1"),
                    ("max_result_bytes", &SCALAR_LIMIT.to_string()),
                ],
            ),
        }
        let mut response = self
            .client
            .post(url)
            .header("X-ClickHouse-User", &self.draft.username)
            .header("X-ClickHouse-Key", &self.password)
            .body(sql.to_owned())
            .send()
            .await
            .map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })?;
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
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })? {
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

        let control = match reply {
            Reply::Rows(control) => Some(control),
            Reply::Scalar(text) => {
                let mut received = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|error| {
                    self.forwarder
                        .as_ref()
                        .and_then(|forwarder| forwarder.error())
                        .map_or_else(|| http_error(error), Into::into)
                })? {
                    if received.len().saturating_add(chunk.len()) > SCALAR_LIMIT {
                        return Err("ClickHouse returned more than this session asked for.".into());
                    }
                    received.extend_from_slice(&chunk);
                }
                *text = String::from_utf8(received)
                    .map_err(|_| "ClickHouse returned a value this session could not read.")?;
                return Ok(0);
            }
            Reply::Empty => None,
        };
        if let Some(control) = control {
            let tag = response
                .headers()
                .get("X-ClickHouse-Exception-Tag")
                .and_then(|v| v.to_str().ok())
                .filter(|v| v.len() == 16 && v.bytes().all(|b| b.is_ascii_alphanumeric()))
                .map(str::to_owned);
            let format = response
                .headers()
                .get("X-ClickHouse-Format")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let tag=tag.ok_or("ClickHouse server does not provide verified streaming exception tags. Typed results require X-ClickHouse-Exception-Tag support.")?;
            if format
                .as_deref()
                .is_some_and(|v| v != "RowBinaryWithNamesAndTypes")
            {
                return Err("Unsupported ClickHouse output format. Use RowBinaryWithNamesAndTypes or omit FORMAT.".into());
            }
            let mut scanner = Some(ExceptionScanner::new(tag));
            let mut decoder = binary::Decoder::default();
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })? {
                if chunk.is_empty() {
                    continue;
                }
                if format.as_deref() != Some("RowBinaryWithNamesAndTypes") {
                    return Err("Unsupported ClickHouse output format. Use RowBinaryWithNamesAndTypes or omit FORMAT.".into());
                }
                let scanner=scanner.as_mut().ok_or("ClickHouse server does not provide verified streaming exception tags. Typed results require a server with X-ClickHouse-Exception-Tag support.")?;
                let safe = match scanner.feed(&chunk) {
                    Ok(safe) => safe,
                    Err(_) => return Err(drain_tagged_exception(&mut response, scanner).await),
                };
                decoder.feed(&safe, &mut |event| {
                    let keep = match event {
                        binary::Event::Columns(columns) => control.columns(columns),
                        binary::Event::Row(row) => control.row(row),
                    };
                    if !keep || control.row_limit() {
                        control.limit("Automatic row or decoded-memory limit reached.");
                        control.stop_at_limit();
                        false
                    } else {
                        true
                    }
                })?;
            }
            if let Some(scanner) = scanner {
                decoder.feed(&scanner.tail, &mut |event| {
                    let keep = match event {
                        binary::Event::Columns(columns) => control.columns(columns),
                        binary::Event::Row(row) => control.row(row),
                    };
                    if !keep || control.row_limit() {
                        control.limit("Automatic row or decoded-memory limit reached.");
                        control.stop_at_limit();
                        false
                    } else {
                        true
                    }
                })?;
            }
            if format.is_some() {
                decoder.finish()?;
            }
            Ok(decoder.rows)
        } else {
            // Dedicated cancellation control requests explicitly use FORMAT Null.
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                self.forwarder
                    .as_ref()
                    .and_then(|forwarder| forwarder.error())
                    .map_or_else(|| http_error(error), Into::into)
            })? {
                if !chunk.is_empty() {
                    return Err(
                        "Unexpected cancellation response or late ClickHouse exception.".into(),
                    );
                }
            }
            Ok(0)
        }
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
    /// Put the session on the profile's database. This is what a `database`
    /// URL parameter cannot do: the server applies that to one query and keeps
    /// the session where it was, so the database has to be selected inside the
    /// session for the server to remember it — and for a later `USE` by the
    /// user to survive the next request. Runs once, before the first statement.
    async fn open_session(&self) -> Result<(), RequestFailure> {
        let id = uuid::Uuid::new_v4().to_string();
        // session_check is off: this request is what creates the session.
        self.request("USE {nimbledb_database:Identifier}", &id, true, false)
            .await?;
        Ok(())
    }
    /// What the server says the session's current database is. A `USE` leaves
    /// no trace in the response of the statement that ran it, and history has
    /// to name where a statement actually ran. Hex keeps a database name that
    /// contains a tab or a newline from being read as the format's framing.
    async fn read_database(&self) -> Option<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let mut hex = String::new();
        tokio::time::timeout(
            Duration::from_secs(5),
            self.request_data(
                "SELECT hex(currentDatabase())",
                &id,
                true,
                true,
                Reply::Scalar(&mut hex),
            ),
        )
        .await
        .ok()?
        .ok()?;
        let hex = hex.trim();
        if hex.is_empty() || !hex.len().is_multiple_of(2) {
            return None;
        }
        let bytes = (0..hex.len() / 2)
            .map(|at| u8::from_str_radix(&hex[at * 2..at * 2 + 2], 16).ok())
            .collect::<Option<Vec<u8>>>()?;
        String::from_utf8(bytes).ok()
    }
    /// The database the last statement ran in, for its history entry. `None`
    /// while no session has been opened, and after a move this side could not
    /// read back.
    pub fn ran_in(&self) -> Option<String> {
        self.ran_in.clone()
    }
    async fn confirm_existing_session(&self) -> bool {
        let id = uuid::Uuid::new_v4().to_string();
        matches!(
            tokio::time::timeout(
                Duration::from_secs(5),
                self.request("SELECT 1 FORMAT Null", &id, true, true),
            )
            .await,
            Ok(Ok(_))
        )
    }
    pub async fn execute(
        &mut self,
        sql: &str,
        query_id: &str,
        control: Arc<QueryControl>,
    ) -> ExecutionSummary {
        control.state.lock().unwrap().affinity = Affinity::Unknown;
        if !self.established {
            let opened = tokio::select! {
                result=tokio::time::timeout(Duration::from_secs(self.draft.connect_timeout_seconds),self.open_session())=>result,
                _=control.cancelled()=>return summary(QueryStatus::Cancelled,"Cancelled before execution.",false),
            };
            match opened {
                Ok(Ok(())) => {
                    self.established = true;
                    self.database = Some(self.draft.database.clone());
                }
                Ok(Err(error)) => return summary(error.status, &error.message, false),
                Err(_) => {
                    return summary(
                        QueryStatus::Failed,
                        "Opening the ClickHouse session timed out. Check host, network and the profile's database.",
                        false,
                    )
                }
            }
        }
        self.ran_in = self.database.clone();
        let mut needs_session_fence = false;
        let mut result = {
            let request = self.request_data(sql, query_id, true, true, Reply::Rows(&control));
            tokio::pin!(request);
            let deadline =
                tokio::time::sleep(Duration::from_secs(self.draft.query_timeout_seconds));
            tokio::pin!(deadline);
            let initial = tokio::select! {
                result=&mut request=>Ok(result),
                _=control.cancelled()=>Err(QueryStatus::Cancelled),
                _=control.limited()=>Err(QueryStatus::Truncated),
                _=&mut deadline=>Err(QueryStatus::TimedOut),
            };
            if let Ok(result) = initial {
                match result {
                    Ok(rows) => ExecutionSummary {
                        status: if control.is_limited() {
                            QueryStatus::Truncated
                        } else {
                            QueryStatus::Completed
                        },
                        rows_seen: rows,
                        message: "Query completed.".into(),
                        reusable: true,
                        // ClickHouse has no transaction to commit here.
                        committed: false,
                    },
                    Err(error) => summary(error.status, &error.message, error.session_confirmed),
                }
            } else {
                let stop = initial.unwrap_err();
                control.activity(Activity::Cancelling);
                // KILL SYNC may wait for the original HTTP writer to finish.
                // Poll its response concurrently so socket backpressure cannot
                // prevent cancellation from completing. Both remain bounded.
                let kill = self.kill(query_id);
                let drain = async {
                    control.activity(Activity::Draining);
                    tokio::time::timeout(Duration::from_secs(5), &mut request).await
                };
                let (killed, drained) = tokio::join!(kill, drain);
                let killed = killed.is_ok();
                let confirmed = match drained {
                    Ok(Ok(_)) => true,
                    Ok(Err(error)) => error.session_confirmed,
                    Err(_) => false,
                };
                needs_session_fence = killed && !confirmed;
                let reusable = killed && confirmed;
                let message = if !reusable {
                    "Query stopped locally; server cancellation or session state could not be confirmed. The session was closed. Disconnect before retrying."
                } else if stop == QueryStatus::Truncated {
                    "Result truncated at the retained row/decoded-memory limit."
                } else if stop == QueryStatus::TimedOut {
                    "Query timeout reached. Cancellation requested; query may have completed before cancellation."
                } else {
                    "Cancellation requested; query may have completed before cancellation."
                };
                summary(stop, message, reusable)
            }
        };
        // The original request future has been dropped by the scope above.
        // A successful KILL with an incomplete body proves neither result EOF
        // nor session readiness. Verify the *existing* session is unlocked; do
        // not recreate it or upgrade the stopped query to Completed.
        if needs_session_fence && self.confirm_existing_session().await {
            result.reusable = true;
            result.message = if result.status == QueryStatus::Truncated {
                "Result truncated at the retained row/decoded-memory limit."
            } else {
                "Query stopped. Readiness of the existing ClickHouse session was confirmed."
            }
            .into();
        }
        if result.rows_seen == 0 {
            result.rows_seen = control
                .results
                .lock()
                .unwrap()
                .descriptor(&control.result_id)
                .map_or(0, |d| d.rows_retained as u64);
        }
        // `USE` moves the session and says nothing about it in the response of
        // the statement that ran it. Ask, so history names the database the
        // statement actually ran in rather than the one the session opened on.
        if result.reusable && may_change_database(sql) {
            self.database = self.read_database().await;
        }
        result
    }
}

// A tagged late exception is not a successful result. Cancellation/timeout can
// nevertheless leave the logical session reusable, but only after consuming a
// bounded, completely framed HTTP body. Never reflect server exception detail.
async fn drain_tagged_exception(
    response: &mut reqwest::Response,
    scanner: &ExceptionScanner,
) -> RequestFailure {
    let Some(position) = scanner
        .tail
        .windows(scanner.marker.len())
        .position(|v| v == scanner.marker)
    else {
        return "ClickHouse streaming completion is unverified.".into();
    };
    let trailer = &scanner.tail[position + scanner.marker.len()..];
    if trailer.len() > 8192 {
        return "ClickHouse exception trailer exceeded the safety limit.".into();
    }
    let mut trailer = trailer.to_vec();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if trailer.len().saturating_add(chunk.len()) > 8192 {
                    return "ClickHouse exception trailer exceeded the safety limit.".into();
                }
                trailer.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => return http_error(error).into(),
        }
    }
    let code = trailer.strip_prefix(b"Code: ").and_then(|value| {
        let end = value.iter().position(|v| *v == b'.')?;
        let digits = &value[..end];
        if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(digits).ok()?.parse::<u32>().ok()
    });
    match code {
        Some(394) => RequestFailure {
            status: QueryStatus::Cancelled,
            message: "ClickHouse confirmed query cancellation.".into(),
            session_confirmed: true,
        },
        Some(159) => RequestFailure {
            status: QueryStatus::TimedOut,
            message: "ClickHouse query timeout reached.".into(),
            session_confirmed: true,
        },
        _ => "ClickHouse reported a late streaming exception; the result is incomplete.".into(),
    }
}

// Hold enough raw bytes to recognize tagged exception trailers across HTTP chunks.
// Untagged RowBinary EOF alone cannot distinguish aligned error text from rows.
struct ExceptionScanner {
    marker: Vec<u8>,
    tail: Vec<u8>,
}
impl ExceptionScanner {
    fn new(tag: String) -> Self {
        Self {
            marker: format!("\r\n__exception__\r\n{tag}\r\n").into_bytes(),
            tail: Vec::new(),
        }
    }
    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        self.tail.extend_from_slice(bytes);
        if self
            .tail
            .windows(self.marker.len())
            .any(|v| v == self.marker)
        {
            return Err(
                "ClickHouse reported a late streaming exception; the result is incomplete.".into(),
            );
        }
        let emit = self.tail.len().saturating_sub(self.marker.len() - 1);
        Ok(self.tail.drain(..emit).collect())
    }
}
/// A database name is at most 255 bytes and hex doubles it; nothing this
/// session reads back for itself comes close to this.
const SCALAR_LIMIT: usize = 4096;

/// Replace named query parameters, keeping the rest and their order. Appending
/// a second copy instead would leave the server to choose which one wins.
fn replace_params(url: &mut reqwest::Url, replacements: &[(&str, &str)]) {
    let kept = url
        .query_pairs()
        .filter(|(key, _)| !replacements.iter().any(|(name, _)| *name == key.as_ref()))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect::<Vec<_>>();
    url.set_query(None);
    url.query_pairs_mut()
        .extend_pairs(kept)
        .extend_pairs(replacements.iter().copied());
}

/// Whether a submission could have moved the session to another database. Only
/// `USE` does; a false positive costs one short read-back and nothing else.
fn may_change_database(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let part = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$';
    bytes.windows(3).enumerate().any(|(at, word)| {
        word.eq_ignore_ascii_case(b"use")
            && (at == 0 || !part(bytes[at - 1]))
            && bytes.get(at + 3).is_none_or(|byte| !part(*byte))
    })
}

fn http_error(error: reqwest::Error) -> String {
    if error.is_timeout(){"ClickHouse request timed out. Completion is unverified."}
    else {"ClickHouse transport failed. Check host, network and verified TLS settings. Completion is unverified."}.into()
}
#[cfg(test)]
#[path = "clickhouse_tests.rs"]
mod tests;

#[cfg(test)]
mod ssh_guard_tests {
    use super::*;
    #[tokio::test]
    async fn ssh_connections_cannot_fall_back_to_direct_transport() {
        let mut draft = crate::connections::model::example();
        draft.ssh = Some(crate::ssh::model::example());
        draft.host = "127.0.0.1".into();
        draft.port = 1;
        let error = ClickHouseSession::connect(&draft, "secret")
            .await
            .err()
            .expect("An SSH profile without its tunnel must be refused");
        assert!(error.contains("SSH"), "{error}");
    }
}
