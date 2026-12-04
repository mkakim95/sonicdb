use super::{clickhouse::ClickHouseCatalog, postgres::PostgresCatalog, Catalog, MetadataManager};
use crate::connections::model::{validate_id, validate_identity, Engine};
use crate::connections::{self, model::ConnectionDraft};
use serde::Serialize;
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
