use super::{clickhouse::ClickHouseCatalog, postgres::PostgresCatalog, Catalog, MetadataManager};
use crate::connections::model::{validate_id, validate_identity, Engine};
use crate::connections::{self, model::ConnectionDraft};
use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ActiveQuery {
    pub id: String,
    pub started_at: String,
    pub user: String,
    pub database: String,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub elapsed_ms: u64,
    pub application: String,
    pub client: String,
    pub client_port: u16,
    pub query: String,
}

/// What must still be true of a PostgreSQL session when it is terminated.
/// A process ID alone is not enough: a pooled connection moves on to another
/// transaction, and the server reuses the ID after a session ends.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SessionIdentity {
    pub pid: String,
    pub user: String,
    pub backend_started_at: String,
    pub transaction_started_at: Option<String>,
}

/// Refusals are outcomes rather than errors, because an error closes the
/// metadata connection that the monitor and the explorer share.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum TerminationOutcome {
    Requested,
    SessionChanged,
    NotPermitted,
}

#[cfg(test)]
pub async fn list(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<crate::ssh::SshLease>,
) -> Result<Vec<ActiveQuery>, String> {
    match draft.engine {
        Engine::PostgreSql | Engine::Redshift => {
            PostgresCatalog::connect_with_tunnel(draft, password, tunnel)
                .await?
                .active_queries()
                .await
        }
        Engine::ClickHouse => {
            ClickHouseCatalog::connect_with_tunnel(draft, password, tunnel)
                .await?
                .active_queries()
                .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn cancel(
    draft: &ConnectionDraft,
    password: &str,
    request: Option<crate::ssh::TunnelRequest>,
    id: &str,
    started_at: &str,
    user: &str,
    client: &str,
    client_port: u16,
) -> Result<bool, String> {
    if draft.read_only {
        return Err("This connection is read-only. Query cancellation is disabled.".into());
    }
    validate_identity("Query ID", id, 512)?;
    validate_identity("Query user", user, 512)?;
    validate_identity("Query start", started_at, 128)?;
    let tunnel = match request {
        Some(request) => Some(request.open().await?),
        None => None,
    };
    match draft.engine {
        Engine::PostgreSql | Engine::Redshift => {
            PostgresCatalog::connect_with_tunnel(draft, password, tunnel)
                .await?
                .cancel_active_query(id, started_at, user)
                .await
        }
        Engine::ClickHouse => {
            validate_identity("Client address", client, 128)?;
            ClickHouseCatalog::connect_with_tunnel(draft, password, tunnel)
                .await?
                .cancel_active_query(id, started_at, user, client, client_port)
                .await
        }
    }
}

#[tauri::command]
pub async fn list_active_queries<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    target_key: String,
) -> Result<Vec<ActiveQuery>, String> {
    validate_id(&profile_id)?;
    app.state::<MetadataManager>()
        .poll_catalog(
            &app,
            &profile_id,
            &target_key,
            "The connection changed. Reopen Active queries for the new target.",
            |_| Ok(()),
            |catalog| {
                Box::pin(async move {
                    match catalog {
                        Catalog::Postgres(catalog) => catalog.active_queries().await,
                        Catalog::ClickHouse(catalog) => catalog.active_queries().await,
                    }
                })
            },
        )
        .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cancel_active_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    target_key: String,
    id: String,
    started_at: String,
    user: String,
    client: String,
    client_port: u16,
) -> Result<bool, String> {
    validate_id(&profile_id)?;
    let state = app.state::<connections::ConnectionsState>();
    let (draft, password, request) =
        connections::session_credentials(app.clone(), state.inner(), profile_id).await?;
    if draft.target_key() != target_key {
        return Err("The connection changed. Reopen Active queries for the new target.".into());
    }
    cancel(
        &draft,
        &password,
        request,
        &id,
        &started_at,
        &user,
        &client,
        client_port,
    )
    .await
}

#[tauri::command]
pub async fn terminate_session<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    target_key: String,
    session: SessionIdentity,
) -> Result<TerminationOutcome, String> {
    validate_id(&profile_id)?;
    // An open metadata connection does not notice when its profile becomes
    // read-only, so this reads the saved profile.
    let connections = app.state::<connections::ConnectionsState>();
    if connections::profile_target(app.clone(), connections.inner(), profile_id.clone())
        .await?
        .read_only
    {
        return Err("This connection is read-only. Session termination is disabled.".into());
    }
    validate_identity("Process ID", &session.pid, 512)?;
    validate_identity("Session user", &session.user, 512)?;
    validate_identity("Connection start", &session.backend_started_at, 128)?;
    if let Some(started_at) = &session.transaction_started_at {
        validate_identity("Transaction start", started_at, 128)?;
    }
    // The open metadata connection also works when the server has no
    // connection slots left, which is when a session most needs to be ended.
    app.state::<MetadataManager>()
        .poll_catalog(
            &app,
            &profile_id,
            &target_key,
            "The connection changed. Reopen the monitor for the new target.",
            |engine| match engine {
                Engine::PostgreSql => Ok(()),
                _ => Err("Session termination is available for PostgreSQL only.".into()),
            },
            |catalog| {
                Box::pin(async move {
                    match catalog {
                        Catalog::Postgres(catalog) => catalog.terminate_session(&session).await,
                        Catalog::ClickHouse(_) => {
                            Err("Session termination is available for PostgreSQL only.".into())
                        }
                    }
                })
            },
        )
        .await
}
