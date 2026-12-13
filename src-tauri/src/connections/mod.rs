mod backup;
pub mod clickhouse_transport;
pub(crate) mod client_identity;
#[cfg(any(target_os = "macos", test))]
mod credential_reads;
mod credentials;
mod key_picker;
pub mod model;
pub(crate) mod postgres_tls;
pub(crate) mod postgres_wire;
mod probe;
mod probe_cancellation;
mod redshift_password;
mod store;

use backup::ProfileColor;
use model::{
    ConnectionDraft, ConnectionProfile, DeleteConnectionResult, PasswordChange,
    SaveConnectionResult,
};
use probe::ConnectionTestResult;
use std::sync::{Arc, Mutex};
use tauri::Manager;

// Opening the app initializes only a lock. SQLite/Keychain run lazily on
// blocking workers. Credential reads run after releasing the profile store lock.
#[derive(Default)]
pub struct ConnectionsState(Arc<Mutex<()>>, probe_cancellation::ProbeCancellation);

async fn with_store<R: tauri::Runtime, T: Send + 'static>(
    app: tauri::AppHandle<R>,
    gate: Arc<Mutex<()>>,
    action: impl FnOnce(store::ProfileStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    with_store_then(app, gate, action, Ok).await
}

async fn with_store_then<R: tauri::Runtime, T: Send + 'static, U: Send + 'static>(
    app: tauri::AppHandle<R>,
    gate: Arc<Mutex<()>>,
    prepare: impl FnOnce(store::ProfileStore) -> Result<T, String> + Send + 'static,
    complete: impl FnOnce(T) -> Result<U, String> + Send + 'static,
) -> Result<U, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let guard = gate
            .lock()
            .map_err(|_| "Connection storage is unavailable. Restart SonicDB.")?;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|_| "Application data directory is unavailable.")?
            .join("connections");
        let store =
            store::ProfileStore::open(&directory, credentials::vault(&directory, gate.clone()))?;
        let prepared = prepare(store)?;
        drop(guard);
        complete(prepared)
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
pub async fn set_connection_folder<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    ids: Vec<String>,
    folder: String,
) -> Result<(), String> {
    with_store(app, state.0.clone(), move |store| {
        store.set_folder(&ids, &folder)
    })
    .await
}

#[tauri::command]
pub async fn import_connection_profiles(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
) -> Result<Option<Vec<ProfileColor>>, String> {
    let Some(path) = crate::sql_files::choose_open_path(&app).await? else {
        return Ok(None);
    };
    with_store(app, state.0.clone(), move |store| {
        store.import_profiles(backup::read(&path)?).map(Some)
    })
    .await
}

#[tauri::command]
pub async fn export_connection_profiles(
    app: tauri::AppHandle,
    state: tauri::State<'_, ConnectionsState>,
    colors: Vec<ProfileColor>,
) -> Result<bool, String> {
    let bytes = with_store(app.clone(), state.0.clone(), move |store| {
        backup::encode(
            store
                .list()?
                .into_iter()
                .map(|profile| profile.draft)
                .collect(),
            colors,
        )
    })
    .await?;
    let Some(path) =
        crate::queries::export::choose_destination(&app, "sonicdb-connections.json").await?
    else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || backup::write(&path, &bytes))
        .await
        .map_err(|_| "Could not save the connection profiles file.")??;
    Ok(true)
}

pub(crate) async fn connection_query_policy<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &ConnectionsState,
    id: String,
) -> Result<(bool, model::Engine), String> {
    with_store(app, state.0.clone(), move |store| store.query_policy(&id)).await
}

pub(crate) async fn profile_exists<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &ConnectionsState,
    id: String,
) -> Result<bool, String> {
    with_store(app, state.0.clone(), move |store| store.contains(&id)).await
}

#[tauri::command]
pub async fn save_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
    ssh_passphrase: Option<PasswordChange>,
) -> Result<SaveConnectionResult, String> {
    let edited = draft.id.clone();
    let credentials_changed = !matches!(password, PasswordChange::Keep)
        || !matches!(ssh_passphrase, None | Some(PasswordChange::Keep));
    let (mut saved, previous_draft) = with_store(app.clone(), state.0.clone(), move |store| {
        let previous = draft.id.as_deref().map(|id| store.draft(id)).transpose()?;
        let saved = store.save_with_ssh(
            draft,
            password,
            ssh_passphrase.unwrap_or(PasswordChange::Keep),
        )?;
        Ok((saved, previous))
    })
    .await?;
    // Retire cached metadata, tunnels and credentials before closing sessions
    // so concurrent reads cannot populate the cache from the old target.
    if let Some(id) = edited {
        app.state::<crate::metadata::MetadataManager>().forget(&id);
        crate::metadata::retire_completions(&app, &id);
        app.state::<crate::ssh::SshManager>().forget(&id);
        crate::ssm::forget(&id);
        crate::kube::forget(&id);
        crate::aws::forget(&id);
        let session_stale = credentials_changed
            || previous_draft.as_ref().is_some_and(|previous| {
                previous.read_only != saved.profile.draft.read_only
                    || !previous.same_target(&saved.profile.draft)
            });
        if session_stale
            && app
                .state::<crate::queries::SessionManager>()
                .close_profile(&id)
                .await
                .is_err()
        {
            let message = "The profile was saved, but an open session could not be closed. Disconnect it before running more SQL.";
            saved.warning = Some(match saved.warning.take() {
                Some(existing) => format!("{existing} {message}"),
                None => message.into(),
            });
        }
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
    crate::metadata::retire_completions(&app, &forgotten);
    let _ = app
        .state::<crate::queries::SessionManager>()
        .close_profile(&forgotten)
        .await;
    app.state::<crate::queries::SessionManager>()
        .forget_server(&forgotten);
    app.state::<crate::ssh::SshManager>().forget(&forgotten);
    crate::ssm::forget(&forgotten);
    crate::kube::forget(&forgotten);
    crate::aws::forget(&forgotten);
    // Deleting a connection is how a user asks to be rid of it; its SQL must
    // not stay behind in a file they cannot see. A failure here is reported
    // beside the Keychain's, because the profile itself is already gone.
    let cleared = crate::history::forget_profile(&app, forgotten).await;
    let warning = match (deleted.warning, cleared) {
        (existing, Ok(_)) => existing,
        (None, Err(_)) => {
            Some("The connection was deleted, but its query history could not be removed.".into())
        }
        (Some(existing), Err(_)) => Some(format!(
            "{existing} Its query history could not be removed either."
        )),
    };
    Ok(DeleteConnectionResult { warning })
}

/// A copy of a saved profile, secrets included, under a name of its own.
#[tauri::command]
pub async fn duplicate_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    id: String,
) -> Result<SaveConnectionResult, String> {
    let copy = with_store_then(
        app.clone(),
        state.0.clone(),
        move |store| store.prepare_duplicate(id),
        |resolve| resolve(),
    )
    .await?;
    with_store(app, state.0.clone(), move |store| {
        store.save_duplicate(copy)
    })
    .await
}

/// The form asks for the key by its path, and only a native panel can report
/// one. Cancelling returns `None`, which the form leaves the field alone for.
#[tauri::command]
pub async fn choose_ssh_private_key(app: tauri::AppHandle) -> Result<Option<String>, String> {
    key_picker::choose_private_key(&app).await
}

#[tauri::command]
pub async fn choose_client_tls_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    key_picker::choose_tls_file(&app).await
}

#[tauri::command]
pub async fn choose_connection_path(
    app: tauri::AppHandle,
    kind: String,
) -> Result<Option<String>, String> {
    key_picker::choose_connection_path(&app, &kind).await
}

#[tauri::command]
pub async fn read_ca_certificate_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(path) = key_picker::choose_ca_file(&app).await? else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        if !std::fs::metadata(&path).is_ok_and(|m| m.is_file()) {
            return Err("Choose a regular PEM CA certificate file.".into());
        }
        let file =
            std::fs::File::open(path).map_err(|_| "Could not open the selected CA certificate.")?;
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err("Choose a regular PEM CA certificate file.".into());
        }
        let mut pem = String::new();
        file.take(512 * 1024 + 1)
            .read_to_string(&mut pem)
            .map_err(|_| "Could not read the selected PEM CA certificate.")?;
        postgres_tls::ca_certificates(&pem)?;
        Ok(Some(pem))
    })
    .await
    .map_err(|_| "Could not load the selected CA certificate.")?
}

#[tauri::command]
pub async fn test_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
    ssh_passphrase: Option<PasswordChange>,
    probe_id: Option<String>,
) -> Result<ConnectionTestResult, String> {
    let id = match probe_id {
        Some(id) => uuid::Uuid::parse_str(&id).map_err(|_| "Invalid connection test ID.")?,
        None => uuid::Uuid::new_v4(),
    };
    state
        .1
        .run(id, async {
            let manager = app.state::<crate::ssh::SshManager>().inner().clone();
            let change = ssh_passphrase.unwrap_or(PasswordChange::Keep);
            // Replacing/forgetting a passphrase must prove that credential, not borrow
            // an already authenticated session from an editor.
            let fresh = !matches!(&change, PasswordChange::Keep) || draft.id.is_none();
            let (draft, secret, passphrase) = with_store_then(
                app,
                state.0.clone(),
                move |store| store.prepare_credentials(draft, password, change),
                store::PreparedCredentials::resolve,
            )
            .await?;
            let test_id = if fresh {
                uuid::Uuid::new_v4().to_string()
            } else {
                draft.id.clone().unwrap()
            };
            let request = tunnel_request(manager.clone(), &draft, passphrase, test_id.clone());
            let mut draft = draft;
            if draft.ssm.is_some() || draft.kube.is_some() || draft.uses_aws_database_credentials()
            {
                draft.id = None;
            }
            let _cleanup = fresh.then(|| TemporaryTestTunnel(manager, test_id));
            probe::test_with_tunnel(draft, secret, request).await
        })
        .await
}

struct TemporaryTestTunnel(crate::ssh::SshManager, String);
impl Drop for TemporaryTestTunnel {
    fn drop(&mut self) {
        self.0.forget(&self.1);
    }
}

#[tauri::command]
pub fn cancel_connection_test(
    state: tauri::State<'_, ConnectionsState>,
    probe_id: String,
) -> Result<(), String> {
    state
        .1
        .cancel(uuid::Uuid::parse_str(&probe_id).map_err(|_| "Invalid connection test ID.")?);
    Ok(())
}

/// The databases a draft's server offers, for the connection form's picker.
/// It takes the same secret decisions as `test_connection` and, like it, opens
/// a connection of its own so an unsaved draft can be asked before it exists.
#[tauri::command]
pub async fn list_databases<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, ConnectionsState>,
    draft: ConnectionDraft,
    password: PasswordChange,
    ssh_passphrase: Option<PasswordChange>,
) -> Result<Vec<String>, String> {
    let manager = app.state::<crate::ssh::SshManager>().inner().clone();
    let change = ssh_passphrase.unwrap_or(PasswordChange::Keep);
    // A replaced or forgotten passphrase must prove that credential rather
    // than borrow an authenticated session, exactly as a connection test does.
    let fresh = !matches!(&change, PasswordChange::Keep) || draft.id.is_none();
    let (draft, secret, passphrase) = with_store_then(
        app,
        state.0.clone(),
        move |store| store.prepare_credentials(draft, password, change),
        store::PreparedCredentials::resolve,
    )
    .await?;
    let listing_id = if fresh {
        uuid::Uuid::new_v4().to_string()
    } else {
        draft.id.clone().unwrap()
    };
    let request = tunnel_request(manager.clone(), &draft, passphrase, listing_id.clone());
    let mut draft = draft;
    if draft.ssm.is_some() || draft.kube.is_some() || draft.uses_aws_database_credentials() {
        draft.id = None;
    }
    let listed = crate::metadata::list_databases(&draft, &secret, request).await;
    if fresh {
        manager.forget(&listing_id);
    }
    listed
}

fn tunnel_request(
    manager: crate::ssh::SshManager,
    draft: &ConnectionDraft,
    passphrase: Option<String>,
    profile: String,
) -> Option<crate::ssh::TunnelRequest> {
    draft
        .ssh
        .as_ref()
        .map(|settings| crate::ssh::TunnelRequest {
            manager,
            profile,
            settings: settings.clone(),
            passphrase,
            budget: std::time::Duration::from_secs(draft.connect_timeout_seconds),
        })
}

/// Resolve a saved profile's target without touching its secret. Serving a
/// cached tree must not require Keychain access.
pub(crate) async fn profile_target<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &ConnectionsState,
    id: String,
) -> Result<ConnectionDraft, String> {
    with_store(app, state.0.clone(), move |store| store.draft(&id)).await
}

// Resolve the saved references under the profile lock, then let the vault
// coordinate lookups by reference while a Keychain prompt may be on screen.
pub(crate) async fn session_credentials<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: &ConnectionsState,
    id: String,
) -> Result<(ConnectionDraft, String, Option<crate::ssh::TunnelRequest>), String> {
    let manager = app.state::<crate::ssh::SshManager>().inner().clone();
    let profile = id.clone();
    let (draft, password, passphrase) = with_store_then(
        app,
        state.0.clone(),
        move |store| store.prepare_session_credentials(&profile),
        store::PreparedCredentials::resolve,
    )
    .await?;
    let tunnel = tunnel_request(manager, &draft, passphrase, id);
    Ok((draft, password, tunnel))
}

#[cfg(test)]
#[tokio::test]
async fn a_pending_credential_read_leaves_the_profile_store_available() {
    use std::time::Duration;

    let mock = crate::test_app::mock_app();
    let app = mock.handle();
    let gate = app.state::<ConnectionsState>().0.clone();
    let (started, waiting) = tokio::sync::oneshot::channel();
    let (release, permission) = std::sync::mpsc::channel();
    let task = tokio::spawn(with_store_then(
        app.clone(),
        gate,
        |_| Ok(()),
        move |()| {
            started.send(()).unwrap();
            permission.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(())
        },
    ));
    waiting.await.unwrap();
    let listed = tokio::time::timeout(
        Duration::from_secs(2),
        list_connections(app.clone(), app.state()),
    )
    .await;
    release.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(listed
        .expect("a Keychain wait must leave profile reads available")
        .unwrap()
        .is_empty());
}
