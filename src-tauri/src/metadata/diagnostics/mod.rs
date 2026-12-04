//! Bounded, uncached server diagnostics on independent metadata connections.
mod clickhouse;
#[cfg(test)]
mod live_tests;
mod postgres;
mod redshift;

use crate::connections::{
    self,
    model::{validate_id, ConnectionDraft, Engine},
};
use serde::{Deserialize, Serialize};
use tauri::Manager;

pub(super) const LIMIT: usize = 100;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum DiagnosticSection {
    Blocking,
    RedshiftLocks,
    Transactions,
    Mutations,
    Merges,
    Replicas,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PostgresBlocker {
    pub started_at: Option<String>,
    pub pid: String,
    pub user: String,
    pub state: String,
    pub query: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PostgresDiagnosticSession {
    pub started_at: Option<String>,
    pub pid: String,
    pub user: String,
    pub database: String,
    pub application: String,
    pub client: String,
    pub state: String,
    pub query: String,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub query_age_ms: Option<u64>,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub transaction_age_ms: Option<u64>,
    pub wait_event_type: Option<String>,
    pub wait_event: Option<String>,
    pub blockers: Vec<PostgresBlocker>,
    pub blocker_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseMutation {
    pub database: String,
    pub table: String,
    pub id: String,
    pub command: String,
    pub created_at: String,
    pub parts_to_do: String,
    pub latest_failed_part: String,
    pub latest_fail_reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseMerge {
    pub database: String,
    pub table: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub elapsed_ms: u64,
    pub progress: f64,
    pub parts: String,
    pub result_part: String,
    pub size_bytes: String,
    pub memory_bytes: String,
    pub is_mutation: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseReplica {
    pub database: String,
    pub table: String,
    pub replica: String,
    pub read_only: bool,
    pub session_expired: bool,
    pub queue_size: String,
    pub delay_seconds: String,
    pub total_replicas: String,
    pub active_replicas: String,
    pub last_queue_error: String,
    pub keeper_error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftLock {
    pub pid: String,
    pub user: String,
    pub database: String,
    pub transaction_id: String,
    pub started_at: Option<String>,
    pub mode: String,
    pub object_type: String,
    pub relation_id: Option<String>,
    pub granted: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "rows", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum DiagnosticData {
    Blocking(Vec<PostgresDiagnosticSession>),
    RedshiftLocks(Vec<RedshiftLock>),
    Transactions(Vec<PostgresDiagnosticSession>),
    Mutations(Vec<ClickHouseMutation>),
    Merges(Vec<ClickHouseMerge>),
    Replicas(Vec<ClickHouseReplica>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DatabaseDiagnostics {
    pub data: DiagnosticData,
    pub truncated: bool,
    pub limited_visibility: bool,
}

pub async fn read(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<crate::ssh::SshLease>,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    match (&draft.engine, section) {
        (Engine::PostgreSql, DiagnosticSection::Blocking | DiagnosticSection::Transactions) => {
            let mut catalog =
                super::postgres::PostgresCatalog::connect_with_tunnel(draft, password, tunnel)
                    .await?;
            postgres::read(&mut catalog, section).await
        }
        (
            Engine::ClickHouse,
            DiagnosticSection::Mutations | DiagnosticSection::Merges | DiagnosticSection::Replicas,
        ) => {
            let catalog =
                super::clickhouse::ClickHouseCatalog::connect_with_tunnel(draft, password, tunnel)
                    .await?;
            clickhouse::read(&catalog, section).await
        }
        (Engine::PostgreSql, _) => Err("This diagnostic is not available for PostgreSQL.".into()),
        (Engine::Redshift, DiagnosticSection::RedshiftLocks) => {
            let mut catalog =
                super::postgres::PostgresCatalog::connect_with_tunnel(draft, password, tunnel)
                    .await?;
            redshift::read(&mut catalog).await
        }
        (Engine::Redshift, _) => Err("This diagnostic is not available for Redshift.".into()),
        (Engine::ClickHouse, _) => Err("This diagnostic is not available for ClickHouse.".into()),
    }
}

#[tauri::command]
pub async fn database_diagnostics<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    target_key: String,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    validate_id(&profile_id)?;
    let state = app.state::<connections::ConnectionsState>();
    let (draft, password, request) =
        connections::session_credentials(app.clone(), state.inner(), profile_id).await?;
    if draft.target_key() != target_key {
        return Err("The connection changed. Reopen the monitor for the new target.".into());
    }
    let tunnel = match request {
        Some(request) => Some(request.open().await?),
        None => None,
    };
    read(&draft, &password, tunnel, section).await
}
