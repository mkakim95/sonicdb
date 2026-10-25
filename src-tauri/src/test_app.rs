//! A mock application for tests that need a real `AppHandle`: the connection
//! store, the metadata cache and query history all live under `app_data_dir`,
//! and a test must never read, write or delete what the installed app owns.

use tauri::Manager;

/// An application with a private data directory of its own. The directory goes
/// with the value.
pub struct MockApp {
    pub app: Option<tauri::App<tauri::test::MockRuntime>>,
    pub directory: std::path::PathBuf,
}

impl Drop for MockApp {
    fn drop(&mut self) {
        drop(self.app.take());
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

impl MockApp {
    pub fn handle(&self) -> tauri::AppHandle<tauri::test::MockRuntime> {
        self.app.as_ref().unwrap().handle().clone()
    }
}

pub fn mock_app() -> MockApp {
    mock_app_with_ssh(crate::ssh::SshManager::default())
}

pub fn mock_app_with_ssh(ssh: crate::ssh::SshManager) -> MockApp {
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    // The identifier is what `app_data_dir` is built from. A unique one per run
    // keeps this test out of every other directory, the real app's included.
    context.config_mut().identifier = format!("dev.sonicdb.wiring.{}", uuid::Uuid::new_v4());
    let app = tauri::test::mock_builder()
        .manage(crate::connections::ConnectionsState::default())
        .manage(crate::queries::SessionManager::default())
        .manage(crate::metadata::MetadataManager::default())
        .manage(crate::history::HistoryState::default())
        .manage(crate::saved_queries::SavedQueriesState::default())
        .manage(ssh)
        .build(context)
        .unwrap();
    let directory = app.handle().path().app_data_dir().unwrap();
    MockApp {
        app: Some(app),
        directory,
    }
}
