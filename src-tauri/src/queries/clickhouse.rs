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
        let mut url = self.url(query_id, session, check)?;
        // The base URL is built to suppress output; a reply that carries
        // content replaces the parameters that suppress it.
        match &reply {
            Reply::Empty => {}
            Reply::Rows(_) => {
                // Streaming asks the server to answer as it produces rows. A
                // buffered server must instead finish the query before it
                // answers at all: that is what keeps its exceptions in the HTTP
                // status, where this side can see them, rather than at the end
                // of a body that has already been accepted as a result. The
                // server holds the whole result while it works, which is the
                // price of reading one that carries no exception tag.
                let wait = if self.streaming == Some(Streaming::Buffered) {
                    "1"
                } else {
                    "0"
                };
                replace_params(
                    &mut url,
                    &[
                        ("default_format", "RowBinaryWithNamesAndTypes"),
                        ("wait_end_of_query", wait),
                        ("max_result_rows", "1000000"),
                        ("max_result_bytes", "268435456"),
                    ],
                )
            }
            // The probe has to look like the typed path it decides for, so it
            // asks for the same format and streaming; only its size is small.
            Reply::Probe(_) => replace_params(
                &mut url,
                &[
                    ("default_format", "RowBinaryWithNamesAndTypes"),
                    ("wait_end_of_query", "0"),
                    ("max_result_rows", "1"),
                    ("max_result_bytes", &SCALAR_LIMIT.to_string()),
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
        let exception = response
            .headers()
            .get("X-ClickHouse-Exception-Code")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|code| *code != 0);
        let failed = !response.status().is_success() || exception.is_some();
        // The identity check guards a *result*: it is what stops another
        // query's rows from being read as this one's. A response that carries
        // no rows has nothing to confuse, and some of them cannot carry the
        // header at all — a session the server has already expired is refused
        // before the query is ever registered, so it answers with its code and
        // no query id. Checking identity first turned every one of those into
        // an unverifiable response and threw away the server's own account of
        // what happened. Errors are therefore read for their code, and only a
        // successful response has to prove which query it belongs to.
        if !failed
            && response
                .headers()
                .get("X-ClickHouse-Query-Id")
                .and_then(|v| v.to_str().ok())
                != Some(query_id)
        {
            return Err("The response could not be verified as this ClickHouse query.".into());
        }
        if failed {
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
            // A refusal the server named, in a body read to its end, is a
            // request the server finished: it releases the logical session with
            // its `USE` and its temporary tables intact, the way a rejected
            // statement leaves a PostgreSQL connection usable. Rejecting a
            // statement is the commonest thing a database does, and closing the
            // session over it made the user reconnect to fix a typo. What still
            // takes the session with it is a refusal about the session itself,
            // and a response the server named no code in, which proves nothing.
            let session_lost = exception.is_some_and(|code| SESSION_CODES.contains(&code));
            let message = match exception {
                Some(394) => "ClickHouse confirmed query cancellation.".to_string(),
                Some(159) => "ClickHouse query timeout reached.".to_string(),
                // 372 is the one a user meets by pausing rather than by doing
                // anything wrong, so it says what happened instead of listing
                // causes to check.
                Some(372) => "The ClickHouse session expired on the server while this tab was idle. Its state is gone; disconnect and run again.".to_string(),
                Some(code) if session_lost => format!("ClickHouse refused this session (code {code}). Its state is gone; disconnect and run again."),
                // The session outlived the refusal, so what is worth checking is
                // the statement rather than the connection.
                Some(code) => format!("ClickHouse rejected the query (code {code}). Check the SQL and permissions, then run it again."),
                None => format!("ClickHouse rejected the query (HTTP {http_status}). Completion is unverified; disconnect before retrying."),
            };
            return Err(RequestFailure {
                status,
                message,
                session_confirmed: exception.is_some() && !session_lost,
                code: exception,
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
            Reply::Probe(tagged) => {
                *tagged = exception_tag(&response).is_some();
                // The answer is in the headers. The body is consumed anyway,
                // and bounded like every other short read this session makes
                // for itself, so the connection is left reusable.
                let mut received = 0;
                while let Some(chunk) = response.chunk().await.map_err(|error| {
                    self.forwarder
                        .as_ref()
                        .and_then(|forwarder| forwarder.error())
                        .map_or_else(|| http_error(error), Into::into)
                })? {
                    received += chunk.len();
                    if received > SCALAR_LIMIT {
                        return Err("ClickHouse returned more than this session asked for.".into());
                    }
                }
                return Ok(0);
            }
            Reply::Empty => None,
        };
        if let Some(control) = control {
            let tag = exception_tag(&response);
            let format = response
                .headers()
                .get("X-ClickHouse-Format")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            // What the server says it produced. Under buffering this arrives
            // with the headers, after the query has finished, which is what
            // makes it worth checking the decoded rows against.
            let reported = summary_result_rows(&response);
            if format
                .as_deref()
                .is_some_and(|v| v != "RowBinaryWithNamesAndTypes")
            {
                return Err("Unsupported ClickHouse output format. Use RowBinaryWithNamesAndTypes or omit FORMAT.".into());
            }
            // A tag is scanned for whenever one is offered. Reading without
            // one is allowed only where it is safe: a session that asked this
            // server, was told it tags nothing, and therefore sent a request
            // the server had to complete before answering. A session that has
            // not asked, or one told otherwise, still refuses.
            let mut scanner = match (tag, self.streaming) {
                (Some(tag), _) => Some(ExceptionScanner::new(tag)),
                (None, Some(Streaming::Buffered)) => None,
                (None, _) => return Err("ClickHouse server does not provide verified streaming exception tags. Typed results require X-ClickHouse-Exception-Tag support.".into()),
            };
            let mut decoder = binary::Decoder::default();
            let mut emit = |event: binary::Event| {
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
            };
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
                match scanner.as_mut() {
                    Some(scanner) => {
                        let safe = match scanner.feed(&chunk) {
                            Ok(safe) => safe,
                            Err(_) => {
                                return Err(drain_tagged_exception(&mut response, scanner).await)
                            }
                        };
                        decoder.feed(&safe, &mut emit)?;
                    }
                    // Nothing is held back to recognize a trailer, because a
                    // body this session had the server complete before it
                    // answered carries rows or nothing. Completed binary
                    // framing below is what proves this one is whole.
                    None => decoder.feed(&chunk, &mut emit)?,
                }
            }
            if let Some(scanner) = &scanner {
                decoder.feed(&scanner.tail, &mut emit)?;
            }
            if format.is_some() {
                decoder.finish()?;
            }
            // Without a tag, complete framing alone cannot tell a whole result
            // from one the server stopped adding to, so the count it reports
            // for itself is checked against what was decoded. Three things
            // have to hold for that comparison to mean anything: the response
            // declared a row format, because `result_rows` counts what the
            // statement handled rather than what the body carries — an
            // `INSERT` of one row reports one and sends none; the server
            // reported a count at all; and this side read to the end, since a
            // client-side truncation is expected to decode fewer.
            if scanner.is_none() && format.is_some() && !control.is_limited() {
                if let Some(reported) = reported {
                    if reported != decoder.rows {
                        return Err(format!(
                            "ClickHouse sent {} of the {reported} rows it reported. The result is incomplete.",
                            decoder.rows
                        )
                        .into());
                    }
                }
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
    async fn open_session(&mut self) -> Result<Streaming, RequestFailure> {
        let id = uuid::Uuid::new_v4().to_string();
        // session_check is off: this request is what creates the session.
        match self
            .request("USE {nimbledb_database:Identifier}", &id, true, false)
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
                self.request("USE {nimbledb_database:Identifier}", &id, true, false)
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
                Ok(Ok(streaming)) => {
                    self.established = true;
                    self.database = Some(self.draft.database.clone());
                    self.streaming = Some(streaming);
                    // Say it once, where the user is looking, rather than let
                    // the first large result silently arrive all at once.
                    if streaming == Streaming::Buffered {
                        control.messages.lock().unwrap().push(QueryMessage {
                            kind: "notice",
                            text: "This ClickHouse server does not tag streamed exceptions. Each result is completed by the server before it is sent, so rows arrive at once rather than progressively.".into(),
                            sql_state: None,
                            position: None,
                            truncated: false,
                        });
                    }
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
