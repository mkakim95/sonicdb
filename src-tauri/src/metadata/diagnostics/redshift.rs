//! Bounded Redshift reads against the system monitoring views.
use super::{DatabaseDiagnostics, DiagnosticData, DiagnosticSection, RedshiftLock, LIMIT};
use crate::metadata::postgres::{PostgresCatalog, QUERY_TIMEOUT};
use crate::{connections::model::Engine, queries::redact};
use serde::Serialize;
use tokio::time::{timeout_at, Instant};
use tokio_postgres::{Client, SimpleQueryMessage, SimpleQueryRow};

const RECENT_CUTOFF: &str = "DATEADD(hour, -24, TIMEZONE('UTC', GETDATE()::timestamptz))";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftTableHealth {
    pub schema: String,
    pub table: String,
    pub table_id: String,
    pub size_mb: Option<String>,
    pub row_count: Option<String>,
    pub unsorted_percent: Option<String>,
    pub stats_off_percent: Option<String>,
    pub row_skew: Option<String>,
    pub distribution_style: Option<String>,
    pub first_sort_key: Option<String>,
    pub sort_key_count: Option<String>,
    pub sort_keys: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftPerformance {
    pub queries: Vec<RedshiftQueryPerformance>,
    pub alerts: Vec<RedshiftPerformanceAlert>,
    pub step_notice: Option<String>,
    pub alerts_notice: Option<String>,
    pub alerts_truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftQueryPerformance {
    pub query_id: String,
    pub query_type: Option<String>,
    pub status: Option<String>,
    pub started_at: Option<String>,
    pub queue_time_us: Option<String>,
    pub execution_time_us: Option<String>,
    pub spilled_local_blocks: Option<String>,
    pub spilled_remote_blocks: Option<String>,
    pub nested_loop_steps: Option<String>,
    pub broadcast_steps: Option<String>,
    pub redistribution_steps: Option<String>,
    pub query: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftPerformanceAlert {
    pub query_id: String,
    pub occurred_at: Option<String>,
    pub event: String,
    pub solution: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftLoadErrors {
    pub source: RedshiftLoadErrorSource,
    pub errors: Vec<RedshiftLoadError>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum RedshiftLoadErrorSource {
    Sys,
    Stl,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftLoadError {
    pub query_id: String,
    pub table_id: Option<String>,
    pub started_at: Option<String>,
    pub file_name: Option<String>,
    pub line_number: Option<String>,
    pub column_name: Option<String>,
    pub column_type: Option<String>,
    pub position: Option<String>,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, PartialEq)]
enum ReadError {
    Unavailable,
    PermissionDenied,
    TimedOut,
    Failed,
}

impl ReadError {
    fn from_sqlstate(code: Option<&str>) -> Self {
        match code {
            Some("42P01" | "0A000") => Self::Unavailable,
            Some("42501") => Self::PermissionDenied,
            Some("57014") => Self::TimedOut,
            _ => Self::Failed,
        }
    }

    fn message(&self, view: &str) -> String {
        match self {
            Self::Unavailable => format!("This Redshift endpoint does not expose {view}."),
            Self::PermissionDenied => format!("This account cannot read {view}."),
            Self::TimedOut => format!("Reading {view} timed out or was cancelled."),
            Self::Failed => format!("Redshift could not read {view}."),
        }
    }
}

async fn rows(
    client: &Client,
    deadline: Instant,
    sql: &str,
) -> Result<Vec<SimpleQueryRow>, ReadError> {
    let rows = timeout_at(deadline, client.simple_query(sql))
        .await
        .map_err(|_| ReadError::TimedOut)?
        .map_err(|error| ReadError::from_sqlstate(error.code().map(|code| code.code())))?;
    Ok(rows
        .into_iter()
        .filter_map(|message| match message {
            SimpleQueryMessage::Row(row) => Some(row),
            _ => None,
        })
        .collect())
}

fn optional(row: &SimpleQueryRow, index: usize) -> Result<Option<String>, String> {
    row.try_get(index)
        .map(|value| value.map(str::to_owned))
        .map_err(|_| "Redshift returned an unexpected diagnostic response.".into())
}

fn required(row: &SimpleQueryRow, index: usize) -> Result<String, String> {
    optional(row, index)?
        .ok_or_else(|| "Redshift returned an incomplete diagnostic response.".into())
}

fn bounded<T>(
    rows: Vec<SimpleQueryRow>,
    decode: impl Fn(&SimpleQueryRow) -> Result<T, String>,
) -> Result<(Vec<T>, bool), String> {
    let truncated = rows.len() > LIMIT;
    let rows = rows
        .iter()
        .take(LIMIT)
        .map(decode)
        .collect::<Result<_, _>>()?;
    Ok((rows, truncated))
}

async fn limited_visibility(client: &Client, deadline: Instant) -> bool {
    !rows(
        client,
        deadline,
        "SELECT usesuper FROM pg_catalog.pg_user WHERE usename = CURRENT_USER",
    )
    .await
    .is_ok_and(|rows| {
        rows.iter()
            .any(|row| matches!(row.try_get(0), Ok(Some("t"))))
    })
}

pub(super) async fn read(
    catalog: &mut PostgresCatalog,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    let client = catalog.client(None).await?;
    let deadline = Instant::now() + QUERY_TIMEOUT;
    let (data, truncated) = match section {
        DiagnosticSection::RedshiftLocks => return locks(client, deadline).await,
        DiagnosticSection::RedshiftTableHealth => {
            let (tables, truncated) = table_health(client, deadline).await?;
            (DiagnosticData::RedshiftTableHealth(tables), truncated)
        }
        DiagnosticSection::RedshiftPerformance => {
            let (performance, truncated) = performance(client, deadline).await?;
            (DiagnosticData::RedshiftPerformance(performance), truncated)
        }
        DiagnosticSection::RedshiftLoadErrors => {
            let (errors, truncated) = load_errors(client, deadline).await?;
            (DiagnosticData::RedshiftLoadErrors(errors), truncated)
        }
        _ => return Err("This diagnostic is not available for Redshift.".into()),
    };
    Ok(DatabaseDiagnostics {
        data,
        truncated,
        limited_visibility: !matches!(section, DiagnosticSection::RedshiftTableHealth)
            && limited_visibility(client, deadline).await,
    })
}

async fn locks(client: &Client, deadline: Instant) -> Result<DatabaseDiagnostics, String> {
    // System views do not expose an exact wait graph. Show the granted
    // relation locks alongside waiting ones without labeling them blockers.
    let candidates = LIMIT + 1;
    let sql = format!(
        "WITH waiting_relations AS (
            SELECT DISTINCT txn_db, relation FROM svv_transactions
            WHERE NOT granted AND lockable_object_type = 'relation' AND relation IS NOT NULL
            ORDER BY txn_db, relation LIMIT {candidates}
        )
        SELECT t.pid, t.txn_owner, t.txn_db, t.xid, t.txn_start, t.lock_mode,
               t.lockable_object_type, t.relation, t.granted
        FROM svv_transactions t
        LEFT JOIN waiting_relations w
          ON t.lockable_object_type = 'relation' AND w.txn_db = t.txn_db AND w.relation = t.relation
        WHERE NOT t.granted OR w.relation IS NOT NULL
        ORDER BY t.granted, t.txn_start, t.pid, t.relation, t.lock_mode LIMIT {candidates}"
    );
    let (rows, limited_visibility) = timeout_at(deadline, async {
        let visibility = client
            .simple_query("SELECT usesuper FROM pg_catalog.pg_user WHERE usename = CURRENT_USER")
            .await?;
        let see_all = visibility.iter().any(|message| match message {
            SimpleQueryMessage::Row(row) => matches!(row.try_get(0), Ok(Some("t"))),
            _ => false,
        });
        let rows = client.simple_query(&sql).await?;
        Ok::<_, tokio_postgres::Error>((rows, !see_all))
    })
    .await
    .map_err(|_| "Reading Redshift lock diagnostics timed out.")?
    .map_err(|error| match error.code().map(|code| code.code()) {
        Some("42501") => "This account cannot read Redshift lock diagnostics.",
        Some("42P01") => "This Redshift endpoint does not expose SVV_TRANSACTIONS.",
        _ => "Redshift could not read lock diagnostics.",
    })?;
    let rows = rows.into_iter().filter_map(|message| match message {
        SimpleQueryMessage::Row(row) => Some(row),
        _ => None,
    });
    let (locks, truncated) = bounded(rows.collect(), lock)?;
    Ok(DatabaseDiagnostics {
        data: DiagnosticData::RedshiftLocks(locks),
        truncated,
        limited_visibility,
    })
}

fn lock(row: &SimpleQueryRow) -> Result<RedshiftLock, String> {
    let optional = |index| {
        row.try_get(index)
            .map(|value| value.map(str::to_owned))
            .map_err(|_| "Redshift returned an unexpected lock response.".to_string())
    };
    let required = |index| {
        optional(index)?.ok_or_else(|| "Redshift returned an incomplete lock response.".to_string())
    };
    Ok(RedshiftLock {
        pid: required(0)?,
        user: optional(1)?.unwrap_or_default(),
        database: optional(2)?.unwrap_or_default(),
        transaction_id: required(3)?,
        started_at: optional(4)?,
        mode: required(5)?,
        object_type: required(6)?,
        relation_id: optional(7)?,
        granted: match required(8)?.as_str() {
            "t" => true,
            "f" => false,
            _ => return Err("Redshift returned an invalid lock status.".into()),
        },
    })
}

async fn table_health(
    client: &Client,
    deadline: Instant,
) -> Result<(Vec<RedshiftTableHealth>, bool), String> {
    let candidates = LIMIT + 1;
    let top_tables = format!(
        "SELECT s.\"schema\", s.\"table\", s.table_id, s.size, s.tbl_rows, s.unsorted,
                s.stats_off, s.skew_rows, NULLIF(TRIM(s.diststyle), '') AS diststyle,
                NULLIF(TRIM(s.sortkey1), '') AS sortkey1, s.sortkey_num
         FROM pg_catalog.svv_table_info s
         ORDER BY s.size DESC NULLS LAST, s.\"schema\", s.\"table\", s.table_id LIMIT {candidates}"
    );
    let sql = format!(
        "WITH tables AS ({top_tables}), sort_keys AS (
            SELECT c.schema_name, c.table_name,
                   LISTAGG(c.column_name, ', ') WITHIN GROUP (ORDER BY ABS(c.sortkey)) AS names,
                   COUNT(*) AS key_count
            FROM pg_catalog.svv_redshift_columns c
            JOIN tables t ON c.schema_name = t.\"schema\" AND c.table_name = t.\"table\"
            WHERE c.database_name = CURRENT_DATABASE() AND c.sortkey <> 0
            GROUP BY c.schema_name, c.table_name
        )
        SELECT t.*, CASE WHEN s.key_count = t.sortkey_num THEN s.names END
        FROM tables t LEFT JOIN sort_keys s ON s.schema_name = t.\"schema\" AND s.table_name = t.\"table\"
        ORDER BY t.size DESC NULLS LAST, t.\"schema\", t.\"table\", t.table_id"
    );
    let rows = match rows(client, deadline, &sql).await {
        Ok(rows) => rows,
        Err(ReadError::TimedOut) => return Err(ReadError::TimedOut.message("SVV_TABLE_INFO")),
        Err(_) => {
            // Keep the first sort key from SVV_TABLE_INFO if column metadata is unavailable.
            let sql = format!(
                "SELECT t.*, NULL::varchar FROM ({top_tables}) t
                 ORDER BY t.size DESC NULLS LAST, t.\"schema\", t.\"table\", t.table_id"
            );
            rows(client, deadline, &sql)
                .await
                .map_err(|error| error.message("SVV_TABLE_INFO"))?
        }
    };
    bounded(rows, |row| {
        Ok(RedshiftTableHealth {
            schema: required(row, 0)?,
            table: required(row, 1)?,
            table_id: required(row, 2)?,
            size_mb: optional(row, 3)?,
            row_count: optional(row, 4)?,
            unsorted_percent: optional(row, 5)?,
            stats_off_percent: optional(row, 6)?,
            row_skew: optional(row, 7)?,
            distribution_style: optional(row, 8)?,
            first_sort_key: optional(row, 9)?,
            sort_key_count: optional(row, 10)?,
            sort_keys: optional(row, 11)?,
        })
    })
}

async fn performance(
    client: &Client,
    deadline: Instant,
) -> Result<(RedshiftPerformance, bool), String> {
    let candidates = LIMIT + 1;
    let sql = format!(
        "SELECT q.query_id, NULLIF(TRIM(q.query_type), ''), NULLIF(TRIM(q.status), ''), q.start_time,
                q.queue_time, q.execution_time, RTRIM(q.query_text)
         FROM pg_catalog.sys_query_history q
         WHERE q.database_name = CURRENT_DATABASE() AND q.session_id <> PG_BACKEND_PID()
           AND q.start_time >= {RECENT_CUTOFF}
         ORDER BY q.start_time DESC, q.query_id DESC LIMIT {candidates}"
    );
    let history = rows(client, deadline, &sql)
        .await
        .map_err(|error| error.message("SYS_QUERY_HISTORY"))?;
    let (mut queries, truncated) = bounded(history, |row| {
        Ok(RedshiftQueryPerformance {
            query_id: required(row, 0)?,
            query_type: optional(row, 1)?,
            status: optional(row, 2)?,
            started_at: optional(row, 3)?,
            queue_time_us: optional(row, 4)?,
            execution_time_us: optional(row, 5)?,
            spilled_local_blocks: None,
            spilled_remote_blocks: None,
            nested_loop_steps: None,
            broadcast_steps: None,
            redistribution_steps: None,
            query: redact::for_history(&optional(row, 6)?.unwrap_or_default(), &Engine::Redshift),
        })
    })?;

    let step_notice = performance_steps(client, deadline, &mut queries)
        .await
        .err();

    // STL query IDs identify child queries and cannot be matched to SYS query IDs.
    let sql = format!(
        "SELECT DISTINCT a.query, a.event_time, TRIM(a.event), NULLIF(TRIM(a.solution), '')
         FROM pg_catalog.stl_alert_event_log a
         JOIN pg_catalog.stl_query q ON q.query = a.query AND q.userid = a.userid AND q.xid = a.xid
         WHERE q.\"database\" = CURRENT_DATABASE()
           AND a.event_time >= {RECENT_CUTOFF}
         ORDER BY 2 DESC, 1 DESC, 3, 4 LIMIT {candidates}"
    );
    let (alerts, alerts_truncated, alerts_notice) = match rows(client, deadline, &sql).await {
        Ok(rows) => {
            let (alerts, truncated) = bounded(rows, |row| {
                Ok(RedshiftPerformanceAlert {
                    query_id: required(row, 0)?,
                    occurred_at: optional(row, 1)?,
                    event: required(row, 2)?,
                    solution: optional(row, 3)?,
                })
            })?;
            (alerts, truncated, None)
        }
        Err(error) => (vec![], false, Some(error.message("STL_ALERT_EVENT_LOG"))),
    };
    Ok((
        RedshiftPerformance {
            queries,
            alerts,
            step_notice,
            alerts_notice,
            alerts_truncated,
        },
        truncated,
    ))
}

async fn performance_steps(
    client: &Client,
    deadline: Instant,
    queries: &mut [RedshiftQueryPerformance],
) -> Result<(), String> {
    if queries.is_empty() {
        return Ok(());
    }
    // Reuse the bounded snapshot's IDs after parsing them as numeric literals.
    let ids = queries
        .iter()
        .map(|query| query.query_id.parse::<i64>().map(|id| id.to_string()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "Redshift returned an invalid query ID.")?
        .join(", ");
    // Step-level rows exclude aggregate levels that could double-count spills.
    let sql = format!(
        "SELECT query_id, SUM(spilled_block_local_disk::decimal(38,0)),
                SUM(spilled_block_remote_disk::decimal(38,0)),
                COUNT(CASE WHEN TRIM(step_name) = 'nestloop' THEN 1 END),
                COUNT(CASE WHEN TRIM(step_name) = 'broadcast' THEN 1 END),
                COUNT(CASE WHEN TRIM(step_name) = 'distribute' THEN 1 END)
         FROM pg_catalog.sys_query_detail
         WHERE query_id IN ({ids}) AND step_id >= 0 AND start_time >= {RECENT_CUTOFF}
         GROUP BY query_id"
    );
    let rows = rows(client, deadline, &sql)
        .await
        .map_err(|error| error.message("SYS_QUERY_DETAIL"))?;
    for row in &rows {
        let id = required(row, 0)?;
        if let Some(query) = queries.iter_mut().find(|query| query.query_id == id) {
            query.spilled_local_blocks = optional(row, 1)?;
            query.spilled_remote_blocks = optional(row, 2)?;
            query.nested_loop_steps = optional(row, 3)?;
            query.broadcast_steps = optional(row, 4)?;
            query.redistribution_steps = optional(row, 5)?;
        }
    }
    Ok(())
}

async fn load_errors(
    client: &Client,
    deadline: Instant,
) -> Result<(RedshiftLoadErrors, bool), String> {
    let candidates = LIMIT + 1;
    let sys = format!(
        "SELECT e.query_id, e.table_id, e.start_time, NULLIF(TRIM(e.file_name), ''),
                CASE WHEN e.line_number >= 0 THEN e.line_number END, NULLIF(TRIM(e.column_name), ''),
                NULLIF(TRIM(e.column_type), ''), CASE WHEN e.position >= 0 THEN e.position END,
                e.error_code, TRIM(e.error_message)
         FROM pg_catalog.sys_load_error_detail e
         WHERE e.database_name = CURRENT_DATABASE()
           AND e.start_time >= {RECENT_CUTOFF}
         ORDER BY 3 DESC, 1 DESC, 4, 5, 6, 8, 9 LIMIT {candidates}"
    );
    let (rows, source) = match rows(client, deadline, &sys).await {
        Ok(rows) => (rows, RedshiftLoadErrorSource::Sys),
        Err(ReadError::Unavailable) => {
            // Scope the legacy view through STL_QUERY. Raw rows and field values can contain sensitive data.
            let stl = format!(
                "SELECT e.query, e.tbl, e.starttime, NULLIF(TRIM(e.filename), ''),
                        CASE WHEN e.line_number >= 0 THEN e.line_number END, NULLIF(TRIM(e.colname), ''),
                        NULLIF(TRIM(e.type), ''), CASE WHEN e.position >= 0 THEN e.position END,
                        e.err_code, TRIM(e.err_reason)
                 FROM pg_catalog.stl_load_errors e
                 JOIN pg_catalog.stl_query q ON q.query = e.query AND q.userid = e.userid
                 WHERE q.\"database\" = CURRENT_DATABASE()
                   AND e.starttime >= {RECENT_CUTOFF}
                 ORDER BY 3 DESC, 1 DESC, 4, 5, 6, 8, 9 LIMIT {candidates}"
            );
            let rows = rows(client, deadline, &stl)
                .await
                .map_err(|error| error.message("STL_LOAD_ERRORS"))?;
            (rows, RedshiftLoadErrorSource::Stl)
        }
        Err(error) => return Err(error.message("SYS_LOAD_ERROR_DETAIL")),
    };
    let (errors, truncated) = bounded(rows, |row| {
        Ok(RedshiftLoadError {
            query_id: required(row, 0)?,
            table_id: optional(row, 1)?,
            started_at: optional(row, 2)?,
            file_name: optional(row, 3)?,
            line_number: optional(row, 4)?,
            column_name: optional(row, 5)?,
            column_type: optional(row, 6)?,
            position: optional(row, 7)?,
            error_code: optional(row, 8)?,
            message: required(row, 9)?,
        })
    })?;
    Ok((RedshiftLoadErrors { source, errors }, truncated))
}
