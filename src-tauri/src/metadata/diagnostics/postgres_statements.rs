//! The most expensive statements of one database, from pg_stat_statements.
use super::{postgres::full_visibility, DiagnosticOrder, LIMIT};
use crate::{
    connections::model::Engine,
    metadata::{objects::quote_identifier, postgres::QUERY_TIMEOUT},
    queries::redact,
};
use serde::Serialize;
use tokio_postgres::Client;

/// Characters of SQL returned for one statement.
const TEXT_LIMIT: usize = 16_384;

/// Why the statistics cannot be read is an ordinary answer, not an error,
/// because an error closes the shared metadata connection.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum StatementAvailability {
    Ready,
    NotInstalled,
    NotLoaded,
    NotPermitted,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlowQueries {
    pub availability: StatementAvailability,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub collecting_for_ms: Option<u64>,
    pub statements: Vec<SlowStatement>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlowStatement {
    pub query_id: Option<String>,
    pub user: String,
    pub calls: String,
    pub total_ms: f64,
    pub mean_ms: f64,
    pub rows: String,
    /// Absent when the server hides the text from this account.
    pub query: Option<String>,
    /// Full, visible and unredacted, so it can be run again.
    pub text_complete: bool,
}

pub(super) struct Statements {
    pub queries: SlowQueries,
    pub truncated: bool,
    pub limited_visibility: bool,
}

pub(super) async fn read(client: &Client, order: DiagnosticOrder) -> Result<Statements, String> {
    tokio::time::timeout(QUERY_TIMEOUT, read_statistics(client, order))
        .await
        .map_err(|_| "Reading PostgreSQL query statistics timed out.".to_string())?
}

async fn read_statistics(client: &Client, order: DiagnosticOrder) -> Result<Statements, String> {
    // The extension can live in any schema. Its version, not the server's,
    // decides the column names and whether the reset time is available.
    const EXTENSION: &str = "SELECT n.nspname::text, \
EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid \
WHERE c.relnamespace = n.oid AND c.relname = 'pg_stat_statements' AND a.attname = 'total_exec_time'), \
EXISTS (SELECT 1 FROM pg_catalog.pg_class c \
WHERE c.relnamespace = n.oid AND c.relname = 'pg_stat_statements_info') \
FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace \
WHERE e.extname = 'pg_stat_statements'";
    let Some(extension) = client.query_opt(EXTENSION, &[]).await.map_err(failure)? else {
        return Ok(unavailable(StatementAvailability::NotInstalled));
    };
    let schema: String = extension.get(0);
    let sql = statements_sql(&schema, extension.get(1), order)?;
    let rows = match client.query(&sql, &[&((LIMIT + 1) as i64)]).await {
        Ok(rows) => rows,
        Err(error) => {
            return match error.code().map(|code| code.code()) {
                Some("55000") => Ok(unavailable(StatementAvailability::NotLoaded)),
                Some("42501") => Ok(unavailable(StatementAvailability::NotPermitted)),
                _ => Err(failure(error)),
            }
        }
    };
    let collecting_for_ms = if extension.get(2) {
        let sql = format!(
            "SELECT FLOOR(EXTRACT(EPOCH FROM (pg_catalog.clock_timestamp() - stats_reset)) * 1000)::bigint \
FROM {}.pg_stat_statements_info",
            quote_identifier(&Engine::PostgreSql, &schema)
        );
        // The age only annotates the list, so the list stands without it.
        client
            .query_opt(&sql, &[])
            .await
            .ok()
            .flatten()
            .and_then(|row| row.get::<_, Option<i64>>(0))
            .map(|value| value.max(0) as u64)
    } else {
        None
    };
    let limited_visibility = !full_visibility(client).await.map_err(failure)?;
    Ok(Statements {
        truncated: rows.len() > LIMIT,
        limited_visibility,
        queries: SlowQueries {
            availability: StatementAvailability::Ready,
            collecting_for_ms,
            statements: rows
                .iter()
                .take(LIMIT)
                .map(|row| {
                    let (query, text_complete) = statement_text(row.get(6));
                    SlowStatement {
                        query_id: row.get(0),
                        user: row.get(1),
                        calls: row.get(2),
                        total_ms: row.get(3),
                        mean_ms: row.get(4),
                        rows: row.get(5),
                        query,
                        text_complete,
                    }
                })
                .collect(),
        },
    })
}

fn unavailable(availability: StatementAvailability) -> Statements {
    Statements {
        queries: SlowQueries {
            availability,
            collecting_for_ms: None,
            statements: Vec::new(),
        },
        truncated: false,
        limited_visibility: false,
    }
}

fn failure(_: tokio_postgres::Error) -> String {
    "PostgreSQL could not read query statistics.".into()
}

fn statements_sql(
    schema: &str,
    exec_columns: bool,
    order: DiagnosticOrder,
) -> Result<String, String> {
    let (total, mean) = if exec_columns {
        ("total_exec_time", "mean_exec_time")
    } else {
        ("total_time", "mean_time")
    };
    let rank = match order {
        DiagnosticOrder::TotalTime => total,
        DiagnosticOrder::MeanTime => mean,
        DiagnosticOrder::Calls => "calls",
        _ => return Err(super::WRONG_ORDER.into()),
    };
    // One character more than the limit shows that the text was cut.
    Ok(format!(
        "SELECT s.queryid::text, COALESCE(r.rolname::text, ''), s.calls::text, s.{total}, s.{mean}, \
s.rows::text, pg_catalog.left(s.query, {}) \
FROM {}.pg_stat_statements s LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.userid \
WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()) \
ORDER BY s.{rank} DESC, s.queryid LIMIT $1",
        TEXT_LIMIT + 1,
        quote_identifier(&Engine::PostgreSql, schema)
    ))
}

/// The text to show, and whether it is exactly what the server recorded.
fn statement_text(raw: Option<&str>) -> (Option<String>, bool) {
    let Some(raw) = raw.filter(|raw| *raw != "<insufficient privilege>") else {
        return (None, false);
    };
    let shown = match raw.char_indices().nth(TEXT_LIMIT) {
        Some((end, _)) => &raw[..end],
        None => raw,
    };
    // Utility statements keep their literals, including passwords.
    let redacted = redact::for_history(shown, &Engine::PostgreSql);
    let complete = shown.len() == raw.len() && redacted == raw;
    (Some(redacted), complete)
}

#[cfg(test)]
mod tests {
    use super::DiagnosticOrder::{Calls, MeanTime, Size, TotalTime};
    use super::*;

    #[test]
    fn postgres_statements_use_the_extension_schema_and_its_column_names() {
        let sql =
            |schema, exec_columns, order| statements_sql(schema, exec_columns, order).unwrap();
        assert!(sql("extensions", true, TotalTime).contains("\"extensions\".pg_stat_statements"));
        assert!(sql("odd\"name", true, TotalTime).contains("\"odd\"\"name\".pg_stat_statements"));
        assert!(sql("public", true, TotalTime).contains("ORDER BY s.total_exec_time DESC"));
        assert!(sql("public", true, MeanTime).contains("ORDER BY s.mean_exec_time DESC"));
        assert!(sql("public", true, Calls).contains("ORDER BY s.calls DESC"));
        // Extension versions before 1.8 name the columns total_time and mean_time.
        assert!(sql("public", false, MeanTime).contains("ORDER BY s.mean_time DESC"));
        assert!(!sql("public", false, TotalTime).contains("exec_time"));
        assert!(statements_sql("public", true, Size).is_err());
    }

    #[test]
    fn postgres_statements_text_is_complete_only_when_visible_and_unchanged() {
        assert_eq!(
            statement_text(Some("SELECT $1")),
            (Some("SELECT $1".into()), true)
        );
        assert_eq!(
            statement_text(Some("<insufficient privilege>")),
            (None, false)
        );
        // The server reports no text after its query text file was discarded.
        assert_eq!(statement_text(None), (None, false));
        let (text, complete) = statement_text(Some("ALTER ROLE a PASSWORD 'secret'"));
        assert!(!text.unwrap().contains("secret"));
        assert!(!complete);
    }

    #[test]
    fn postgres_statements_text_is_cut_by_characters_and_never_leaks_a_cut_password() {
        let (text, complete) = statement_text(Some(&"x".repeat(TEXT_LIMIT)));
        assert_eq!((text.unwrap().len(), complete), (16_384, true));
        let (text, complete) = statement_text(Some(&"ж".repeat(TEXT_LIMIT + 1)));
        assert_eq!((text.unwrap().chars().count(), complete), (16_384, false));
        // The closing quote is beyond the limit.
        let prefix = "ALTER ROLE a PASSWORD 'secret";
        let cut = format!("{prefix}{}'", "s".repeat(TEXT_LIMIT));
        let (text, complete) = statement_text(Some(&cut));
        assert!(!text.unwrap().contains("secret"));
        assert!(!complete);
    }
}
