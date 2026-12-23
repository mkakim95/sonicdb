//! Table sizes, dead rows and maintenance ages for one PostgreSQL database.
use super::{postgres::diagnostic_error, DiagnosticOrder, LIMIT};
use crate::metadata::postgres::QUERY_TIMEOUT;
use serde::Serialize;
use tokio_postgres::{Client, Row};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PostgresTables {
    /// Sizes come from the catalog instead of the table files.
    pub estimated: bool,
    pub tables: Vec<PostgresTable>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PostgresTable {
    pub schema: String,
    pub table: String,
    pub total_bytes: Option<String>,
    pub index_bytes: Option<String>,
    pub live_rows: String,
    pub dead_rows: String,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub vacuumed_ago_ms: Option<u64>,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub analyzed_ago_ms: Option<u64>,
    /// For this table or for the whole server.
    pub autovacuum_off: bool,
}

pub(super) async fn read(
    client: &Client,
    order: DiagnosticOrder,
) -> Result<(PostgresTables, bool), String> {
    let timed_out = |_| "Reading PostgreSQL table sizes timed out.".to_string();
    let exact = tokio::time::timeout(QUERY_TIMEOUT, read_exact(client, order))
        .await
        .map_err(timed_out)??;
    let (rows, estimated) = match exact {
        Some(rows) => (rows, false),
        None => {
            let sql = estimated_sql(order)?;
            let limit = (LIMIT + 1) as i64;
            let rows = tokio::time::timeout(QUERY_TIMEOUT, client.query(&sql, &[&limit]))
                .await
                .map_err(timed_out)?
                .map_err(diagnostic_error)?;
            (rows, true)
        }
    };
    let truncated = rows.len() > LIMIT;
    let tables = rows.iter().take(LIMIT).map(table).collect();
    Ok((PostgresTables { estimated, tables }, truncated))
}

/// Exact sizes take a shared lock on each table, so one `ALTER TABLE` could
/// hold up this connection, which the explorer also uses. Returns `None` when
/// a lock or the whole read takes too long.
async fn read_exact(client: &Client, order: DiagnosticOrder) -> Result<Option<Vec<Row>>, String> {
    let sql = exact_sql(order)?;
    client
        .batch_execute(
            "BEGIN READ ONLY; SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '5s'",
        )
        .await
        .map_err(diagnostic_error)?;
    let rows = client.query(&sql, &[&((LIMIT + 1) as i64)]).await;
    // Later reads must not inherit the transaction or its limits. A failure
    // here is an error, so the connection is discarded.
    client
        .batch_execute("ROLLBACK")
        .await
        .map_err(diagnostic_error)?;
    match rows {
        Ok(rows) => Ok(Some(rows)),
        Err(error)
            if error
                .code()
                .is_some_and(|code| matches!(code.code(), "55P03" | "57014")) =>
        {
            Ok(None)
        }
        Err(error) => Err(diagnostic_error(error)),
    }
}

const COLUMNS: &str = "s.relid, s.schemaname::text AS schema_name, s.relname::text AS table_name, \
COALESCE(s.n_live_tup, 0) AS live_rows, COALESCE(s.n_dead_tup, 0) AS dead_rows, \
GREATEST(s.last_vacuum, s.last_autovacuum) AS vacuumed, \
GREATEST(s.last_analyze, s.last_autoanalyze) AS analyzed, c.reloptions";
const SOURCE: &str = "FROM pg_catalog.pg_stat_user_tables s \
JOIN pg_catalog.pg_class c ON c.oid = s.relid";
const FILTER: &str = "WHERE c.relkind IN ('r', 'm') AND c.relpersistence <> 't'";

fn rank(order: DiagnosticOrder) -> Result<&'static str, String> {
    Ok(match order {
        DiagnosticOrder::Size => "total_bytes",
        DiagnosticOrder::DeadRows => "dead_rows",
        _ => return Err(super::WRONG_ORDER.into()),
    })
}

fn exact_sql(order: DiagnosticOrder) -> Result<String, String> {
    const TOTAL: &str = "pg_catalog.pg_total_relation_size";
    let rank = rank(order)?;
    // Touch the files of every table only when the ranking needs them.
    let (inner, total) = match order {
        DiagnosticOrder::Size => (
            format!(", {TOTAL}(s.relid) AS total_bytes"),
            "total_bytes".to_string(),
        ),
        _ => (String::new(), format!("{TOTAL}(relid)")),
    };
    Ok(format!(
        "WITH ranked AS (SELECT {COLUMNS}{inner} {SOURCE} {FILTER} \
ORDER BY {rank} DESC NULLS LAST, schema_name, table_name LIMIT $1) {}",
        details(&total, "pg_catalog.pg_indexes_size(relid)", rank)
    ))
}

/// Reads only the catalog, which an exclusive table lock does not block.
fn estimated_sql(order: DiagnosticOrder) -> Result<String, String> {
    // Before version 14 a table that was never analyzed looks like an empty one.
    const UNKNOWN: &str = "c.relpages = 0 AND (c.reltuples < 0 \
OR pg_catalog.current_setting('server_version_num')::integer < 140000)";
    const BLOCK: &str = "pg_catalog.current_setting('block_size')::bigint";
    let rank = rank(order)?;
    Ok(format!(
        "WITH index_pages AS (SELECT i.indrelid, sum(x.relpages::bigint)::bigint AS pages \
FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid GROUP BY i.indrelid), \
ranked AS (SELECT {COLUMNS}, \
CASE WHEN {UNKNOWN} THEN NULL ELSE (c.relpages::bigint + COALESCE(own.pages, 0) \
+ COALESCE(toast.relpages, 0) + COALESCE(toast_own.pages, 0)) * {BLOCK} END AS total_bytes, \
CASE WHEN {UNKNOWN} THEN NULL ELSE COALESCE(own.pages, 0) * {BLOCK} END AS index_bytes {SOURCE} \
LEFT JOIN index_pages own ON own.indrelid = c.oid \
LEFT JOIN pg_catalog.pg_class toast ON toast.oid = c.reltoastrelid \
LEFT JOIN index_pages toast_own ON toast_own.indrelid = toast.oid {FILTER} \
ORDER BY {rank} DESC NULLS LAST, schema_name, table_name LIMIT $1) {}",
        details("total_bytes", "index_bytes", rank)
    ))
}

fn details(total: &str, index: &str, rank: &str) -> String {
    let age = |column: &str| {
        format!(
            "CASE WHEN {column} IS NOT NULL THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM \
(pg_catalog.clock_timestamp() - {column})) * 1000)::bigint) END"
        )
    };
    // The sort key is qualified because a bare name would mean the text column
    // selected here, and text puts 98304 above 2105344.
    //
    // CASE fixes the evaluation order. AND does not, and casting another
    // option such as fillfactor to a boolean would fail.
    format!(
        "SELECT schema_name, table_name, ({total})::text, ({index})::text, live_rows::text, \
dead_rows::text, {}, {}, \
NOT pg_catalog.current_setting('autovacuum')::boolean OR EXISTS (\
SELECT 1 FROM pg_catalog.pg_options_to_table(reloptions) o \
WHERE CASE WHEN o.option_name = 'autovacuum_enabled' THEN NOT o.option_value::boolean ELSE false END) \
FROM ranked ORDER BY ranked.{rank} DESC NULLS LAST, schema_name, table_name",
        age("vacuumed"),
        age("analyzed"),
    )
}

fn table(row: &Row) -> PostgresTable {
    let age = |index: usize| {
        row.get::<_, Option<i64>>(index)
            .map(|value| value.max(0) as u64)
    };
    PostgresTable {
        schema: row.get(0),
        table: row.get(1),
        total_bytes: row.get(2),
        index_bytes: row.get(3),
        live_rows: row.get(4),
        dead_rows: row.get(5),
        vacuumed_ago_ms: age(6),
        analyzed_ago_ms: age(7),
        autovacuum_off: row.get(8),
    }
}
