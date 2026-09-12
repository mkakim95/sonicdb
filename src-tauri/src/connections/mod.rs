mod credentials;
pub mod model;
mod probe;
mod store;

use model::{
    ConnectionDraft, ConnectionProfile, DeleteConnectionResult, PasswordChange,
    SaveConnectionResult,
};
use probe::ConnectionTestResult;
use std::sync::{Arc, Mutex};
use tauri::Manager;

// Opening the app initializes only a lock. SQLite/Keychain run lazily on
// blocking workers; every credential operation is serialized in this process.
#[derive(Default)]
pub struct ConnectionsState(Arc<Mutex<()>>);

async fn with_store<T: Send + 'static>(
    app: tauri::AppHandle,
    gate: Arc<Mutex<()>>,
    action: impl FnOnce(store::ProfileStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = gate
            .lock()
            .map_err(|_| "Connection storage is unavailable. Restart NimbleDB.")?;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|_| "Application data directory is unavailable.")?
            .join("connections");
        let store =
            store::ProfileStore::open(&directory, Arc::new(credentials::OsCredentialStore))?;
        action(store)
    })
    .await
    .map_err(|_| "Could not complete the connection storage operation.")?
}

#[tauri::command]
pub async fn list_connections(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
) -> Result<Vec<ConnectionProfile>, String> {
    with_store(app, state.0.clone(), |store| store.list()).await
}

#[tauri::command]
pub async fn save_connection(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
) -> Result<SaveConnectionResult, String> {
    with_store(app, state.0.clone(), move |store| {
        store.save(draft, password)
    })
    .await
}

#[tauri::command]
pub async fn delete_connection(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
    id: String,
) -> Result<DeleteConnectionResult, String> {
    with_store(app, state.0.clone(), move |store| store.delete(&id)).await
}

#[tauri::command]
pub async fn test_connection(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
) -> Result<ConnectionTestResult, String> {
    let (draft, secret) = with_store(app, state.0.clone(), move |store| {
        let secret = store.resolve_password(&draft, password)?;
        Ok((draft, secret))
    })
    .await?;
    probe::test(draft, secret).await
}

// Resolve only a stored profile, on the existing serialized blocking boundary.
pub(crate) async fn session_credentials(
    app: tauri::AppHandle,
    state: &ConnectionsState,
    id: String,
) -> Result<(ConnectionDraft, String), String> {
    with_store(app, state.0.clone(), move |store| {
        let profile = store
            .list()?
            .into_iter()
            .find(|profile| profile.draft.id.as_deref() == Some(&id))
            .ok_or("Connection profile no longer exists. Select another profile.")?;
        let password = store.resolve_password(&profile.draft, PasswordChange::Keep)?;
        Ok((profile.draft, password))
    })
    .await
}
