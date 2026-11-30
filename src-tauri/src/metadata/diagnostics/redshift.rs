//! Pending Redshift locks and visible granted locks on the same relations.
use super::{DatabaseDiagnostics, DiagnosticData, RedshiftLock, LIMIT};
use crate::metadata::postgres::{PostgresCatalog, QUERY_TIMEOUT};
use tokio_postgres::{SimpleQueryMessage, SimpleQueryRow};

pub(super) async fn read(catalog: &mut PostgresCatalog) -> Result<DatabaseDiagnostics, String> {
    let client = catalog.client(None).await?;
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
    let (rows, limited_visibility) = tokio::time::timeout(QUERY_TIMEOUT, async {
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
    let locks = rows
        .iter()
        .filter_map(|message| match message {
            SimpleQueryMessage::Row(row) => Some(lock(row)),
            _ => None,
        })
        .collect::<Result<Vec<_>, _>>()?;
    let truncated = locks.len() > LIMIT;
    Ok(DatabaseDiagnostics {
        data: DiagnosticData::RedshiftLocks(locks.into_iter().take(LIMIT).collect()),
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
