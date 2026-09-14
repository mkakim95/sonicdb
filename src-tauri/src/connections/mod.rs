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

async fn with_store<R: tauri::Runtime, T: Send + 'static>(
    app: tauri::AppHandle<R>,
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
pub async fn list_connections<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
) -> Result<Vec<ConnectionProfile>, String> {
    with_store(app, state.0.clone(), |store| store.list()).await
}

#[tauri::command]
pub async fn save_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
) -> Result<SaveConnectionResult, String> {
    let edited = draft.id.clone();
    let saved = with_store(app.clone(), state.0.clone(), move |store| {
        store.save(draft, password)
    })
    .await?;
    // The saved target may authenticate as a different role, so the metadata
    // connection opened for the old configuration must not be reused.
    if let Some(id) = edited {
        app.state::<crate::metadata::MetadataManager>().forget(&id);
        // The saved profile may reach a different bastion, or reach the same
        // one as a different user, so its tunnel must not be reused either.
        app.state::<crate::ssh::SshManager>().forget(&id);
    }
    Ok(saved)
}

#[tauri::command]
pub async fn delete_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    id: String,
) -> Result<DeleteConnectionResult, String> {
    let forgotten = id.clone();
    let deleted = with_store(app.clone(), state.0.clone(), move |store| store.delete(&id)).await?;
    app.state::<crate::metadata::MetadataManager>()
        .forget(&forgotten);
    app.state::<crate::ssh::SshManager>().forget(&forgotten);
    Ok(deleted)
}

#[tauri::command]
pub async fn test_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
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

/// Resolve a saved profile's target without touching its secret. Serving a
/// cached tree must not require Keychain access.
pub(crate) async fn profile_target<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &ConnectionsState,
    id: String,
) -> Result<ConnectionDraft, String> {
    with_store(app, state.0.clone(), move |store| {
        store
            .list()?
            .into_iter()
            .find(|profile| profile.draft.id.as_deref() == Some(&id))
            .map(|profile| profile.draft)
            .ok_or_else(|| "Connection profile no longer exists. Select another profile.".into())
    })
    .await
}

// Resolve only a stored profile, on the existing serialized blocking boundary.
pub(crate) async fn session_credentials<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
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
