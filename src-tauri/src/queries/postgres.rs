use super::csv_import::{copy_error, quote};
use super::full_export::{formats::pg_column, StreamSink, WRITE_BYTES};
use super::model::{Activity, Affinity, ExecutionSummary, QueryControl, QueryStatus, Transaction};
#[cfg(test)]
use crate::connections::model::TlsMode;
use crate::connections::model::{ConnectionDraft, Engine};
use crate::connections::postgres_wire::{self, Route};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
#[cfg(test)]
use std::path::Path;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio_postgres::{types::Type, Client, SimpleQueryMessage};
mod transaction;
mod transport;
use transport::{CancelStream, CancelTls, Observed, ObservedTls, Observer};
#[cfg(test)]
const MAX_ROWS: u64 = 100_000;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_PLAN_BYTES: usize = 4 * 1024 * 1024;
const RECOVERY: Duration = Duration::from_secs(5);

// Bound completion-path staleness when another session changes schema access.
const PATH_SAMPLE_MAX_AGE: Duration = Duration::from_secs(10);

// Resolve editability and the projection in one typed catalog round trip.
// For an uncomplicated heap read, the metadata also establishes that the
// statement can reuse a fresh path. The built-in heap access method has OID 2;
// PostgreSQL reserves OIDs below 16384 for built-in catalog objects.
const TABLE_READ_SQL: &str =
    "SELECT pg_catalog.current_database(), n.nspname::text, c.relname::text, \
    ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a \
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), \
    ($3::boolean AND c.relkind = 'r' AND c.relam = 2 AND NOT c.relrowsecurity \
      AND NOT c.relhasrules AND NOT c.relhassubclass \
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a \
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
            AND a.atttypid >= 16384)) \
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
    WHERE c.oid = pg_catalog.to_regclass($1) AND c.relkind IN ('r', 'p') \
      AND ($2::boolean OR pg_catalog.has_table_privilege(c.oid, 'SELECT'))";

fn constant_select(sql: &str) -> bool {
    use super::sql_scan::Token;
    let Some(tokens) = unambiguous_setup_tokens(sql) else {
        return false;
    };
    let statement = if matches!(tokens.last(), Some(Token::Symbol(b';'))) {
        &tokens[..tokens.len() - 1]
    } else {
        &tokens
    };
    let Some((first, rest)) = statement.split_first() else {
        return false;
    };
    first.is_word("SELECT")
        && match rest {
            [Token::Value(_)] => true,
            [token]
                if ["NULL", "TRUE", "FALSE"]
                    .iter()
                    .any(|word| token.is_word(word)) =>
            {
                true
            }
            digits => {
                !digits.is_empty()
                    && digits
                        .iter()
                        .all(|token| matches!(token, Token::Symbol(b'0'..=b'9')))
            }
        }
}

fn unambiguous_setup_tokens(sql: &str) -> Option<Vec<super::sql_scan::Token<'_>>> {
    use super::sql_scan::{scan, scan_with_string_mode, Token};
    let engine = crate::connections::model::Engine::PostgreSql;
    let tokens = scan(sql, &engine).ok()?;
    let legacy = scan_with_string_mode(sql, &engine, true).ok()?;
    (tokens.len() == legacy.len()
        && tokens.iter().zip(&legacy).all(|(a, b)| match (a, b) {
            (Token::Word(a), Token::Word(b))
            | (Token::Identifier(a), Token::Identifier(b))
            | (Token::Value(a), Token::Value(b)) => a == b,
            (Token::Symbol(a), Token::Symbol(b)) => a == b,
            _ => false,
        }))
    .then_some(tokens)
}

fn final_transaction_setup_only(sql: &str) -> bool {
    use super::sql_scan::Token;
    let Some(tokens) = unambiguous_setup_tokens(sql) else {
        // An uncertain parse must not acquire a snapshot in an active transaction.
        return true;
    };
    let mut found = false;
    let mut queried = false;
    let mut seen_begin = false;
    for statement in tokens.split(|token| matches!(token, Token::Symbol(b';'))) {
        if statement.is_empty() {
            continue;
        }
        found = true;
        // A query before a transaction boundary does not acquire a snapshot in
        // the new transaction. ROLLBACK TO and PREPARED act on other state.
        if (["COMMIT", "END", "ROLLBACK", "ABORT"]
            .iter()
            .any(|word| statement[0].is_word(word))
            || (statement[0].is_word("PREPARE")
                && statement
                    .get(1)
                    .is_some_and(|token| token.is_word("TRANSACTION"))))
            && !statement
                .iter()
                .skip(1)
                .any(|token| token.is_word("TO") || token.is_word("PREPARED"))
        {
            queried = false;
            seen_begin = false;
            continue;
        }
        if statement[0].is_word("BEGIN")
            || (statement[0].is_word("START")
                && statement
                    .get(1)
                    .is_some_and(|token| token.is_word("TRANSACTION")))
        {
            if !seen_begin {
                queried = false;
                seen_begin = true;
            }
            continue;
        }
        // These utility commands do not freeze a snapshot, as classified by
        // PostgreSQL's PlannedStmtRequiresSnapshot.
        if [
            "BEGIN",
            "SET",
            "RESET",
            "SHOW",
            "SAVEPOINT",
            "RELEASE",
            "LOCK",
            "FETCH",
            "MOVE",
            "LISTEN",
            "NOTIFY",
            "UNLISTEN",
            "CHECKPOINT",
            "COMMIT",
            "END",
            "ROLLBACK",
            "ABORT",
        ]
        .iter()
        .any(|word| statement[0].is_word(word))
            || (statement[0].is_word("START")
                && statement
                    .get(1)
                    .is_some_and(|token| token.is_word("TRANSACTION")))
        {
            continue;
        }
        queried = true;
    }
    found && !queried
}

fn setup_changes_search_path(sql: &str) -> bool {
    use super::sql_scan::Token;
    let Some(tokens) = unambiguous_setup_tokens(sql) else {
        return true;
    };
    tokens
        .split(|token| matches!(token, Token::Symbol(b';')))
        .any(|statement| {
            let Some(first) = statement.first() else {
                return false;
            };
            // Ending a transaction or rolling back to a savepoint can undo SET LOCAL.
            if ["COMMIT", "END", "ROLLBACK", "ABORT"]
                .iter()
                .any(|word| first.is_word(word))
                || (first.is_word("PREPARE")
                    && statement.get(1).is_some_and(|token| token.is_word("TRANSACTION")))
            {
                return true;
            }
            if !first.is_word("SET") && !first.is_word("RESET") {
                return false;
            }
            let index = if first.is_word("SET")
                && statement
                    .get(1)
                    .is_some_and(|token| token.is_word("LOCAL") || token.is_word("SESSION"))
            {
                2
            } else {
                1
            };
            matches!(statement.get(index), Some(Token::Word(name) | Token::Identifier(name))
            if ["search_path", "schema", "role", "authorization", "session_authorization", "session", "all"]
                .iter().any(|setting| name.eq_ignore_ascii_case(setting)))
        })
}

/// Only a single checked read query can reach COPY or a Redshift export cursor.
pub(super) struct ExportQuery<'a>(&'a str);

impl<'a> ExportQuery<'a> {
    pub(super) fn prepare(sql: &'a str, engine: &Engine) -> Result<Self, String> {
        use super::sql_scan::{scan, split_statements, Token};
        let statements =
            split_statements(sql, engine).map_err(|_| "Could not read the query to export.")?;
        let [selected] = statements.as_slice() else {
            return Err("Select one query to export.".into());
        };
        let selected = selected.trim().trim_end_matches(';').trim_end();
        let tokens = scan(selected, engine).map_err(|_| "Could not read the query to export.")?;
        let first = tokens
            .iter()
            .find(|token| !matches!(token, Token::Symbol(b'(')));
        let query = first.is_some_and(|t| {
            t.is_word("SELECT")
                || t.is_word("WITH")
                || (*engine == Engine::PostgreSql && (t.is_word("TABLE") || t.is_word("VALUES")))
        });
        if !query || !super::read_only::allows_sql_for_engine(selected, engine) {
            return Err("Select a read-only query to export.".into());
        }
        Ok(Self(selected))
    }
}

#[cfg(test)]
#[test]
fn security_postgres_export_accepts_only_one_read_only_query() {
    for sql in [
        "SELECT 1;",
        "WITH n AS (SELECT 1) SELECT * FROM n",
        "VALUES (1)",
        "TABLE fixture",
    ] {
        assert!(ExportQuery::prepare(sql, &Engine::PostgreSql).is_ok());
    }
    for sql in [
        "SELECT set_config('application_name', 'fixture', false)",
        "SELECT dblink_exec()",
        r#"SELECT U&"fixture"()"#,
        "SELECT 1; SELECT 2",
    ] {
        assert!(
            ExportQuery::prepare(sql, &Engine::PostgreSql).is_err(),
            "{sql}"
        );
    }
}

pub(super) fn prepare_explain_sql(sql: &str) -> Result<String, String> {
    let statement = sql.trim().trim_end_matches(';').trim_end();
    if !super::read_only::allows_sql(statement) || !single_explainable_statement(statement) {
        return Err(
            "EXPLAIN ANALYZE needs one read statement (SELECT, WITH, VALUES or TABLE).".into(),
        );
    }
    Ok(format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {statement}"
    ))
}

pub(super) fn prepare_redshift_explain(sql: &str) -> Result<String, String> {
    use super::sql_scan::{scan, split_statements, Token};
    let refusal = "Redshift EXPLAIN needs one read-only SELECT or WITH statement.";
    let engine = Engine::Redshift;
    let statements = split_statements(sql, &engine).map_err(|_| refusal)?;
    let [statement] = statements.as_slice() else {
        return Err(refusal.into());
    };
    let tokens = scan(statement, &engine).map_err(|_| refusal)?;
    if !tokens
        .iter()
        .find(|token| !matches!(token, Token::Symbol(b'(')))
        .is_some_and(|token| token.is_word("SELECT") || token.is_word("WITH"))
        || !super::read_only::allows_sql_for_engine(statement, &engine)
    {
        return Err(refusal.into());
    }
    Ok(format!("EXPLAIN {}", statement.trim_end()))
}

#[cfg(test)]
#[test]
fn redshift_explain_accepts_one_read_without_wrapping_it_in_analyze() {
    assert_eq!(
        prepare_redshift_explain("/* comment */ WITH q AS (SELECT 1) SELECT * FROM q;").unwrap(),
        "EXPLAIN /* comment */ WITH q AS (SELECT 1) SELECT * FROM q;"
    );
    assert_eq!(
        prepare_redshift_explain("(SELECT 1 UNION SELECT 2) INTERSECT SELECT 2").unwrap(),
        "EXPLAIN (SELECT 1 UNION SELECT 2) INTERSECT SELECT 2"
    );
    for sql in [
        "SELECT 1; SELECT 2",
        "SELECT 1 INTO new_table",
        "WITH q AS (SELECT 1) DELETE FROM records",
        "EXPLAIN SELECT 1",
    ] {
        assert!(prepare_redshift_explain(sql).is_err(), "{sql}");
    }
}

fn single_explainable_statement(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut first_word: Option<&str> = None;
    let mut ended = false;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if bytes[i..].starts_with(b"--") {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if bytes[i..].starts_with(b"/*") {
            i += 2;
            let mut depth = 1;
            while i < bytes.len() && depth > 0 {
                if bytes[i..].starts_with(b"/*") {
                    depth += 1;
                    i += 2;
                } else if bytes[i..].starts_with(b"*/") {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if depth != 0 {
                return false;
            }
        } else if ended {
            return false;
        } else if bytes[i] == b';' {
            ended = true;
            i += 1;
        } else if matches!(bytes[i], b'\'' | b'"') {
            if first_word.is_none() {
                return false;
            }
            let quote = bytes[i];
            let escaped = quote == b'\'' && i > 0 && matches!(bytes[i - 1], b'e' | b'E');
            i += 1;
            let mut closed = false;
            while i < bytes.len() {
                if escaped && bytes[i] == b'\\' {
                    i += 2;
                } else if bytes[i] == quote {
                    i += 1;
                    if bytes.get(i) == Some(&quote) {
                        i += 1;
                    } else {
                        closed = true;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            if !closed {
                return false;
            }
        } else if bytes[i] == b'$' {
            let tag_end = bytes[i + 1..]
                .iter()
                .position(|byte| *byte == b'$')
                .map(|offset| i + 1 + offset)
                .filter(|end| {
                    bytes[i + 1..*end]
                        .iter()
                        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
                });
            if let Some(tag_end) = tag_end {
                let marker = &bytes[i..=tag_end];
                i = tag_end + 1;
                let Some(close) = bytes[i..]
                    .windows(marker.len())
                    .position(|window| window == marker)
                else {
                    return false;
                };
                i += close + marker.len();
            } else {
                i += 1;
            }
        } else if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if first_word.is_none() {
                first_word = Some(&sql[start..i]);
            }
        } else if first_word.is_none() {
            return false;
        } else {
            i += 1;
        }
    }
    first_word.is_some_and(|word| {
        ["SELECT", "WITH", "VALUES", "TABLE"]
            .iter()
            .any(|allowed| word.eq_ignore_ascii_case(allowed))
    })
}

fn redshift_numeric(name: &str) -> bool {
    let Some((precision, scale)) = name
        .strip_prefix("numeric(")
        .and_then(|name| name.strip_suffix(')'))
        .and_then(|name| name.split_once(','))
    else {
        return false;
    };
    matches!((precision.parse::<u8>(), scale.parse::<u8>()),
        (Ok(precision @ 1..=38), Ok(scale)) if scale <= precision)
}

async fn flush_export_csv<S: StreamSink + ?Sized>(
    sink: &mut S,
    buffer: &mut Vec<u8>,
) -> Result<(), String> {
    sink.send_chunk(buffer)
        .await
        .map_err(|error| format!("Could not write export: {error}"))?;
    buffer.clear();
    Ok(())
}

async fn csv_record<'a, S: StreamSink + ?Sized>(
    sink: &mut S,
    buffer: &mut Vec<u8>,
    fields: impl Iterator<Item = Option<&'a str>> + Send,
) -> Result<(), String> {
    for (index, field) in fields.enumerate() {
        if buffer.len() > WRITE_BYTES - 4 {
            flush_export_csv(sink, buffer).await?;
        }
        if index > 0 {
            buffer.push(b',');
        }
        if let Some(field) = field {
            buffer.push(b'"');
            for part in field.as_bytes().chunks(WRITE_BYTES / 4) {
                // An escaped span can be twice as long as the source.
                if buffer.len() + 2 * part.len() + 2 > WRITE_BYTES {
                    flush_export_csv(sink, buffer).await?;
                }
                for &byte in part {
                    if byte == b'"' {
                        buffer.push(b'"');
                    }
                    buffer.push(byte);
                }
            }
            buffer.push(b'"');
        } else {
            buffer.extend_from_slice(b"\\N");
        }
    }
    if buffer.len() == WRITE_BYTES {
        flush_export_csv(sink, buffer).await?;
    }
    buffer.push(b'\n');
    Ok(())
}

pub struct PostgresSession {
    engine: Engine,
    client: Client,
    task: tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
    observer: Arc<Mutex<Observer>>,
    token: tokio_postgres::CancelToken,
    route: Route,
    endpoint_hostname: String,
    tls: Option<native_tls::TlsConnector>,
    timeout: Duration,
    path_observed_at: Option<Instant>,
    identity: Option<super::identity::ServerIdentity>,
}
impl Drop for PostgresSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl PostgresSession {
    /// Run on a dedicated connection so the user's result and transaction are
    /// untouched. PostgreSQL enforces read-only execution even inside a CTE.
    #[cfg(test)]
    pub(crate) async fn explain_json(&self, sql: &str) -> Result<serde_json::Value, String> {
        self.explain_json_with_limit(sql, Duration::from_secs(35))
            .await
    }

    pub(crate) async fn explain_json_in_path(
        &self,
        sql: &str,
        search_path: &[String],
    ) -> Result<serde_json::Value, String> {
        self.explain_json_with_context(sql, search_path, Duration::from_secs(35))
            .await
    }

    #[cfg(test)]
    async fn explain_json_with_limit(
        &self,
        sql: &str,
        limit: Duration,
    ) -> Result<serde_json::Value, String> {
        self.explain_json_with_context(sql, &[], limit).await
    }

    async fn explain_json_with_context(
        &self,
        sql: &str,
        search_path: &[String],
        limit: Duration,
    ) -> Result<serde_json::Value, String> {
        let explain = prepare_explain_sql(sql)?;
        tokio::time::timeout(limit, async {
            self.client
                .batch_execute("BEGIN READ ONLY")
                .await
                .map_err(|e| safe_error(&self.engine, e))?;
            let result = async {
                if !search_path.is_empty() {
                    let path = search_path
                        .iter()
                        .map(|schema| quote(schema))
                        .collect::<Vec<_>>()
                        .join(", ");
                    self.client
                        .query_one(
                            "SELECT pg_catalog.set_config('search_path', $1, true)",
                            &[&path],
                        )
                        .await
                        .map_err(|e| safe_error(&self.engine, e))?;
                }
                let row = self
                    .client
                    .query_one(&explain, &[])
                    .await
                    .map_err(|e| safe_error(&self.engine, e))?;
                let value: serde_json::Value =
                    row.try_get(0).map_err(|e| safe_error(&self.engine, e))?;
                if serde_json::to_vec(&value)
                    .map_err(|_| "PostgreSQL plan could not be read.")?
                    .len()
                    > MAX_PLAN_BYTES
                {
                    return Err("PostgreSQL plan is too large to display.".into());
                }
                Ok(value)
            }
            .await;
            let rollback = self
                .client
                .batch_execute("ROLLBACK")
                .await
                .map_err(|e| safe_error(&self.engine, e));
            match (result, rollback) {
                (Ok(value), Ok(())) => Ok(value),
                (Err(error), _) => Err(error),
                (_, Err(error)) => Err(error),
            }
        })
        .await
        .map_err(|_| "PostgreSQL analysis timed out.".to_string())?
    }

    pub(super) async fn explain_redshift(
        &self,
        sql: &str,
        search_path: &[String],
    ) -> Result<Vec<String>, String> {
        let explain = prepare_redshift_explain(sql)?;
        let plan = tokio::time::timeout(self.timeout, async {
            if !search_path.is_empty() {
                let path = search_path
                    .iter()
                    .map(|schema| quote(schema))
                    .collect::<Vec<_>>()
                    .join(", ");
                self.client
                    .batch_execute(&format!("SET search_path TO {path}"))
                    .await
                    .map_err(|error| safe_error(&self.engine, error))?;
            }
            let response = self
                .client
                .simple_query_raw(&explain)
                .await
                .map_err(|error| safe_error(&self.engine, error))?;
            futures_util::pin_mut!(response);
            let mut lines = Vec::new();
            let mut bytes = 0;
            while let Some(message) = response.next().await {
                if let SimpleQueryMessage::Row(row) =
                    message.map_err(|error| safe_error(&self.engine, error))?
                {
                    let line = row
                        .try_get(0)
                        .map_err(|error| safe_error(&self.engine, error))?
                        .ok_or("Redshift returned an empty plan line.")?;
                    bytes += line.len() + std::mem::size_of::<String>();
                    if bytes > MAX_PLAN_BYTES {
                        return Err("Redshift plan is too large to display.".into());
                    }
                    lines.push(line.to_owned());
                }
            }
            if lines.is_empty() {
                return Err("Redshift returned no query plan.".into());
            }
            Ok(lines)
        })
        .await;
        match plan {
            Ok(plan) => plan,
            Err(_) => {
                let _ = tokio::time::timeout(Duration::from_secs(2), self.cancel()).await;
                Err("Redshift analysis timed out.".into())
            }
        }
    }

    /// Import mapped CSV columns through COPY, with one server transaction.
    /// No intermediate rows become visible if a file or server error occurs.
    #[cfg(test)]
    pub(crate) async fn import_csv(
        &self,
        path: &Path,
        namespace: &str,
        relation: &str,
        mapping: &[Option<String>],
    ) -> Result<u64, String> {
        let job = super::csv_import_job::ImportJob::default();
        let staged =
            super::csv_import::stage_postgres_csv(path, None, mapping, &Default::default(), &job)?;
        self.import_staged_csv(staged, namespace, relation, mapping, &job)
            .await
    }

    pub(crate) async fn import_staged_csv(
        &self,
        staged: super::csv_import::StagedPostgresCsv,
        namespace: &str,
        relation: &str,
        mapping: &[Option<String>],
        job: &super::csv_import_job::ImportJob,
    ) -> Result<u64, String> {
        use super::csv_import_job::CsvImportStage;
        use tokio::io::AsyncReadExt;
        let columns = job
            .until_cancelled(async {
                self.client
                    .query(
                        "SELECT a.attname, a.attgenerated <> '', a.attidentity = 'a' \
                 FROM pg_catalog.pg_attribute a \
                 JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 \
                   AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped",
                        &[&namespace, &relation],
                    )
                    .await
                    .map_err(copy_error)
            })
            .await?;
        if columns.is_empty() {
            return Err("The PostgreSQL table is no longer available for CSV import.".into());
        }
        let writable: HashSet<String> = columns
            .iter()
            .filter(|row| !row.get::<_, bool>(1) && !row.get::<_, bool>(2))
            .map(|row| row.get(0))
            .collect();
        let selected: Vec<&str> = mapping.iter().filter_map(|name| name.as_deref()).collect();
        for name in &selected {
            if !writable.contains(*name) {
                return Err(format!("Column {name} is not writable in this table."));
            }
        }
        let table = format!("{}.{}", quote(namespace), quote(relation));
        let names = selected
            .iter()
            .map(|name| quote(name))
            .collect::<Vec<_>>()
            .join(", ");
        let command = format!("COPY {table} ({names}) FROM STDIN WITH (FORMAT CSV, NULL '\\N')");
        job.stage(CsvImportStage::Uploading)?;
        job.until_cancelled(async { self.client.batch_execute("BEGIN").await.map_err(copy_error) })
            .await?;
        let count = staged.rows;
        let mut input = tokio::fs::File::from_std(staged.file);
        let copy = async {
            let sink = self.client.copy_in(&command).await.map_err(copy_error)?;
            futures_util::pin_mut!(sink);
            let mut buffer = vec![0u8; 65536];
            loop {
                let read = input
                    .read(&mut buffer)
                    .await
                    .map_err(|_| "Could not read the staged CSV file.".to_string())?;
                if read == 0 {
                    break;
                }
                sink.as_mut()
                    .send(Bytes::copy_from_slice(&buffer[..read]))
                    .await
                    .map_err(copy_error)?;
                job.uploaded(read);
            }
            let copied = sink.as_mut().finish().await.map_err(copy_error)?;
            if copied != count {
                return Err(
                    "PostgreSQL did not confirm every CSV row. Nothing was imported.".into(),
                );
            }
            Ok::<u64, String>(copied)
        };
        let result = tokio::select! {
            biased;
            _ = job.cancelled() => {
                // This import owns its connection. Dropping it aborts the open
                // transaction even when COPY is blocked waiting for a table lock.
                return Err("CSV import cancelled. No rows from this import were saved.".into());
            }
            result = copy => result,
        };
        match result {
            Ok(rows) => {
                job.stage(CsvImportStage::Finishing)?;
                self.client
                    .batch_execute("COMMIT")
                    .await
                    .map_err(|error| if error.as_db_error().is_some() { copy_error(error) } else {
                        "The connection closed before PostgreSQL confirmed the commit. Check the table before importing again.".into()
                    })?;
                Ok(rows)
            }
            Err(error) => {
                let _ = self.client.batch_execute("ROLLBACK").await;
                Err(format!("{error} No rows from this import were saved."))
            }
        }
    }

    async fn load_redshift_types(&self) {
        {
            let mut observer = self.observer.lock().unwrap();
            // Stable Redshift wire OIDs, as defined by the AWS Redshift JDBC driver.
            observer.type_names.extend(
                [
                    (1188, "intervaly2m"),
                    (1190, "intervald2s"),
                    (2935, "hllsketch"),
                    (3000, "geometry"),
                    (3001, "geography"),
                    (3999, "geometry"),
                    (4000, "super"),
                    (6551, "varbyte"),
                ]
                .map(|(oid, name)| (oid, name.to_owned())),
            );
            // The driver may still receive this result after the timeout.
            // Suppress it through its ReadyForQuery, even across submissions.
            observer.suppress_catalog_responses =
                observer.suppress_catalog_responses.saturating_add(1);
        }
        let query = self.client.simple_query("SELECT oid::int4, typname FROM pg_catalog.pg_type WHERE oid >= 1000 ORDER BY oid LIMIT 512");
        if let Ok(Ok(rows)) = tokio::time::timeout(Duration::from_secs(2), query).await {
            let mut observer = self.observer.lock().unwrap();
            for message in rows {
                if let SimpleQueryMessage::Row(row) = message {
                    if let (Some(oid), Some(name)) =
                        (row.get(0).and_then(|oid| oid.parse().ok()), row.get(1))
                    {
                        observer.type_names.insert(oid, name.to_owned());
                    }
                }
            }
        }
    }

    async fn search_path(&self) -> Result<Vec<String>, tokio_postgres::Error> {
        {
            let mut observer = self.observer.lock().unwrap();
            observer.suppress_catalog_responses = 2;
        }
        let result = if self.engine == Engine::Redshift {
            postgres_wire::redshift_search_path(&self.client).await
        } else {
            self.client
                .query_typed_one("SELECT pg_catalog.current_schemas(false)", &[])
                .await
                .map(|row| row.get(0))
        };
        self.observer.lock().unwrap().suppress_catalog_responses = 0;
        result
    }

    pub(super) async fn export_csv<S: StreamSink + ?Sized>(
        &self,
        query: ExportQuery<'_>,
        sink: &mut S,
    ) -> Result<u64, String> {
        let selected = query.0;
        if self.engine == Engine::Redshift {
            return self.export_redshift(selected, sink).await;
        }
        self.client
            .batch_execute("BEGIN READ ONLY")
            .await
            .map_err(|e| safe_error(&self.engine, e))?;
        if sink.needs_types() {
            let statement = self
                .client
                .prepare(selected)
                .await
                .map_err(|e| safe_error(&self.engine, e))?;
            sink.send_columns(statement.columns().iter().map(pg_column).collect())
                .await?;
        }
        // Extended COPY accepts one statement only; the newline also keeps a
        // trailing SQL line comment from hiding the closing parenthesis.
        let copy =
            format!("COPY ({selected}\n) TO STDOUT WITH (FORMAT CSV, HEADER TRUE, NULL '\\N')");
        let stream = self
            .client
            .copy_out(&copy)
            .await
            .map_err(|e| safe_error(&self.engine, e))?;
        futures_util::pin_mut!(stream);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| safe_error(&self.engine, e))?;
            sink.send_chunk(&chunk)
                .await
                .map_err(|error| format!("Could not write export: {error}"))?;
        }
        sink.row_count().await
    }

    async fn export_redshift<S: StreamSink + ?Sized>(
        &self,
        selected: &str,
        sink: &mut S,
    ) -> Result<u64, String> {
        use super::full_export::formats::{CellKind, Column};
        // The connection belongs to this export. Dropping it also closes the
        // transaction when the caller cancels during DECLARE or FETCH.
        match self.client.simple_query("BEGIN READ ONLY").await {
            Ok(_) => {}
            Err(error) if matches!(error.code().map(|c| c.code()), Some("42601" | "0A000")) => {
                self.client
                    .simple_query("BEGIN")
                    .await
                    .map_err(|e| safe_error(&self.engine, e))?;
            }
            Err(error) => return Err(safe_error(&self.engine, error)),
        }
        let cursor = format!("sonicdb_export_{}", uuid::Uuid::new_v4().simple());
        let result = async {
            self.client
                .simple_query(&format!("DECLARE {cursor} CURSOR FOR {selected}\n"))
                .await
                .map_err(|e| safe_error(&self.engine, e))?;
            let mut header = false;
            let mut buffer = Vec::with_capacity(WRITE_BYTES);
            loop {
                self.observer.lock().unwrap().descriptions.clear();
                let fetch = format!("FETCH FORWARD 1000 FROM {cursor}");
                let messages = self
                    .client
                    .simple_query_raw(&fetch)
                    .await
                    .map_err(|e| safe_error(&self.engine, e))?;
                futures_util::pin_mut!(messages);
                let mut rows = 0;
                while let Some(message) = messages.next().await {
                    match message.map_err(|e| safe_error(&self.engine, e))? {
                        SimpleQueryMessage::RowDescription(raw) => {
                            let native = self.observer.lock().unwrap().descriptions.pop_front();
                            if !header {
                                if sink.needs_types() {
                                    let columns = raw
                                        .iter()
                                        .enumerate()
                                        .map(|(index, field)| {
                                            let name = native
                                                .as_ref()
                                                .and_then(|columns| columns.get(index))
                                                .map_or("varchar", |col| col.native_type.as_str());
                                            let (sql_type, kind) = match name {
                                                "int2" => ("smallint", CellKind::Integer),
                                                "int4" => ("integer", CellKind::Integer),
                                                "int8" => ("bigint", CellKind::Integer),
                                                "bool" => ("boolean", CellKind::Boolean),
                                                "float4" => ("real", CellKind::Text),
                                                "float8" => ("double precision", CellKind::Text),
                                                "numeric" => ("numeric", CellKind::Text),
                                                "date" => ("date", CellKind::Text),
                                                "timestamp" => ("timestamp", CellKind::Text),
                                                "timestamptz" => ("timestamptz", CellKind::Text),
                                                "time" => ("time", CellKind::Text),
                                                "timetz" => ("timetz", CellKind::Text),
                                                "super" => ("super", CellKind::Text),
                                                "varbyte" => ("varbyte", CellKind::Text),
                                                n if redshift_numeric(n) => (n, CellKind::Text),
                                                _ => ("varchar", CellKind::Text),
                                            };
                                            Column {
                                                name: field.name().to_owned(),
                                                sql_type: sql_type.to_owned(),
                                                kind,
                                            }
                                        })
                                        .collect();
                                    sink.send_columns(columns).await?;
                                }
                                csv_record(
                                    sink,
                                    &mut buffer,
                                    raw.iter().map(|column| Some(column.name())),
                                )
                                .await?;
                                header = true;
                            }
                        }
                        SimpleQueryMessage::Row(row) => {
                            csv_record(sink, &mut buffer, (0..row.len()).map(|i| row.get(i)))
                                .await?;
                            rows += 1;
                        }
                        _ => {}
                    }
                }
                if rows == 0 {
                    break;
                }
            }
            if !buffer.is_empty() {
                flush_export_csv(sink, &mut buffer).await?;
            }
            self.client
                .simple_query(&format!("CLOSE {cursor}"))
                .await
                .map_err(|e| safe_error(&self.engine, e))?;
            sink.row_count().await
        }
        .await;
        let rollback = self
            .client
            .simple_query("ROLLBACK")
            .await
            .map_err(|e| safe_error(&self.engine, e));
        result.and_then(|rows| rollback.map(|_| rows))
    }

    pub(crate) async fn cancel_export(&self) {
        let _ = tokio::time::timeout(RECOVERY, self.cancel()).await;
    }

    pub async fn connect(
        draft: &ConnectionDraft,
        password: &str,
        tunnel: Option<crate::ssh::SshLease>,
    ) -> Result<Self, String> {
        draft.validate_config()?;
        let tls = crate::connections::postgres_tls::build_connector(draft).await?;
        let timeout = Duration::from_secs(draft.query_timeout_seconds);
        let template =
            postgres_wire::config(draft, "SonicDB", timeout, draft.read_only, tls.is_some());
        let tunnel = tunnel.as_ref();
        let operation = crate::aws::authenticate(draft, password, |auth| {
            let tls = tls.clone();
            let mut config = template.clone();
            config.user(&auth.user).password(auth.password.as_bytes());
            let password = (draft.engine == Engine::Redshift).then_some(auth.password);
            async move {
                let observer = Arc::new(Mutex::new(Observer::default()));
                let (socket, route) = postgres_wire::open(draft, tunnel).await?;
                let (client, task) = if let Some(tls) = tls.clone() {
                    let connector = ObservedTls {
                        connector: postgres_native_tls::TlsConnector::new(
                            tls,
                            draft.endpoint_hostname(),
                        ),
                        observer: observer.clone(),
                    };
                    let (client, mut connection) = config
                        .connect_raw(
                            socket,
                            postgres_wire::RedshiftTls {
                                inner: connector,
                                password,
                            },
                        )
                        .await?;
                    (
                        client,
                        tokio::spawn(async move {
                            while let Some(message) =
                                futures_util::future::poll_fn(|cx| connection.poll_message(cx))
                                    .await
                            {
                                message?;
                            }
                            Ok(())
                        }),
                    )
                } else {
                    let socket = Observed {
                        inner: postgres_wire::RedshiftPassword::new(socket, password),
                        observer: observer.clone(),
                    };
                    let (client, mut connection) =
                        config.connect_raw(socket, tokio_postgres::NoTls).await?;
                    (
                        client,
                        tokio::spawn(async move {
                            while let Some(message) =
                                futures_util::future::poll_fn(|cx| connection.poll_message(cx))
                                    .await
                            {
                                message?;
                            }
                            Ok(())
                        }),
                    )
                };
                let session = Self {
                    engine: draft.engine.clone(),
                    token: client.cancel_token(),
                    client,
                    task,
                    observer,
                    route,
                    endpoint_hostname: draft.endpoint_hostname().to_owned(),
                    tls,
                    timeout,
                    path_observed_at: None,
                    identity: None,
                };
                postgres_wire::setup(&session.client, &draft.engine, timeout, draft.read_only)
                    .await?;
                if draft.engine == Engine::Redshift {
                    session.load_redshift_types().await;
                }
                let mut session = session;
                session.identity = session.read_identity().await;
                Ok(session)
            }
        });
        tokio::time::timeout(
            Duration::from_secs(draft.connect_timeout_seconds),
            operation,
        )
        .await
        .map_err(|_| {
            draft.connect_timeout_message(&format!(
                "{} connection timed out.",
                draft.engine.display_name(),
            ))
        })?
    }

    /// What the server says about itself, read once per connection. Every
    /// part is optional: a role that may not call `pg_control_system()`
    /// still gets the address and role. Redshift has no equivalent.
    async fn read_identity(&self) -> Option<super::identity::ServerIdentity> {
        if self.engine != Engine::PostgreSql {
            return None;
        }
        const BUDGET: Duration = Duration::from_secs(3);
        let first_row = |messages: Vec<tokio_postgres::SimpleQueryMessage>| {
            messages.into_iter().find_map(|message| match message {
                tokio_postgres::SimpleQueryMessage::Row(row) => Some(row),
                _ => None,
            })
        };
        let row = tokio::time::timeout(
            BUDGET,
            self.client.simple_query(
                "SELECT host(inet_server_addr()), inet_server_port()::text, \
                 current_database(), pg_is_in_recovery()::text",
            ),
        )
        .await
        .ok()?
        .ok()
        .and_then(first_row)?;
        let address = match (row.get(0), row.get(1)) {
            (Some(host), Some(port)) if host.contains(':') => Some(format!("[{host}]:{port}")),
            (Some(host), Some(port)) => Some(format!("{host}:{port}")),
            _ => None,
        };
        let system_identifier = tokio::time::timeout(
            BUDGET,
            self.client
                .simple_query("SELECT system_identifier::text FROM pg_catalog.pg_control_system()"),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(first_row)
        .and_then(|row| row.get(0).map(str::to_owned));
        Some(super::identity::ServerIdentity {
            system_identifier,
            standby: row.get(3).map(|value| value == "true"),
            address,
            database: row.get(2).unwrap_or_default().to_owned(),
        })
    }

    pub(super) fn identity(&self) -> Option<&super::identity::ServerIdentity> {
        self.identity.as_ref()
    }

    /// Reached through a local forwarder whose remote leg TCP keepalive on
    /// the loopback socket can never reach.
    pub(super) fn forwarded(&self) -> bool {
        matches!(self.route, Route::Ssm(_) | Route::Kube(_))
    }

    /// An empty query: no statement, no snapshot, no change to the session.
    /// It moves bytes over the forwarded leg and proves the server answers.
    pub(super) async fn ping(&self) -> bool {
        matches!(
            tokio::time::timeout(Duration::from_secs(10), self.client.batch_execute("")).await,
            Ok(Ok(()))
        ) && !self.client.is_closed()
    }

    async fn cancel(&self) -> Result<(), String> {
        let socket = self
            .route
            .open()
            .await
            .map_err(|_| "Cancellation connection failed.")?;
        if let Some(tls) = self.tls.clone() {
            self.token
                .cancel_query_raw(
                    socket,
                    CancelTls(postgres_native_tls::TlsConnector::new(
                        tls,
                        &self.endpoint_hostname,
                    )),
                )
                .await
                .map_err(|e| safe_error(&self.engine, e))
        } else {
            self.token
                .cancel_query_raw(CancelStream(socket), tokio_postgres::NoTls)
                .await
                .map_err(|e| safe_error(&self.engine, e))
        }
    }

    pub async fn execute(&mut self, sql: &str, control: Arc<QueryControl>) -> ExecutionSummary {
        control.activity(Activity::Running);
        let mut rows = 0;
        let initial_sequence = self.observer.lock().unwrap().sequence;
        let mut table_read = if self.engine == Engine::PostgreSql {
            control.table_read.lock().unwrap().clone()
        } else {
            None
        };
        let select = super::simple_select::SimpleSelect::parse(sql);
        let transaction_setup = final_transaction_setup_only(sql);
        let fresh_path = self
            .path_observed_at
            .is_some_and(|at| at.elapsed() < PATH_SAMPLE_MAX_AGE)
            && control.state.lock().unwrap().search_path.is_some();
        let mut sampled_before_setup = false;
        let mut projection_keeps_path = false;
        let refresh_before_setup = transaction_setup
            && !(fresh_path && self.engine == Engine::PostgreSql)
            && self
                .observer
                .lock()
                .unwrap()
                .transaction
                .unwrap_or(Transaction::None)
                == Transaction::None;
        {
            let previous_start = control.state.lock().unwrap().transaction_started_at;
            let mut observer = self.observer.lock().unwrap();
            observer.transaction_started_at = previous_start;
            observer.submission_started_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            observer.rollback_hints = transaction::rollback_hints(sql);
            observer.descriptions.clear();
            observer.messages = Default::default();
            observer.oversized = false;
            observer.committed = false;
        }
        let operation = async {
            // Read completion context while idle, before BEGIN can open a
            // transaction whose isolation level the user still needs to set.
            if refresh_before_setup {
                if let Ok(path) = self.search_path().await {
                    control.state.lock().unwrap().search_path = Some(path);
                    sampled_before_setup = true;
                }
            }
            // The probe shares the user's timeout and cancellation window.
            // The explicit Open Data route keeps its previous privilege rule.
            let mut versioned = false;
            if let Some(select) = select
                .as_ref()
                .filter(|_| self.engine == Engine::PostgreSql)
            {
                let explicit = table_read.is_some();
                if let Ok(Some(row)) = self
                    .client
                    .query_typed_opt(
                        TABLE_READ_SQL,
                        &[
                            (&select.relation, Type::TEXT),
                            (&explicit, Type::BOOL),
                            (&select.plain_projection, Type::BOOL),
                        ],
                    )
                    .await
                {
                    let columns: Vec<String> = row.get(3);
                    projection_keeps_path = row.get(4);
                    let projection = select.columns.as_ref();
                    let namespace: String = row.get(1);
                    let relation: String = row.get(2);
                    versioned = select.order_fits(projection.map_or(columns.len(), Vec::len))
                        && match &table_read {
                            Some(read) => read.namespace == namespace && read.relation == relation,
                            None => projection.is_none_or(|selected| {
                                selected.iter().all(|name| columns.contains(name))
                            }),
                        };
                    if versioned && !explicit {
                        table_read = Some(super::table_read::TableRead::from_select(
                            sql,
                            select.from,
                            row.get(0),
                            namespace,
                            relation,
                        ));
                    }
                }
            }
            {
                let mut observer = self.observer.lock().unwrap();
                observer.descriptions.clear();
                observer.messages = Default::default();
            }
            // Reused for every row: a cell is copied once, into its stored row.
            let mut built = super::results::RowBuilder::default();
            let submitted_sql = if versioned {
                &table_read.as_ref().unwrap().internal_sql
            } else {
                sql
            };
            let stream = self
                .client
                .simple_query_raw(submitted_sql)
                .await
                .map_err(|e| execution_error(&self.engine, e))?;
            futures_util::pin_mut!(stream);
            let mut set_index = 0;
            let mut versioned_set = false;
            while let Some(message) = stream.next().await {
                match message.map_err(|e| execution_error(&self.engine, e))? {
                    SimpleQueryMessage::RowDescription(_) => {
                        let mut columns = self
                            .observer
                            .lock()
                            .unwrap()
                            .descriptions
                            .pop_front()
                            .ok_or_else(|| PostgresFailure {
                                status: QueryStatus::Failed,
                                message: format!(
                                    "{} native metadata was not available.",
                                    self.engine.display_name()
                                ),
                            })?;
                        versioned_set = versioned && set_index == 0;
                        if versioned_set {
                            if columns.len() < 3
                                || columns[columns.len() - 3..]
                                    .iter()
                                    .map(|column| column.name.as_str())
                                    .collect::<Vec<_>>()
                                    != table_read
                                        .as_ref()
                                        .unwrap()
                                        .version_columns
                                        .iter()
                                        .map(String::as_str)
                                        .collect::<Vec<_>>()
                            {
                                return Err(PostgresFailure {
                                    status: QueryStatus::Failed,
                                    message: "Result row version metadata was unavailable.".into(),
                                });
                            }
                            columns.truncate(columns.len() - 3);
                        }
                        let stored = if versioned_set {
                            control.table_columns(columns, &table_read.as_ref().unwrap().node_id)
                        } else {
                            control.columns(columns)
                        };
                        set_index += 1;
                        if !stored {
                            return Ok(QueryStatus::Truncated);
                        }
                    }
                    SimpleQueryMessage::Row(row) => {
                        rows += 1;
                        built.clear();
                        let visible = row.len() - if versioned_set { 3 } else { 0 };
                        for column in 0..visible {
                            match row
                                .try_get(column)
                                .map_err(|e| execution_error(&self.engine, e))?
                            {
                                None => built.null(),
                                Some(value) => built.text(value),
                            }
                        }
                        let version = if versioned_set {
                            match (
                                row.try_get(visible),
                                row.try_get(visible + 1),
                                row.try_get(visible + 2),
                            ) {
                                (Ok(Some(table_oid)), Ok(Some(xmin)), Ok(Some(ctid))) => {
                                    Some(super::results::RowVersion {
                                        table_oid: table_oid.into(),
                                        xmin: xmin.into(),
                                        ctid: ctid.into(),
                                    })
                                }
                                _ => None,
                            }
                        } else {
                            None
                        };
                        if !control.retain_row(
                            &built,
                            versioned_set.then_some(version),
                            "Automatic row limit reached.",
                        ) {
                            return Ok(QueryStatus::Truncated);
                        }
                    }
                    _ => {}
                }
            }
            Ok::<_, PostgresFailure>(QueryStatus::Completed)
        };
        let (mut status, mut message, stopped) = tokio::select! {
            biased;
            _ = control.cancelled() => (QueryStatus::Cancelled, "Cancellation requested; the query may have completed before cancellation.".to_string(), true),
            result = tokio::time::timeout(self.timeout, operation) => match result {
                Err(_) => (QueryStatus::TimedOut, "Query timeout reached; cancellation requested. The query may have completed before cancellation.".to_string(), true),
                Ok(Err(error)) => (error.status, error.message, false),
                Ok(Ok(QueryStatus::Truncated)) => (QueryStatus::Truncated, "Result truncated at the retained row/decoded-memory limit.".to_string(), true),
                Ok(Ok(_)) => (QueryStatus::Completed, "Query completed.".to_string(), false),
            }
        };
        // Dropping the response stream lets the driver discard remaining frames.
        // An empty simple-query fence proves that it processed ReadyForQuery,
        // including after an ErrorResponse (which ends the public stream early).
        let mut reusable = if status == QueryStatus::Completed {
            !self.client.is_closed() && self.observer.lock().unwrap().sequence > initial_sequence
        } else {
            let recovery = async {
                if stopped {
                    control.activity(Activity::Cancelling);
                    self.cancel().await?;
                }
                control.activity(Activity::Draining);
                self.client
                    .batch_execute("")
                    .await
                    .map_err(|e| safe_error(&self.engine, e))?;
                Ok::<_, String>(())
            };
            matches!(tokio::time::timeout(RECOVERY, recovery).await, Ok(Ok(())))
                && !self.client.is_closed()
        };
        if self.observer.lock().unwrap().oversized {
            status = QueryStatus::Truncated;
        }
        if reusable {
            let observer = self.observer.lock().unwrap();
            if let Some(transaction) = observer.transaction {
                control.postgres_state(
                    transaction,
                    Affinity::Unknown,
                    observer.transaction_started_at,
                );
            }
        } else {
            self.task.abort();
            message.push_str(" Session state was lost; use Reconnect before running again.");
        }
        // Read from the SQL connection itself: SET [LOCAL] search_path in this
        // tab may differ from the role's metadata connection. A failed block
        // cannot answer until it is rolled back, so retain the last good path.
        // Configuration and transaction-control commands must not acquire a
        // hidden snapshot. Defer a changed path until the user's next query;
        // otherwise completion could borrow this session's previous path.
        // Capture user-query messages before any internal search_path read so
        // hidden utility tags never appear in QueryOutcome.messages.
        *control.messages.lock().unwrap() =
            std::mem::take(&mut self.observer.lock().unwrap().messages);
        let transaction = control.state.lock().unwrap().transaction;
        if sampled_before_setup {
            self.path_observed_at = Some(Instant::now());
        }
        if reusable && transaction == Transaction::Active && transaction_setup {
            if setup_changes_search_path(sql) {
                control.state.lock().unwrap().search_path = None;
                self.path_observed_at = None;
            }
        } else if reusable && transaction != Transaction::Failed {
            let keep_fresh_path = status == QueryStatus::Completed
                && self.engine == Engine::PostgreSql
                && fresh_path
                && self
                    .path_observed_at
                    .is_some_and(|at| at.elapsed() < PATH_SAMPLE_MAX_AGE)
                && (projection_keeps_path || constant_select(sql));
            if !keep_fresh_path {
                match tokio::time::timeout(Duration::from_secs(3), self.search_path()).await {
                    Ok(Ok(path)) => {
                        control.state.lock().unwrap().search_path = Some(path);
                        self.path_observed_at = Some(Instant::now());
                    }
                    Ok(Err(_)) => self.path_observed_at = None,
                    Err(_) => {
                        // An unfenced search_path query may still be in flight on
                        // the wire; do not reuse this connection for the next query.
                        reusable = false;
                        self.task.abort();
                    }
                }
            }
        }
        ExecutionSummary {
            status,
            rows_seen: rows,
            message,
            reusable,
            committed: self.observer.lock().unwrap().committed,
        }
    }
}
struct PostgresFailure {
    status: QueryStatus,
    message: String,
}
fn execution_error(engine: &Engine, error: tokio_postgres::Error) -> PostgresFailure {
    let status = if error.code().is_some_and(|code| code.code() == "57014") {
        // 57014 covers both timeout and external cancellation. PostgreSQL has
        // no timeout-specific SQLSTATE; do not call every server cancel a timeout.
        if error
            .as_db_error()
            .is_some_and(|db| db.message() == "canceling statement due to statement timeout")
        {
            QueryStatus::TimedOut
        } else {
            QueryStatus::Cancelled
        }
    } else {
        QueryStatus::Failed
    };
    let message = match status {
        QueryStatus::TimedOut => format!("{} statement timeout reached.", engine.display_name()),
        QueryStatus::Cancelled => format!(
            "{} stopped the query (SQLSTATE 57014) due to cancellation or statement timeout.",
            engine.display_name()
        ),
        _ => safe_error(engine, error),
    };
    PostgresFailure { status, message }
}
fn safe_error(engine: &Engine, error: tokio_postgres::Error) -> String {
    match error.code() {
        Some(code) => format!(
            "{} rejected the operation (SQLSTATE {}).",
            engine.display_name(),
            code.code()
        ),
        None => {
            format!(
                "{} operation failed. Check the connection, TLS and server settings.",
                engine.display_name()
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transaction_setup_defers_metadata_reads_until_the_user_queries() {
        for sql in [
            "BEGIN",
            "START TRANSACTION",
            "/* setup */ BEGIN WORK; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
            "-- setup\nSET TRANSACTION READ WRITE",
            "BEGIN; SET LOCAL statement_timeout = '5s'",
            "SET SESSION statement_timeout TO DEFAULT",
            "SET LOCAL \"statement_timeout\" = '5s'",
            "RESET statement_timeout",
            "SET search_path TO public",
            "SET LOCAL search_path TO private",
            "RESET search_path",
            "SET ROLE other",
            "SET SESSION AUTHORIZATION other",
            "RESET ALL",
            "COMMIT; BEGIN",
            "BEGIN; SELECT 1; COMMIT AND CHAIN",
            "BEGIN; SELECT 1; ROLLBACK AND CHAIN",
            "SELECT 1; COMMIT; BEGIN",
            "COMMIT AND CHAIN",
            "ROLLBACK AND CHAIN",
            "ROLLBACK TO SAVEPOINT kept",
            "SAVEPOINT kept; RELEASE SAVEPOINT kept",
            "SHOW statement_timeout",
            "BEGIN; LOCK TABLE accounts IN ACCESS SHARE MODE",
            "LISTEN changes; NOTIFY changes; UNLISTEN *",
            "FETCH ALL FROM kept; MOVE BACKWARD ALL FROM kept",
            "BEGIN; SELECT 1; PREPARE TRANSACTION 'kept'; BEGIN",
            "/* unclosed",
            "BEGIN; SET LOCAL application_name = 'it\\'; SELECT 1; --'",
        ] {
            assert!(final_transaction_setup_only(sql), "{sql}");
        }
        for sql in [
            "BEGIN; SELECT 1",
            "BEGIN; SELECT 1; BEGIN",
            "BEGIN; SELECT 1; ROLLBACK TO SAVEPOINT kept",
            "BEGIN; SELECT 1; COMMIT PREPARED 'other'",
            "BEGIN; SELECT 1; COMMIT AND CHAIN; SELECT 2",
            "SELECT 'BEGIN; SET TRANSACTION'",
            "",
        ] {
            assert!(!final_transaction_setup_only(sql), "{sql}");
        }
        assert!(setup_changes_search_path(
            "SELECT 1; PREPARE TRANSACTION 'kept'; BEGIN"
        ));
    }
    #[test]
    fn observer_fragmented_ready_statuses() {
        let mut observer = Observer::default();
        for (byte, expected) in [
            (b'I', Transaction::None),
            (b'T', Transaction::Active),
            (b'E', Transaction::Failed),
        ] {
            for part in [b'Z', 0, 0, 0, 5, byte] {
                observer.feed(&[part]).unwrap();
            }
            assert_eq!(observer.transaction, Some(expected));
        }
        assert_eq!(observer.sequence, 3);
    }
    #[test]
    fn observer_skips_payload_without_treating_embedded_z_as_status() {
        let mut observer = Observer::default();
        observer.feed(&[b'D', 0, 0, 0, 10]).unwrap();
        observer.feed(&[b'Z', 0, 0, 0, 5, b'T']).unwrap();
        assert_eq!(observer.sequence, 0);
        observer.feed(&[b'Z', 0, 0, 0, 5, b'I']).unwrap();
        assert_eq!(observer.transaction, Some(Transaction::None));
        assert!(std::mem::size_of::<Observer>() < 256);
    }
    #[test]
    fn observer_rejects_invalid_and_unbounded_frames() {
        for bytes in [
            &[b'D', 0, 0, 0, 3][..],
            &[b'T', 0, 0, 0, 3],
            &[b'Z', 0, 0, 0, 6],
            &[b'Z', 0, 0, 0, 5, b'X'],
            &[b'D', 0x7f, 0xff, 0xff, 0xff],
        ] {
            assert!(Observer::default().feed(bytes).is_err());
        }
    }
    #[test]
    fn explain_prepares_one_read_statement_and_rejects_writes() {
        assert_eq!(
            prepare_explain_sql("SELECT 1;").unwrap(),
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1"
        );
        assert!(prepare_explain_sql("SELECT ';' AS value").is_ok());
        assert!(prepare_explain_sql("SELECT $$;$$ AS value; -- done").is_ok());
        assert!(prepare_explain_sql("/* plan */ -- read\nSELECT 1").is_ok());
        assert!(prepare_explain_sql("UPDATE accounts SET balance = 0").is_err());
        assert!(prepare_explain_sql("SELECT 1; DELETE FROM accounts").is_err());
        assert!(prepare_explain_sql("SELECT 1; SELECT 2").is_err());
        assert!(prepare_explain_sql("SHOW search_path").is_err());
        assert!(prepare_explain_sql("EXPLAIN SELECT 1").is_err());
    }
}

#[cfg(test)]
mod live_tests;
#[cfg(test)]
mod redshift_tests;

#[cfg(test)]
#[tokio::test]
async fn redshift_cursor_csv_distinguishes_null_empty_and_escaped_text() {
    use super::full_export::{CsvSink, Progress};
    let mut output = Vec::new();
    let mut sink = CsvSink::new(&mut output, Arc::new(Progress::default()));
    let mut buffer = Vec::new();
    csv_record(
        &mut sink,
        &mut buffer,
        [None, Some(""), Some(r"\N"), Some("a\"b\nc")].into_iter(),
    )
    .await
    .unwrap();
    assert_eq!(
        String::from_utf8(buffer).unwrap(),
        "\\N,\"\",\"\\N\",\"a\"\"b\nc\"\n"
    );
}
