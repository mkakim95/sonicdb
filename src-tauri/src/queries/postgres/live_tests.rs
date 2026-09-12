use super::*;
use crate::connections::model::Engine;
use crate::queries::model::SessionSnapshot;
fn control() -> Arc<QueryControl> {
    Arc::new(QueryControl::new(Arc::new(Mutex::new(SessionSnapshot {
        profile_id: uuid::Uuid::new_v4().to_string(),
        engine: Engine::PostgreSql,
        activity: Activity::Idle,
        transaction: Transaction::None,
        affinity: Affinity::Clean,
        connected: true,
        query_id: None,
        transaction_started_at: None,
        capabilities: vec![],
    }))))
}
fn draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("NIMBLEDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "nimbledb".into();
    draft.database = "nimbledb".into();
    draft.tls_mode = TlsMode::Disable;
    draft
}
async fn session() -> PostgresSession {
    PostgresSession::connect(&draft(), "nimbledb-test-only")
        .await
        .unwrap()
}
async fn succeeds(session: &mut PostgresSession, sql: &str) {
    let result = session.execute(sql, control()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert!(result.reusable, "{result:?}");
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL NIMBLEDB_TEST_PG_PORT"]
async fn live_postgres_session_state_and_independence() {
    let mut first = session().await;
    let mut second = session().await;
    succeeds(&mut first, "SET application_name = 'session-one'; CREATE TEMP TABLE session_test (value integer); INSERT INTO session_test VALUES (42)").await;
    succeeds(&mut first, "DO $$ BEGIN IF current_setting('application_name') <> 'session-one' THEN RAISE EXCEPTION 'missing set'; END IF; IF (SELECT value FROM session_test) <> 42 THEN RAISE EXCEPTION 'missing temp'; END IF; END $$").await;
    succeeds(&mut second, "DO $$ BEGIN IF current_setting('application_name') = 'session-one' OR to_regclass('pg_temp.session_test') IS NOT NULL THEN RAISE EXCEPTION 'session leaked'; END IF; END $$").await;
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL NIMBLEDB_TEST_PG_PORT"]
async fn live_postgres_ready_for_query_transaction_status() {
    let mut session = session().await;
    let control = control();
    for (sql, status, transaction) in [
        (
            "/* no text inference */ BEGIN",
            QueryStatus::Completed,
            Transaction::Active,
        ),
        ("SELECT 1/0", QueryStatus::Failed, Transaction::Failed),
        ("ROLLBACK", QueryStatus::Completed, Transaction::None),
        ("SELECT 'BEGIN'", QueryStatus::Completed, Transaction::None),
    ] {
        let result = session.execute(sql, control.clone()).await;
        assert_eq!(result.status, status, "{result:?}");
        assert!(result.reusable);
        assert_eq!(control.state.lock().unwrap().transaction, transaction);
    }
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL NIMBLEDB_TEST_PG_PORT"]
async fn live_postgres_cancel_drain_and_timeout() {
    let mut session = session().await;
    let signal = control();
    let cancel = signal.clone();
    let stopper = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        cancel.cancel();
    });
    let started = std::time::Instant::now();
    let result = session.execute("SELECT pg_sleep(30)", signal).await;
    stopper.await.unwrap();
    assert_eq!(result.status, QueryStatus::Cancelled);
    assert!(result.reusable, "{result:?}");
    assert!(started.elapsed() < Duration::from_secs(6));
    succeeds(&mut session, "SELECT 1").await;
    session.timeout = Duration::from_millis(150);
    let result = session.execute("SELECT pg_sleep(30)", control()).await;
    assert_eq!(result.status, QueryStatus::TimedOut);
    assert!(result.reusable, "{result:?}");
    succeeds(&mut session, "SELECT 1").await;
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL NIMBLEDB_TEST_PG_PORT"]
async fn live_postgres_truncation_and_connection_loss() {
    let mut session = session().await;
    let result = session
        .execute("SELECT generate_series(1, 100001)", control())
        .await;
    assert_eq!(result.status, QueryStatus::Truncated);
    assert_eq!(result.rows_seen, MAX_ROWS);
    assert!(result.reusable, "{result:?}");
    succeeds(&mut session, "SELECT 1").await;
    let result = session
        .execute(
            "SELECT repeat('x', 1024 * 1024) FROM generate_series(1, 65)",
            control(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Truncated);
    assert!(result.reusable, "{result:?}");
    let result = session
        .execute("SELECT pg_terminate_backend(pg_backend_pid())", control())
        .await;
    assert!(!result.reusable);
    assert_eq!(result.status, QueryStatus::Failed);
}
#[tokio::test]
#[ignore = "requires TLS-enabled disposable PostgreSQL and NIMBLEDB_TEST_CA"]
async fn live_postgres_session_verified_tls_and_cancel() {
    let mut draft = draft();
    draft.host = "localhost".into();
    draft.tls_mode = TlsMode::VerifyFull;
    assert!(PostgresSession::connect(&draft, "nimbledb-test-only")
        .await
        .is_err());
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("NIMBLEDB_TEST_CA").unwrap()).unwrap());
    let mut session = PostgresSession::connect(&draft, "nimbledb-test-only")
        .await
        .unwrap();
    succeeds(&mut session, "BEGIN").await;
    session.timeout = Duration::from_millis(150);
    let result = session.execute("SELECT pg_sleep(30)", control()).await;
    assert_eq!(result.status, QueryStatus::TimedOut);
    assert!(result.reusable, "{result:?}");
    succeeds(&mut session, "ROLLBACK; SELECT 1").await;
    draft.host = "127.0.0.1".into();
    assert!(PostgresSession::connect(&draft, "nimbledb-test-only")
        .await
        .is_err());
}
