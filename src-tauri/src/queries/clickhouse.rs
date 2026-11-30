use crate::connections::clickhouse_transport::RequestAuth;
mod binary;
mod csv_import;
mod diagnostics;
mod full_export;
mod response;
mod script;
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
    /// The exception the server named, when it named one. Kept as the number
    /// it is so a caller can act on a particular refusal without reading the
    /// message, which exists for the user and never carries server text.
    code: Option<u32>,
}
impl From<String> for RequestFailure {
    fn from(message: String) -> Self {
        Self {
            status: QueryStatus::Failed,
            message,
            session_confirmed: false,
            code: None,
        }
    }
}
impl From<&str> for RequestFailure {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

/// How long the server is asked to keep this session alive while nothing is
/// running. A result is read for minutes at a time, and a session that expires
/// under the reader takes its temporary tables and its `USE` with it, so the
/// next statement fails and the tab has to be disconnected. ClickHouse's own
/// default ceiling is an hour, which is what this asks for.
const SESSION_TIMEOUT_WANTED: u32 = 3600;
/// What to ask for instead when the server's ceiling is lower than that. It is
/// the value that shipped before, low enough that any ceiling admits it.
const SESSION_TIMEOUT_FALLBACK: u32 = 60;
/// The refusals that are about the session rather than about the statement:
/// ClickHouse's own session error band — not found, locked, empty id, and a
/// timeout the server will not grant. Two of them are met here and measured:
/// 372 when a session expires under an idle tab, and 374 when a server caps how
/// long an idle session may live. A refusal in this band leaves nothing to
/// reuse. Every other refusal leaves the session where the statement found it.
const SESSION_CODES: [u32; 4] = [372, 373, 374, 375];

/// What a request is allowed to send back, which decides both the output
/// format asked for and how the body is consumed.
enum Reply<'a> {
    /// Nothing at all: cancellation control and readiness checks.
    Empty,
    /// Typed rows, decoded into the result store as they stream in.
    Rows(&'a Arc<QueryControl>),
    /// One short value this session reads for its own bookkeeping.
    Scalar(&'a mut String),
    /// Whether the server tags a streamed body, asked once per session with
    /// the parameters a typed result uses.
    Probe(&'a mut bool),
}

/// How a typed result is read back, decided once per session.
///
/// A server that tags its streams announces a late exception inside the body,
/// which is what makes it safe to decode rows as they arrive. A server without
/// that tag cannot be read that way: untagged exception text at EOF is not
/// distinguishable from rows. Such a server is asked to finish the query
/// before it answers at all, so an exception arrives as an HTTP status and the
/// body is either whole or absent — the same guarantee, bought by giving up
/// incremental delivery and by letting the server hold the result while it
/// works. Nothing else about the reply changes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Streaming {
    Tagged,
    Buffered,
}

pub struct ClickHouseSession {
    client: reqwest::Client,
    forwarder: Option<Arc<crate::ssh::forward::Forwarder>>,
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
    /// How this server's typed results can be read, answered when the session
    /// opens. `None` before that, and a `None` here is read strictly: only a
    /// session that has asked the server may relax the tag requirement.
    streaming: Option<Streaming>,
    /// The idle life this session asks the server for, lowered once if the
    /// server's ceiling turns out to be below it.
    session_timeout: u32,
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
            forwarder: forwarder.map(Arc::new),
            client: builder
                .build()
                .map_err(|_| "Could not initialize verified HTTP transport.")?,
            draft: draft.clone(),
            password: password.into(),
            session_id: uuid::Uuid::new_v4().to_string(),
            established: false,
            database: None,
            ran_in: None,
            streaming: None,
            session_timeout: SESSION_TIMEOUT_WANTED,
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
                .append_pair("param_sonicdb_database", &self.draft.database)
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
            // Cancellation is a separate KILL QUERY request without a user
            // session. It needs to stop a read without being read-only itself.
            if self.draft.read_only && session {
                pairs.append_pair("readonly", "1");
            }
            if session {
                pairs
                    .append_pair("session_id", &self.session_id)
                    .append_pair("session_timeout", &self.session_timeout.to_string())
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
        let url = self.request_url(query_id, session, check, &reply)?;
        let mut response = self
            .client
            .post(url)
            .sonicdb_auth(&self.draft, &self.password)
            .body(sql.to_owned())
            .send()
            .await
            .map_err(|error| self.transport_error(error))?;
        self.verify_response(&mut response, query_id).await?;
        self.read_response(&mut response, reply).await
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
    async fn open_session(&mut self) -> Result<Streaming, RequestFailure> {
        let id = uuid::Uuid::new_v4().to_string();
        // session_check is off: this request is what creates the session.
        match self
            .request("USE {sonicdb_database:Identifier}", &id, true, false)
            .await
        {
            Ok(_) => {}
            // The server caps how long an idle session may live and this asked
            // for more. That is an answer rather than a failure, so it is asked
            // again, once, for the value every cap admits.
            Err(failure)
                if failure.code == Some(374)
                    && self.session_timeout != SESSION_TIMEOUT_FALLBACK =>
            {
                self.session_timeout = SESSION_TIMEOUT_FALLBACK;
                let id = uuid::Uuid::new_v4().to_string();
                self.request("USE {sonicdb_database:Identifier}", &id, true, false)
                    .await?;
            }
            Err(failure) => return Err(failure),
        }
        // Ask the server once, with a statement that reads nothing, how its
        // typed results can be read. A probe that cannot be completed says
        // nothing about the server, and buffered reading is the answer that
        // assumes least, so its failure picks that rather than refusing a
        // session that is otherwise open.
        let mut tagged = false;
        let id = uuid::Uuid::new_v4().to_string();
        let asked = self
            .request_data("SELECT 1", &id, true, true, Reply::Probe(&mut tagged))
            .await
            .is_ok();
        Ok(if asked && tagged {
            Streaming::Tagged
        } else {
            Streaming::Buffered
        })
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
    /// Where the session is now, as the server last confirmed it: `None`
    /// before it is opened and after a move that could not be read back —
    /// never a guess from the statement's text.
    pub fn current_database(&self) -> Option<String> {
        self.database.clone()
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

    /// Open the profile's session once, returning the same user-visible
    /// outcomes the first submission would otherwise produce.
    pub(crate) async fn establish(
        &mut self,
        control: &Arc<QueryControl>,
    ) -> Result<(), ExecutionSummary> {
        if self.established {
            return Ok(());
        }
        let opened = tokio::select! {
            result=tokio::time::timeout(Duration::from_secs(self.draft.connect_timeout_seconds),self.open_session())=>result,
            _=control.cancelled()=>return Err(summary(QueryStatus::Cancelled,"Cancelled before execution.",false)),
        };
        match opened {
            Ok(Ok(streaming)) => {
                self.established = true;
                self.database = Some(self.draft.database.clone());
                self.streaming = Some(streaming);
                // Say it once, where the user is looking, rather than let the
                // first large result silently arrive all at once.
                if streaming == Streaming::Buffered {
                    control.messages.lock().unwrap().push(QueryMessage {
                        kind: crate::queries::model::MessageKind::Notice,
                        text: "This ClickHouse server does not tag streamed exceptions. Each result is completed by the server before it is sent, so rows arrive at once rather than progressively.".into(),
                        sql_state: None,
                        position: None,
                        truncated: false,
                    });
                }
                Ok(())
            }
            Ok(Err(error)) => Err(summary(error.status, &error.message, false)),
            Err(_) => Err(summary(
                QueryStatus::Failed,
                "Opening the ClickHouse session timed out. Check host, network and the profile's database.",
                false,
            )),
        }
    }

    /// Submit one query and resolve cancellation against both the server's
    /// KILL response and the original response body before deciding reuse.
    async fn submit(
        &self,
        sql: &str,
        query_id: &str,
        control: &Arc<QueryControl>,
        timeout: Duration,
    ) -> (ExecutionSummary, bool) {
        let mut needs_session_fence = false;
        let result = {
            let request = self.request_data(sql, query_id, true, true, Reply::Rows(control));
            tokio::pin!(request);
            let deadline = tokio::time::sleep(timeout);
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
        (result, needs_session_fence)
    }

    async fn execute_statement(
        &mut self,
        sql: &str,
        query_id: &str,
        control: Arc<QueryControl>,
        timeout: Duration,
    ) -> ExecutionSummary {
        control.state.lock().unwrap().affinity = Affinity::Unknown;
        if let Err(outcome) = self.establish(&control).await {
            return outcome;
        }
        self.ran_in = self.database.clone();
        let rows_before = control
            .results
            .lock()
            .unwrap()
            .descriptor(&control.result_id)
            .map_or(0, |d| d.rows_retained as u64);
        let (mut result, needs_session_fence) = self.submit(sql, query_id, &control, timeout).await;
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
                .map_or(0, |d| d.rows_retained as u64)
                .saturating_sub(rows_before);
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
            code: Some(394),
        },
        Some(159) => RequestFailure {
            status: QueryStatus::TimedOut,
            message: "ClickHouse query timeout reached.".into(),
            session_confirmed: true,
            code: Some(159),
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

/// How many rows the server says the result has, from the summary it reports
/// for itself. Absent, unparseable or not a row count at all means no answer
/// rather than a failure: this is a check on a body, not the proof that it
/// arrived, which is what the HTTP status the buffered reading relies on gives.
fn summary_result_rows(response: &reqwest::Response) -> Option<u64> {
    let summary = response
        .headers()
        .get("X-ClickHouse-Summary")?
        .to_str()
        .ok()?;
    serde_json::from_str::<serde_json::Value>(summary)
        .ok()?
        .get("result_rows")?
        .as_str()?
        .parse()
        .ok()
}

/// The tag a server marks its streamed exceptions with, when it sends one at
/// all. Anything but the exact 16-character alphanumeric shape is no tag.
fn exception_tag(response: &reqwest::Response) -> Option<String> {
    response
        .headers()
        .get("X-ClickHouse-Exception-Tag")
        .and_then(|v| v.to_str().ok())
        .filter(|v| v.len() == 16 && v.bytes().all(|b| b.is_ascii_alphanumeric()))
        .map(str::to_owned)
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
