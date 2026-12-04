use super::{
    binary, drain_tagged_exception, exception_tag, http_error, replace_params, summary_result_rows,
    ClickHouseSession, ExceptionScanner, Reply, RequestFailure, Streaming, SCALAR_LIMIT,
    SESSION_CODES,
};
use crate::queries::model::{QueryControl, QueryStatus};
use std::sync::Arc;

impl ClickHouseSession {
    pub(super) fn request_url(
        &self,
        query_id: &str,
        session: bool,
        check: bool,
        reply: &Reply<'_>,
    ) -> Result<reqwest::Url, String> {
        let mut url = self.url(query_id, session, check)?;
        // The base URL is built to suppress output; a reply that carries
        // content replaces the parameters that suppress it.
        match reply {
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
        Ok(url)
    }

    pub(super) fn transport_error(&self, error: reqwest::Error) -> String {
        self.forwarder
            .as_ref()
            .and_then(|forwarder| forwarder.error())
            .map_or_else(|| http_error(error), Into::into)
    }

    pub(super) async fn verify_response(
        &self,
        response: &mut reqwest::Response,
        query_id: &str,
    ) -> Result<(), RequestFailure> {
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
            self.drain_short_body(
                response,
                8192,
                "ClickHouse error response exceeded the safety limit. Session completion is unverified.",
            )
            .await?;
            return Err(response_failure(exception, http_status));
        }
        Ok(())
    }

    pub(super) async fn read_response(
        &self,
        response: &mut reqwest::Response,
        reply: Reply<'_>,
    ) -> Result<u64, RequestFailure> {
        match reply {
            Reply::Rows(control) => self.read_rows(response, control).await,
            Reply::Scalar(text) => {
                let received = self.read_short_body(response).await?;
                *text = String::from_utf8(received)
                    .map_err(|_| "ClickHouse returned a value this session could not read.")?;
                Ok(0)
            }
            Reply::Probe(tagged) => {
                *tagged = exception_tag(response).is_some();
                // The answer is in the headers. The body is consumed anyway,
                // and bounded like every other short read this session makes
                // for itself, so the connection is left reusable.
                self.drain_short_body(
                    response,
                    SCALAR_LIMIT,
                    "ClickHouse returned more than this session asked for.",
                )
                .await?;
                Ok(0)
            }
            Reply::Empty => self.read_empty_body(response).await,
        }
    }

    async fn read_short_body(
        &self,
        response: &mut reqwest::Response,
    ) -> Result<Vec<u8>, RequestFailure> {
        let mut received = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| self.transport_error(error))?
        {
            if received.len().saturating_add(chunk.len()) > SCALAR_LIMIT {
                return Err("ClickHouse returned more than this session asked for.".into());
            }
            received.extend_from_slice(&chunk);
        }
        Ok(received)
    }

    async fn drain_short_body(
        &self,
        response: &mut reqwest::Response,
        limit: usize,
        limit_message: &str,
    ) -> Result<(), RequestFailure> {
        let mut received = 0;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| self.transport_error(error))?
        {
            received += chunk.len();
            if received > limit {
                return Err(limit_message.into());
            }
        }
        Ok(())
    }

    async fn read_rows(
        &self,
        response: &mut reqwest::Response,
        control: &Arc<QueryControl>,
    ) -> Result<u64, RequestFailure> {
        let tag = exception_tag(response);
        let format = response
            .headers()
            .get("X-ClickHouse-Format")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        // What the server says it produced. Under buffering this arrives
        // with the headers, after the query has finished, which is what
        // makes it worth checking the decoded rows against.
        let reported = summary_result_rows(response);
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
        // Timestamp columns without a zone of their own are read in the
        // server's, as ClickHouse itself would print them.
        let server_zone = response
            .headers()
            .get("X-ClickHouse-Timezone")
            .and_then(|v| v.to_str().ok())
            .and_then(|name| jiff::tz::TimeZone::get(name).ok());
        let mut decoder = binary::Decoder::new(server_zone);
        let mut emit = |event: binary::Event| {
            const LIMIT: &str = "Automatic row or decoded-memory limit reached.";
            let keep = match event {
                binary::Event::Columns(columns) => {
                    let keep = control.columns(columns);
                    if !keep {
                        control.limit(LIMIT);
                    }
                    keep
                }
                binary::Event::Row(row) => control.retain_row(row, None, LIMIT),
            };
            if !keep {
                control.stop_at_limit();
            }
            keep
        };
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| self.transport_error(error))?
        {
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
                        Err(_) => return Err(drain_tagged_exception(response, scanner).await),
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
    }

    async fn read_empty_body(
        &self,
        response: &mut reqwest::Response,
    ) -> Result<u64, RequestFailure> {
        // Dedicated cancellation control requests explicitly use FORMAT Null.
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| self.transport_error(error))?
        {
            if !chunk.is_empty() {
                return Err(
                    "Unexpected cancellation response or late ClickHouse exception.".into(),
                );
            }
        }
        Ok(0)
    }
}

fn response_failure(exception: Option<u32>, http_status: u16) -> RequestFailure {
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
    RequestFailure {
        status,
        message,
        session_confirmed: exception.is_some() && !session_lost,
        code: exception,
    }
}
