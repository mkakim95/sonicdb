//! Named SQL kept intentionally, independently of query history retention.
mod store;
use std::{
    sync::{Arc, Mutex},
    time::SystemTime,
};
pub use store::{SavedQueryDraft, SavedQuerySummary};
use tauri::Manager;

#[derive(Default)]
pub struct SavedQueriesState(Arc<Mutex<()>>);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn with_store<R: tauri::Runtime, T: Send + 'static>(
    app: tauri::AppHandle<R>,
    gate: Arc<Mutex<()>>,
    action: impl FnOnce(&store::SavedQueryStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = gate.lock().map_err(|_| store::STORAGE_ERROR)?;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|_| "Application data directory is unavailable.")?
            .join("saved-queries");
        let store = store::SavedQueryStore::open(&directory)?;
        action(&store)
    })
    .await
    .map_err(|_| "Could not complete the saved query operation.")?
}

#[tauri::command]
pub async fn saved_query_list<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SavedQueriesState>,
    profile_id: Option<String>,
    filter: Option<String>,
) -> Result<Vec<SavedQuerySummary>, String> {
    if let Some(id) = &profile_id {
        crate::connections::model::validate_id(id)?;
    }
    with_store(app, state.0.clone(), move |store| {
        store.list(profile_id.as_deref(), filter.as_deref().unwrap_or(""))
    })
    .await
}
#[tauri::command]
pub async fn saved_query_sql<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SavedQueriesState>,
    id: String,
) -> Result<String, String> {
    crate::connections::model::validate_id(&id)?;
    with_store(app, state.0.clone(), move |store| store.sql(&id)).await
}
#[tauri::command]
pub async fn saved_query_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SavedQueriesState>,
    draft: SavedQueryDraft,
) -> Result<SavedQuerySummary, String> {
    if let Some(id) = &draft.id {
        crate::connections::model::validate_id(id)?;
    }
    if let Some(id) = &draft.profile_id {
        crate::connections::model::validate_id(id)?;
    }
    with_store(app, state.0.clone(), move |store| {
        store.save(draft, now_ms())
    })
    .await
}
#[tauri::command]
pub async fn saved_query_delete<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SavedQueriesState>,
    id: String,
) -> Result<(), String> {
    crate::connections::model::validate_id(&id)?;
    with_store(app, state.0.clone(), move |store| store.delete(&id)).await
}

#[cfg(test)]
mod wiring_tests {
    use super::*;
    use tauri::Manager;
    #[tokio::test]
    async fn saved_queries_commands_share_the_private_durable_store() {
        let mock = crate::test_app::mock_app();
        let app = mock.handle();
        let saved = saved_query_save(
            app.clone(),
            app.state(),
            SavedQueryDraft {
                id: None,
                name: "Daily count".into(),
                sql: "SELECT 42;".into(),
                profile_id: None,
                target_key: None,
                database: "".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            saved_query_list(app.clone(), app.state(), None, None)
                .await
                .unwrap(),
            std::slice::from_ref(&saved)
        );
        assert_eq!(
            saved_query_sql(app.clone(), app.state(), saved.id.clone())
                .await
                .unwrap(),
            "SELECT 42;"
        );
        saved_query_delete(app.clone(), app.state(), saved.id)
            .await
            .unwrap();
        assert!(saved_query_list(app.clone(), app.state(), None, None)
            .await
            .unwrap()
            .is_empty());
        assert!(mock
            .directory
            .join("saved-queries/saved_queries.sqlite3")
            .is_file());
    }
    #[tokio::test]
    async fn invalid_identifiers_are_refused_before_creating_the_store() {
        let mock = crate::test_app::mock_app();
        let app = mock.handle();
        assert!(
            saved_query_list(app.clone(), app.state(), Some("invalid".into()), None)
                .await
                .unwrap_err()
                .contains("identifier")
        );
        assert!(saved_query_sql(app.clone(), app.state(), "invalid".into())
            .await
            .unwrap_err()
            .contains("identifier"));
        assert!(
            saved_query_delete(app.clone(), app.state(), "invalid".into())
                .await
                .unwrap_err()
                .contains("identifier")
        );
        assert!(!mock.directory.join("saved-queries").exists());
    }
}
