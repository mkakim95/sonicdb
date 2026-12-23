//! Bounded server diagnostics on the shared metadata connections.
mod clickhouse;
#[cfg(test)]
mod live_tests;
mod postgres;
mod postgres_statements;
mod postgres_tables;
mod redshift;

use super::{Catalog, MetadataManager};
#[cfg(test)]
use crate::connections::model::ConnectionDraft;
use crate::connections::model::{validate_id, Engine};
use serde::{Deserialize, Serialize};
use tauri::Manager;

pub(super) const LIMIT: usize = 100;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum DiagnosticSection {
    Blocking,
    RedshiftLocks,
    RedshiftTableHealth,
    RedshiftPerformance,
    RedshiftLoadErrors,
    Transactions,
    SlowQueries,
    Tables,
    Mutations,
    Merges,
    Replicas,
}

/// Ranking happens on the server, before the row limit.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum DiagnosticOrder {
    TotalTime,
    MeanTime,
    Calls,
    Size,
    DeadRows,
}

const WRONG_ORDER: &str = "This sort order is not available for this diagnostic.";

impl DiagnosticSection {
    fn validate_order(self, order: Option<DiagnosticOrder>) -> Result<(), String> {
        match (self, order) {
            (_, None)
            | (
                Self::SlowQueries,
                Some(
                    DiagnosticOrder::TotalTime | DiagnosticOrder::MeanTime | DiagnosticOrder::Calls,
                ),
            )
            | (Self::Tables, Some(DiagnosticOrder::Size | DiagnosticOrder::DeadRows)) => Ok(()),
            _ => Err(WRONG_ORDER.into()),
        }
    }

    fn validate(self, engine: &Engine) -> Result<(), String> {
        match (engine, self) {
            (
                Engine::PostgreSql,
                Self::Blocking | Self::Transactions | Self::SlowQueries | Self::Tables,
            )
            | (
                Engine::Redshift,
                Self::RedshiftLocks
                | Self::RedshiftTableHealth
                | Self::RedshiftPerformance
                | Self::RedshiftLoadErrors,
            )
            | (Engine::ClickHouse, Self::Mutations | Self::Merges | Self::Replicas) => Ok(()),
            (Engine::PostgreSql, _) => {
                Err("This diagnostic is not available for PostgreSQL.".into())
            }
            (Engine::Redshift, _) => Err("This diagnostic is not available for Redshift.".into()),
            (Engine::ClickHouse, _) => {
                Err("This diagnostic is not available for ClickHouse.".into())
            }
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PostgresBlocker {
    pub started_at: Option<String>,
    /// Absent for anything other than a client session.
    pub backend_started_at: Option<String>,
    pub transaction_started_at: Option<String>,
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
    pub backend_started_at: Option<String>,
    pub transaction_started_at: Option<String>,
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
    RedshiftTableHealth(Vec<redshift::RedshiftTableHealth>),
    RedshiftPerformance(redshift::RedshiftPerformance),
    RedshiftLoadErrors(redshift::RedshiftLoadErrors),
    Transactions(Vec<PostgresDiagnosticSession>),
    SlowQueries(postgres_statements::SlowQueries),
    Tables(postgres_tables::PostgresTables),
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

async fn read_catalog(
    catalog: &mut Catalog,
    section: DiagnosticSection,
    order: Option<DiagnosticOrder>,
) -> Result<DatabaseDiagnostics, String> {
    match catalog {
        Catalog::Postgres(catalog) if catalog.draft.engine == Engine::Redshift => {
            redshift::read(catalog, section).await
        }
        Catalog::Postgres(catalog) => postgres::read(catalog, section, order).await,
        Catalog::ClickHouse(catalog) => clickhouse::read(catalog, section).await,
    }
}

#[cfg(test)]
pub(super) async fn read(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<crate::ssh::SshLease>,
    section: DiagnosticSection,
) -> Result<DatabaseDiagnostics, String> {
    read_ordered(draft, password, tunnel, section, None).await
}

#[cfg(test)]
pub(super) async fn read_ordered(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<crate::ssh::SshLease>,
    section: DiagnosticSection,
    order: Option<DiagnosticOrder>,
) -> Result<DatabaseDiagnostics, String> {
    section.validate(&draft.engine)?;
    section.validate_order(order)?;
    let mut catalog = match draft.engine {
        Engine::PostgreSql | Engine::Redshift => Catalog::Postgres(Box::new(
            super::postgres::PostgresCatalog::connect_with_tunnel(draft, password, tunnel).await?,
        )),
        Engine::ClickHouse => Catalog::ClickHouse(Box::new(
            super::clickhouse::ClickHouseCatalog::connect_with_tunnel(draft, password, tunnel)
                .await?,
        )),
    };
    read_catalog(&mut catalog, section, order).await
}

#[tauri::command]
pub async fn database_diagnostics<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    target_key: String,
    section: DiagnosticSection,
    order: Option<DiagnosticOrder>,
) -> Result<DatabaseDiagnostics, String> {
    validate_id(&profile_id)?;
    section.validate_order(order)?;
    app.state::<MetadataManager>()
        .poll_catalog(
            &app,
            &profile_id,
            &target_key,
            "The connection changed. Reopen the monitor for the new target.",
            |engine| section.validate(engine),
            |catalog| Box::pin(read_catalog(catalog, section, order)),
        )
        .await
}
