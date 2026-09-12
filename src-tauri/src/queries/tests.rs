use super::*;

#[test]
fn snapshot_is_lazy_and_invalid_requests_never_create_sessions() {
    let manager = SessionManager::default();
    assert!(manager.snapshot("sql-1").is_none());
    assert!(manager
        .reserve("sql-1", "bad-id", "bad-id", "SELECT 1")
        .is_err());
    assert!(manager.snapshot("sql-1").is_none());
}

#[test]
fn one_operation_per_tab_and_stale_cancel_cannot_cancel_the_next_query() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("sql-1", &profile, &query, "SELECT 1")
        .unwrap();
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 2"
        )
        .is_err());
    assert!(manager
        .reserve(
            "sql-2",
            &profile,
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 2"
        )
        .is_ok());
    manager
        .cancel("sql-1", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    assert!(!control.is_cancelled());
    manager.cancel("sql-1", &query).unwrap();
    assert!(control.is_cancelled());
    slot.state.lock().unwrap().activity = Activity::Idle;
    slot.state.lock().unwrap().connected = true;
    let other_profile = uuid::Uuid::new_v4().to_string();
    assert!(manager
        .reserve(
            "sql-1",
            &other_profile,
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1"
        )
        .is_err());
}

#[test]
fn lost_sessions_require_explicit_disconnect_and_sql_is_bounded() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    for sql in [
        "".to_string(),
        " \n".to_string(),
        "x".repeat(1024 * 1024 + 1),
        "SELECT\0 1".to_string(),
    ] {
        assert!(manager.reserve("sql-1", &profile, &query, &sql).is_err());
    }
    let (slot, _, _) = manager.reserve("sql-1", &profile, &query, "BEGIN").unwrap();
    slot.state.lock().unwrap().activity = Activity::Idle;
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            &uuid::Uuid::new_v4().to_string(),
            "COMMIT"
        )
        .is_err());
}

#[tokio::test]
async fn close_during_credential_load_cancels_without_opening_a_connection() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("sql-1", &profile, &query, "SELECT 1")
        .unwrap();
    let worker_manager = manager.clone();
    let worker = tokio::spawn(async move {
        worker_manager
            .run(
                slot,
                control,
                query,
                "SELECT 1".into(),
                std::future::pending(),
            )
            .await
    });
    manager.close("sql-1").await.unwrap();
    assert_eq!(worker.await.unwrap().status, QueryStatus::Cancelled);
    assert!(manager.snapshot("sql-1").is_none());
}

#[tokio::test]
async fn failed_load_is_terminal_and_cannot_be_retried_implicitly() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("sql-1", &profile, &query, "SELECT 1")
        .unwrap();
    let result = manager
        .run(slot, control, query, "SELECT 1".into(), async {
            Err("Keychain unavailable".into())
        })
        .await;
    assert_eq!(result.status, QueryStatus::Failed);
    assert!(!result.session.connected);
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1"
        )
        .is_err());
    manager.close("sql-1").await.unwrap();
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1"
        )
        .is_ok());
}
