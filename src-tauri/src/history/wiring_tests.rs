//! The join between query history and the rest of the application, against a
//! real `AppHandle`. Unit tests cannot reach these paths, and none of them
//! needs a database: a submission that never reaches a server is itself one of
//! the things history has to record.

use crate::connections::model::{ConnectionDraft, PasswordChange, TlsMode};
use crate::queries::model::QueryStatus;
use crate::test_app::mock_app;
use tauri::Manager;

/// A profile pointing at a port nothing answers on. Submissions to it fail
/// while connecting, which is exactly the case history must keep.
fn unreachable_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    // Discard: reserved, and refused immediately rather than after a timeout.
    draft.port = 9;
    draft.database = "history_probe".into();
    draft.tls_mode = TlsMode::Disable;
    draft.connect_timeout_seconds = 2;
    draft.id = None;
    draft
}

async fn run(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    profile: &str,
    sql: &str,
) -> crate::queries::model::QueryOutcome {
    crate::queries::execute_query(
        app.clone(),
        app.state(),
        "history-tab".into(),
        profile.into(),
        uuid::Uuid::new_v4().to_string(),
        sql.into(),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("a submission that cannot connect is still an outcome")
}

#[tokio::test]
async fn a_submission_that_never_connected_is_recorded_with_its_profile_and_database() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        unreachable_draft(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.clone().unwrap();
    assert!(
        saved.profile.draft.history_enabled,
        "history is on unless a profile turns it off"
    );

    let outcome = run(&app, &profile, "SELECT 'recorded'").await;
    assert_eq!(outcome.status, QueryStatus::Failed);

    let page = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    let [entry] = &page.entries[..] else {
        panic!("expected one entry, got {}", page.entries.len())
    };
    assert_eq!(entry.profile_id, profile);
    assert_eq!(entry.database, "history_probe");
    assert_eq!(entry.sql_preview, "SELECT 'recorded'");
    assert_eq!(entry.status, "failed");
    assert_eq!(entry.rows_seen, "0");
    assert!(
        entry.error_summary.is_some(),
        "a failure keeps the reason it failed"
    );
    assert_eq!(
        super::query_history_sql(app.clone(), app.state(), entry.id)
            .await
            .unwrap(),
        "SELECT 'recorded'"
    );
}

#[tokio::test]
async fn private_tabs_and_private_profiles_skip_history_even_on_failure() {
    for private_profile in [true, false] {
        let mock = mock_app();
        let app = mock.handle();
        let mut draft = unreachable_draft();
        draft.private_session = Some(private_profile);
        let profile = crate::connections::save_connection(
            app.clone(),
            app.state(),
            draft,
            PasswordChange::Forget,
            None,
        )
        .await
        .unwrap()
        .profile
        .draft
        .id
        .unwrap();
        let outcome = crate::queries::execute_query(
            app.clone(),
            app.state(),
            "private-tab".into(),
            profile,
            uuid::Uuid::new_v4().to_string(),
            "SELECT 1".into(),
            None,
            None,
            None,
            Some("SELECT :private".into()),
            Some(!private_profile),
        )
        .await
        .unwrap();
        assert_eq!(outcome.status, QueryStatus::Failed);
        let page = super::query_history_page(app.clone(), app.state(), None, None, None, None)
            .await
            .unwrap();
        assert!(page.entries.is_empty());
    }
}

#[tokio::test]
async fn recorded_passwords_are_removed_from_preview_and_full_text() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        unreachable_draft(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.unwrap();
    let outcome = run(&app, &profile, "ALTER ROLE probe PASSWORD E'wiring-secret'").await;
    assert_eq!(outcome.status, QueryStatus::Failed);
    let page = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    let [entry] = &page.entries[..] else {
        panic!("expected one history entry")
    };
    let sql = super::query_history_sql(app.clone(), app.state(), entry.id)
        .await
        .unwrap();
    for text in [&entry.sql_preview, &sql] {
        assert!(!text.contains("wiring-secret"));
        assert!(text.contains(crate::queries::redact::REMOVED));
    }
}

#[tokio::test]
async fn history_redaction_uses_the_submission_engine_after_a_profile_edit() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        unreachable_draft(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.clone().unwrap();
    let outcome = run(&app, &profile, "SELECT 1").await;
    assert_eq!(
        outcome.session.engine,
        crate::connections::model::Engine::PostgreSql
    );

    let mut edited = saved.profile.draft;
    edited.engine = crate::connections::model::Engine::ClickHouse;
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        edited,
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    super::record(
        &app,
        &profile,
        super::RecordedSql::Original(
            "ALTER ROLE app PASSWORD 'first-part'\n'suffix-secret'".into(),
        ),
        super::now_ms(),
        &outcome,
        Some("original_database".into()),
        None,
    )
    .await
    .unwrap();
    let page = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    let entry = &page.entries[0];
    assert_eq!(
        entry.sql_preview,
        format!(
            "ALTER ROLE app PASSWORD {}",
            crate::queries::redact::REMOVED
        )
    );
    assert!(
        !super::query_history_sql(app.clone(), app.state(), entry.id)
            .await
            .unwrap()
            .contains("suffix-secret")
    );
}

#[tokio::test]
async fn a_profile_with_history_off_records_nothing_and_deleting_a_profile_takes_its_entries() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        unreachable_draft(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.clone().unwrap();
    run(&app, &profile, "SELECT 'kept'").await;
    crate::queries::close_session(app.clone(), app.state(), "history-tab".into())
        .await
        .unwrap();

    // The switch takes effect on the next submission, without a reconnect.
    let mut disabled = saved.profile.draft.clone();
    disabled.history_enabled = false;
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        disabled,
        PasswordChange::Keep,
        None,
    )
    .await
    .unwrap();
    run(&app, &profile, "SELECT 'must not be kept'").await;

    let page = super::query_history_page(
        app.clone(),
        app.state(),
        Some(profile.clone()),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let previews: Vec<&str> = page
        .entries
        .iter()
        .map(|entry| entry.sql_preview.as_str())
        .collect();
    assert_eq!(previews, ["SELECT 'kept'"]);

    crate::connections::delete_connection(app.clone(), app.state(), profile.clone())
        .await
        .unwrap();
    let after = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    assert!(
        after.entries.is_empty(),
        "a deleted profile leaves no SQL behind"
    );
}

#[tokio::test]
async fn a_history_store_that_cannot_be_written_loses_the_entry_and_not_the_result() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        unreachable_draft(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.clone().unwrap();

    // A directory where the database file belongs: the store cannot open, the
    // query must not notice.
    let file = mock.directory.join("history").join("history.sqlite3");
    std::fs::create_dir_all(&file).unwrap();

    let outcome = run(&app, &profile, "SELECT 'survives'").await;
    assert_eq!(outcome.status, QueryStatus::Failed);
    assert!(
        super::query_history_page(app.clone(), app.state(), None, None, None, None)
            .await
            .is_err(),
        "an unusable store is reported when history is opened, not when a query runs"
    );

    std::fs::remove_dir_all(&file).unwrap();
    crate::queries::close_session(app.clone(), app.state(), "history-tab".into())
        .await
        .unwrap();
    run(&app, &profile, "SELECT 'recorded now'").await;
    let page = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    let previews: Vec<&str> = page
        .entries
        .iter()
        .map(|entry| entry.sql_preview.as_str())
        .collect();
    assert_eq!(previews, ["SELECT 'recorded now'"]);
}
