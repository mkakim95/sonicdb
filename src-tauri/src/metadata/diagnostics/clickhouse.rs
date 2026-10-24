use super::{
    ClickHouseMerge, ClickHouseMutation, ClickHouseReplica, DatabaseDiagnostics, DiagnosticData,
    DiagnosticSection, LIMIT,
};
use crate::metadata::clickhouse::ClickHouseCatalog;
use serde_json::Value;

const INVALID: &str = "ClickHouse returned an unexpected diagnostic response.";
const MUTATIONS: &str = "SELECT database, table, mutation_id, left(command,2048), toString(create_time), parts_to_do, left(latest_failed_part,512), left(latest_fail_reason,2048) FROM system.mutations WHERE is_done = 0 ORDER BY latest_fail_reason != '' DESC, create_time, database, table, mutation_id LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
const MERGES: &str = "SELECT database, table, toUInt64(greatest(0., elapsed) * 1000), progress, num_parts, result_part_name, total_size_bytes_compressed, memory_usage, is_mutation FROM system.merges ORDER BY elapsed DESC, database, table, result_part_name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
const REPLICAS: &str = "SELECT database, table, replica_name, is_readonly, is_session_expired, queue_size, absolute_delay, total_replicas, active_replicas, left(last_queue_update_exception,2048), left(zookeeper_exception,2048) FROM system.replicas ORDER BY is_readonly DESC, is_session_expired DESC, absolute_delay DESC, database, table LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

fn text(row: &[Value], index: usize) -> Result<String, String> {
    row.get(index)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| INVALID.into())
}

fn count(row: &[Value], index: usize) -> Result<String, String> {
    let value = row.get(index).ok_or(INVALID)?;
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse::<u64>().ok())
        .map(|value| value.to_string())
        .ok_or_else(|| INVALID.into())
}

fn flag(row: &[Value], index: usize) -> Result<bool, String> {
    match count(row, index)?.as_str() {
        "0" => Ok(false),
        "1" => Ok(true),
        _ => Err(INVALID.into()),
    }
}

pub(super) async fn read(
    catalog: &ClickHouseCatalog,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    let sql = match section {
        DiagnosticSection::Mutations => MUTATIONS,
        DiagnosticSection::Merges => MERGES,
        DiagnosticSection::Replicas => REPLICAS,
        _ => return Err("This diagnostic is not available for ClickHouse.".into()),
    };
    let mut rows = catalog.rows(sql, &[], LIMIT + 1).await?;
    let truncated = rows.len() > LIMIT;
    rows.truncate(LIMIT);
    let data = match section {
        DiagnosticSection::Mutations => DiagnosticData::Mutations(
            rows.iter()
                .map(|row| {
                    Ok(ClickHouseMutation {
                        database: text(row, 0)?,
                        table: text(row, 1)?,
                        id: text(row, 2)?,
                        command: text(row, 3)?,
                        created_at: text(row, 4)?,
                        parts_to_do: count(row, 5)?,
                        latest_failed_part: text(row, 6)?,
                        latest_fail_reason: text(row, 7)?,
                    })
                })
                .collect::<Result<_, String>>()?,
        ),
        DiagnosticSection::Merges => DiagnosticData::Merges(
            rows.iter()
                .map(|row| {
                    let progress = row
                        .get(3)
                        .and_then(Value::as_f64)
                        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
                        .ok_or(INVALID)?;
                    Ok(ClickHouseMerge {
                        database: text(row, 0)?,
                        table: text(row, 1)?,
                        elapsed_ms: count(row, 2)?.parse().map_err(|_| INVALID)?,
                        progress,
                        parts: count(row, 4)?,
                        result_part: text(row, 5)?,
                        size_bytes: count(row, 6)?,
                        memory_bytes: count(row, 7)?,
                        is_mutation: flag(row, 8)?,
                    })
                })
                .collect::<Result<_, String>>()?,
        ),
        DiagnosticSection::Replicas => DiagnosticData::Replicas(
            rows.iter()
                .map(|row| {
                    Ok(ClickHouseReplica {
                        database: text(row, 0)?,
                        table: text(row, 1)?,
                        replica: text(row, 2)?,
                        read_only: flag(row, 3)?,
                        session_expired: flag(row, 4)?,
                        queue_size: count(row, 5)?,
                        delay_seconds: count(row, 6)?,
                        total_replicas: count(row, 7)?,
                        active_replicas: count(row, 8)?,
                        last_queue_error: text(row, 9)?,
                        keeper_error: text(row, 10)?,
                    })
                })
                .collect::<Result<_, String>>()?,
        ),
        _ => unreachable!(),
    };
    Ok(DatabaseDiagnostics {
        data,
        truncated,
        limited_visibility: false,
    })
}
