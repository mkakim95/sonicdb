use super::{
    postgres_statements, postgres_tables, DatabaseDiagnostics, DiagnosticData, DiagnosticOrder,
    DiagnosticSection, PostgresDiagnosticSession, LIMIT,
};
use crate::metadata::postgres::{PostgresCatalog, QUERY_TIMEOUT};

pub(super) async fn read(
    catalog: &mut PostgresCatalog,
    section: DiagnosticSection,
    order: Option<DiagnosticOrder>,
) -> Result<DatabaseDiagnostics, String> {
    match section {
        DiagnosticSection::SlowQueries => {
            let client = catalog.client(None).await?;
            let order = order.unwrap_or(DiagnosticOrder::TotalTime);
            let statements = postgres_statements::read(client, order).await?;
            Ok(DatabaseDiagnostics {
                data: DiagnosticData::SlowQueries(statements.queries),
                truncated: statements.truncated,
                limited_visibility: statements.limited_visibility,
            })
        }
        DiagnosticSection::Tables => {
            let client = catalog.client(None).await?;
            let order = order.unwrap_or(DiagnosticOrder::Size);
            let (tables, truncated) = postgres_tables::read(client, order).await?;
            Ok(DatabaseDiagnostics {
                data: DiagnosticData::Tables(tables),
                truncated,
                // PostgreSQL shows table statistics to every account.
                limited_visibility: false,
            })
        }
        _ => read_sessions(catalog, section).await,
    }
}

/// PostgreSQL hides other owners' statistics rather than returning a
/// permission error, so an account without this has a partial view.
pub(super) async fn full_visibility(
    client: &tokio_postgres::Client,
) -> Result<bool, tokio_postgres::Error> {
    let row = client.query_one(
        "SELECT pg_catalog.current_setting('is_superuser')::boolean OR pg_catalog.pg_has_role(CURRENT_USER, 'pg_read_all_stats', 'USAGE')",
        &[],
    ).await?;
    Ok(row.get(0))
}

pub(super) fn diagnostic_error(error: tokio_postgres::Error) -> String {
    if error.code().is_some_and(|code| code.code() == "42501") {
        "This account cannot read PostgreSQL diagnostics."
    } else {
        "PostgreSQL could not read server diagnostics."
    }
    .into()
}

async fn read_sessions(
    catalog: &mut PostgresCatalog,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    let (filter, order) = match section {
        DiagnosticSection::Blocking => ("wait_event_type = 'Lock'", "query_start NULLS LAST, pid"),
        DiagnosticSection::Transactions => (
            "xact_start <= pg_catalog.clock_timestamp() - interval '1 minute'",
            "xact_start, pid",
        ),
        _ => return Err("This diagnostic is not available for PostgreSQL.".into()),
    };
    // Only fixed clauses above enter SQL. Limit before resolving blockers so
    // pg_blocking_pids and its shared-lock-manager work remain bounded.
    let sql = format!("WITH candidates AS (SELECT * FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid() AND {filter} ORDER BY {order} LIMIT $1) \
SELECT s.pid, COALESCE(s.usename::text,''), COALESCE(s.datname::text,''), COALESCE(s.application_name,''), COALESCE(s.client_addr::text,''), COALESCE(s.state,'unknown'), COALESCE(pg_catalog.left(s.query,2048),''), \
CASE WHEN s.query_start IS NOT NULL THEN GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (pg_catalog.clock_timestamp() - s.query_start))*1000)::bigint) END, \
CASE WHEN s.xact_start IS NOT NULL THEN GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (pg_catalog.clock_timestamp() - s.xact_start))*1000)::bigint) END, \
s.wait_event_type, s.wait_event, pg_catalog.cardinality(blocking.pids), \
COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object('pid', b.pid::text, 'startedAt', a.query_start::text, 'backendStartedAt', CASE WHEN a.backend_type = 'client backend' THEN a.backend_start::text END, 'transactionStartedAt', a.xact_start::text, 'user', COALESCE(a.usename::text,''), 'state', CASE WHEN b.pid = 0 THEN 'prepared transaction' ELSE COALESCE(a.state,'unknown') END, 'query', COALESCE(pg_catalog.left(a.query,512),''))) FROM (SELECT pg_catalog.unnest(blocking.pids) AS pid LIMIT 8) b LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = b.pid), '[]'::json), s.query_start::text, s.backend_start::text, s.xact_start::text \
FROM candidates s CROSS JOIN LATERAL (SELECT pg_catalog.pg_blocking_pids(s.pid) AS pids) blocking ORDER BY s.{order}");
    let client = catalog.client(None).await?;
    // Report limited visibility even when all rows are hidden.
    let (rows, limited_visibility) = tokio::time::timeout(QUERY_TIMEOUT, async {
        let full_visibility = full_visibility(client).await?;
        let rows = client.query(&sql, &[&((LIMIT + 1) as i64)]).await?;
        Ok::<_, tokio_postgres::Error>((rows, !full_visibility))
    })
    .await
    .map_err(|_| "Reading PostgreSQL diagnostics timed out.".to_string())?
    .map_err(diagnostic_error)?;
    let truncated = rows.len() > LIMIT;
    let sessions = rows
        .into_iter()
        .take(LIMIT)
        .map(|row| {
            Ok(PostgresDiagnosticSession {
                pid: row.get::<_, i32>(0).to_string(),
                started_at: row.get(13),
                backend_started_at: row.get(14),
                transaction_started_at: row.get(15),
                user: row.get(1),
                database: row.get(2),
                application: row.get(3),
                client: row.get(4),
                state: row.get(5),
                query: row.get(6),
                query_age_ms: row
                    .get::<_, Option<i64>>(7)
                    .map(|value| value.max(0) as u64),
                transaction_age_ms: row
                    .get::<_, Option<i64>>(8)
                    .map(|value| value.max(0) as u64),
                wait_event_type: row.get(9),
                wait_event: row.get(10),
                blocker_count: row.get::<_, i32>(11).max(0) as usize,
                blockers: serde_json::from_value(row.get(12)).map_err(|_| {
                    "PostgreSQL returned an unexpected blocker response.".to_string()
                })?,
            })
        })
        .collect::<Result<_, String>>()?;
    Ok(DatabaseDiagnostics {
        data: match section {
            DiagnosticSection::Blocking => DiagnosticData::Blocking(sessions),
            _ => DiagnosticData::Transactions(sessions),
        },
        truncated,
        limited_visibility,
    })
}
