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
        search_path: None,
    }))))
}
fn draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "sonicdb".into();
    draft.database = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    draft
}
async fn session() -> PostgresSession {
    PostgresSession::connect(&draft(), "sonicdb-test-only", None)
        .await
        .unwrap()
}
async fn succeeds(session: &mut PostgresSession, sql: &str) {
    let result = session.execute(sql, control()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert!(result.reusable, "{result:?}");
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_session_state_and_independence() {
    let mut first = session().await;
    let mut second = session().await;
    succeeds(&mut first, "SET application_name = 'session-one'; CREATE TEMP TABLE session_test (value integer); INSERT INTO session_test VALUES (42)").await;
    succeeds(&mut first, "DO $$ BEGIN IF current_setting('application_name') <> 'session-one' THEN RAISE EXCEPTION 'missing set'; END IF; IF (SELECT value FROM session_test) <> 42 THEN RAISE EXCEPTION 'missing temp'; END IF; END $$").await;
    succeeds(&mut second, "DO $$ BEGIN IF current_setting('application_name') = 'session-one' OR to_regclass('pg_temp.session_test') IS NOT NULL THEN RAISE EXCEPTION 'session leaked'; END IF; END $$").await;
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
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
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_uncommitted_ddl_reaches_the_cache_only_at_commit() {
    use crate::queries::cache_verdict;
    let mut editor = session().await;
    // Objects are browsed over a connection of their own, so this second
    // session is what the metadata connection would see.
    let mut browser = session().await;
    let editing = control();
    let absent = "DO $$ BEGIN IF to_regclass('public.live_commit_test') IS NOT NULL THEN RAISE EXCEPTION 'visible before commit'; END IF; END $$";
    let present = "DO $$ BEGIN IF to_regclass('public.live_commit_test') IS NULL THEN RAISE EXCEPTION 'missing after commit'; END IF; END $$";

    // A run that failed part-way leaves the table behind, and every step here
    // is written against a database that does not have it yet.
    succeeds(&mut editor, "DROP TABLE IF EXISTS live_commit_test").await;

    let mut pending = false;
    for (sql, transaction, visible, invalidate, owed) in [
        (
            "BEGIN; CREATE TABLE live_commit_test (x int)",
            Transaction::Active,
            false,
            true,
            true,
        ),
        ("SELECT 1", Transaction::Active, false, false, true),
        // The commit is real and the table is visible, but the submission ends
        // inside a transaction again: its end state alone says nothing changed.
        ("COMMIT; BEGIN", Transaction::Active, true, true, false),
        ("ROLLBACK", Transaction::None, true, false, false),
    ] {
        let result = editor.execute(sql, editing.clone()).await;
        assert_eq!(result.status, QueryStatus::Completed, "{sql:?} {result:?}");
        let state = editing.state.lock().unwrap().clone();
        assert_eq!(state.transaction, transaction, "{sql:?}");
        // What the other session can see is what the cache may hold.
        succeeds(&mut browser, if visible { present } else { absent }).await;
        let verdict = cache_verdict(
            crate::metadata::touches_schema(sql),
            result.status,
            &state,
            result.committed,
            pending,
        );
        assert_eq!(verdict.invalidate, invalidate, "{sql:?}");
        assert_eq!(verdict.pending, owed, "{sql:?}");
        pending = verdict.pending;
    }
    succeeds(&mut editor, "DROP TABLE live_commit_test").await;
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_ddl_a_savepoint_rescues_from_an_error_reaches_the_cache() {
    use crate::queries::cache_verdict;
    let mut editor = session().await;
    // Objects are browsed over a connection of their own, so this second
    // session is what the metadata connection would see.
    let mut browser = session().await;
    let editing = control();
    let absent = "DO $$ BEGIN IF to_regclass('public.live_savepoint_test') IS NOT NULL THEN RAISE EXCEPTION 'visible before commit'; END IF; END $$";
    let present = "DO $$ BEGIN IF to_regclass('public.live_savepoint_test') IS NULL THEN RAISE EXCEPTION 'missing after commit'; END IF; END $$";

    // A run that failed part-way leaves the table behind, and every step here
    // is written against a database that does not have it yet.
    succeeds(&mut editor, "DROP TABLE IF EXISTS live_savepoint_test").await;

    let mut pending = false;
    for (sql, status, transaction, visible, invalidate, owed) in [
        // The submission is refused, but the error only poisons the
        // transaction: the table it created before the savepoint is still in
        // there, so the change is owed rather than forgotten.
        (
            "BEGIN; CREATE TABLE live_savepoint_test (x int); SAVEPOINT recover; SELECT 1/0",
            QueryStatus::Failed,
            Transaction::Failed,
            false,
            false,
            true,
        ),
        // The rollback undoes the failed statement and nothing else, and its
        // ROLLBACK command tag is not a commit.
        (
            "ROLLBACK TO SAVEPOINT recover",
            QueryStatus::Completed,
            Transaction::Active,
            false,
            false,
            true,
        ),
        (
            "COMMIT",
            QueryStatus::Completed,
            Transaction::None,
            true,
            true,
            false,
        ),
    ] {
        let result = editor.execute(sql, editing.clone()).await;
        assert_eq!(result.status, status, "{sql:?} {result:?}");
        assert!(result.reusable, "{sql:?} {result:?}");
        let state = editing.state.lock().unwrap().clone();
        assert_eq!(state.transaction, transaction, "{sql:?}");
        // What the other session can see is what the cache may hold.
        succeeds(&mut browser, if visible { present } else { absent }).await;
        let verdict = cache_verdict(
            crate::metadata::touches_schema(sql),
            result.status,
            &state,
            result.committed,
            pending,
        );
        assert_eq!(verdict.invalidate, invalidate, "{sql:?}");
        assert_eq!(verdict.pending, owed, "{sql:?}");
        pending = verdict.pending;
    }
    succeeds(&mut editor, "DROP TABLE live_savepoint_test").await;
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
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
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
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
#[ignore = "requires TLS-enabled disposable PostgreSQL and SONICDB_TEST_CA"]
async fn live_postgres_session_verified_tls_and_cancel() {
    let mut draft = draft();
    draft.host = "localhost".into();
    draft.tls_mode = TlsMode::VerifyFull;
    assert!(PostgresSession::connect(&draft, "sonicdb-test-only", None)
        .await
        .is_err());
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
    let mut session = PostgresSession::connect(&draft, "sonicdb-test-only", None)
        .await
        .unwrap();
    succeeds(&mut session, "BEGIN").await;
    session.timeout = Duration::from_millis(150);
    let result = session.execute("SELECT pg_sleep(30)", control()).await;
    assert_eq!(result.status, QueryStatus::TimedOut);
    assert!(result.reusable, "{result:?}");
    succeeds(&mut session, "ROLLBACK; SELECT 1").await;
    draft.host = "127.0.0.1".into();
    assert!(PostgresSession::connect(&draft, "sonicdb-test-only", None)
        .await
        .is_err());
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_typed_values_multiple_sets_and_no_replay() {
    let mut session = session().await;
    succeeds(&mut session, "CREATE TEMP SEQUENCE typed_seq").await;
    let c = control();
    let result=session.execute("SELECT 9223372036854775807::bigint AS wide, 12345678901234567890.123456789::numeric AS exact, NULL::text AS nil, ''::text AS empty, decode('00ff','hex') AS bytes, 'infinity'::timestamptz AS ts, nextval('typed_seq'); SELECT 1::int WHERE false; SELECT nextval('typed_seq')",c.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    let mut store = c.results.lock().unwrap();
    let descriptor = store.descriptor(&c.result_id).unwrap();
    assert_eq!(descriptor.sets.len(), 3);
    assert_eq!(descriptor.sets[1].row_count, 0);
    assert_eq!(descriptor.sets[0].columns[0].native_type_id, Some(20));
    let view = store.viewport(&c.result_id, 0, 0, 1, 0, 7).unwrap();
    assert_eq!(view.rows[0][0].text, "9223372036854775807");
    assert_eq!(view.rows[0][1].text, "12345678901234567890.123456789");
    assert!(view.rows[0][2].is_null);
    assert!(!view.rows[0][3].is_null);
    assert_eq!(view.rows[0][4].text, "\\x00ff");
    assert_eq!(view.rows[0][5].text, "infinity");
    assert_eq!(view.rows[0][6].text, "1");
    assert_eq!(
        store.viewport(&c.result_id, 2, 0, 1, 0, 1).unwrap().rows[0][0].text,
        "2"
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_messages_positions_and_retained_csv() {
    let mut session = session().await;
    let c = control();
    let summary = session
        .execute(
            "DO $$ BEGIN RAISE NOTICE 'hello 🙂'; END $$; SELECT 42",
            c.clone(),
        )
        .await;
    assert_eq!(summary.status, QueryStatus::Completed);
    {
        let messages = c.messages.lock().unwrap();
        assert!(messages
            .items
            .iter()
            .any(|m| m.kind == "notice" && m.text.contains("hello 🙂")));
        assert!(messages
            .items
            .iter()
            .any(|m| m.kind == "command" && m.text == "SELECT 1"));
    }
    c.results.lock().unwrap().finish(&c.result_id, "completed");
    let plan = crate::queries::export::ExportPlan::new(&c.results, &c.result_id, 0).unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("live.csv");
    crate::queries::export::save_csv(&c.results, &plan, &path).unwrap();
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        "\"?column?\"\r\n\"42\"\r\n"
    );
    let c = control();
    let sql = "SELECT '🙂', missing_column";
    let expected = sql.chars().take_while(|c| *c != 'm').count() as u32 + 1;
    let summary = session.execute(sql, c.clone()).await;
    assert_eq!(summary.status, QueryStatus::Failed);
    assert!(summary.reusable);
    let messages = c.messages.lock().unwrap();
    let error = messages.items.iter().find(|m| m.kind == "error").unwrap();
    assert_eq!(error.sql_state.as_deref(), Some("42703"));
    assert_eq!(error.position, Some(expected));
}

// The bastion tests reach PostgreSQL under a name only the bastion's private
// network resolves, so a connection that works has proved its route.
fn tunnelled_draft() -> ConnectionDraft {
    let mut draft = draft();
    draft.host = "pg".into();
    draft.port = 5432;
    draft.ssh = Some(crate::ssh::live_tests::settings());
    draft
}
async fn tunnel() -> crate::ssh::SshLease {
    crate::ssh::live_tests::lease().await
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_postgres_through_a_bastion_still_verifies_tls_against_the_database_name() {
    let mut draft = tunnelled_draft();
    draft.tls_mode = TlsMode::VerifyFull;
    // Without the CA the tunnel changes nothing: the certificate is still the
    // database's own, and still unverifiable.
    assert!(
        PostgresSession::connect(&draft, "sonicdb-test-only", Some(tunnel().await))
            .await
            .is_err()
    );
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
    let mut session = PostgresSession::connect(&draft, "sonicdb-test-only", Some(tunnel().await))
        .await
        .unwrap();
    succeeds(&mut session, "SELECT 1").await;
    // A profile that asks for a tunnel must never fall back to a direct route.
    assert!(PostgresSession::connect(&draft, "sonicdb-test-only", None)
        .await
        .is_err());
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_postgres_cancellation_travels_its_own_channel_through_the_bastion() {
    let mut session = PostgresSession::connect(
        &tunnelled_draft(),
        "sonicdb-test-only",
        Some(tunnel().await),
    )
    .await
    .unwrap();
    succeeds(&mut session, "SELECT 1").await;
    let control = control();
    let stop = control.clone();
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        stop.cancel();
    });
    let started = std::time::Instant::now();
    let result = session
        .execute("SELECT pg_sleep(30)", control.clone())
        .await;
    canceller.await.unwrap();
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(started.elapsed() < Duration::from_secs(20), "{result:?}");
    // Only a CancelRequest the server actually received produces this, and it
    // can only have arrived on a second channel: the first was carrying the
    // query it cancelled.
    assert!(
        control
            .messages
            .lock()
            .unwrap()
            .items
            .iter()
            .any(|message| message
                .text
                .contains("canceling statement due to user request")),
        "{:?}",
        control.messages.lock().unwrap().items
    );
    // The session survived the cancellation, which means the drain fence that
    // follows it completed over the tunnel as well.
    assert!(result.reusable, "{result:?}");
    succeeds(&mut session, "SELECT 1").await;
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_postgres_timeout_through_a_bastion_leaves_a_reusable_session() {
    let mut session = PostgresSession::connect(
        &tunnelled_draft(),
        "sonicdb-test-only",
        Some(tunnel().await),
    )
    .await
    .unwrap();
    succeeds(&mut session, "BEGIN").await;
    session.timeout = Duration::from_millis(150);
    let result = session.execute("SELECT pg_sleep(30)", control()).await;
    assert_eq!(result.status, QueryStatus::TimedOut, "{result:?}");
    assert!(result.reusable, "{result:?}");
    session.timeout = Duration::from_secs(30);
    succeeds(&mut session, "ROLLBACK; SELECT 1").await;
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_postgres_sessions_sharing_one_bastion_login_stay_independent() {
    let shared = tunnel().await;
    let mut first = PostgresSession::connect(
        &tunnelled_draft(),
        "sonicdb-test-only",
        Some(shared.clone()),
    )
    .await
    .unwrap();
    let mut second = PostgresSession::connect(
        &tunnelled_draft(),
        "sonicdb-test-only",
        Some(shared.clone()),
    )
    .await
    .unwrap();
    succeeds(
        &mut first,
        "SET application_name = 'tunnel-one'; CREATE TEMP TABLE tunnel_test (value integer)",
    )
    .await;
    succeeds(&mut second, "DO $$ BEGIN IF current_setting('application_name') = 'tunnel-one' OR to_regclass('pg_temp.tunnel_test') IS NOT NULL THEN RAISE EXCEPTION 'session leaked'; END IF; END $$").await;
    // Dropping one connection closes its channel, never the shared login.
    drop(first);
    succeeds(&mut second, "SELECT 1").await;
    assert!(!shared.is_closed());
}

// Both routes reach the same PostgreSQL with TLS verified against the
// database's own name, so the difference between them is the tunnel and
// nothing else. A cold tunnelled connect pays the bastion login; a warm one
// opens a channel on the session the profile already holds, which is what
// every tab after the first does.
#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_tunnel_latency_against_direct() {
    use crate::ssh::live_tests as bastion;
    let Some(rounds) = bastion::latency_rounds() else {
        return;
    };
    let ca = std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap();
    let mut direct = draft();
    direct.host = "localhost".into();
    direct.tls_mode = TlsMode::VerifyFull;
    direct.ca_certificate_pem = Some(ca.clone());
    let mut tunnelled = tunnelled_draft();
    tunnelled.tls_mode = TlsMode::VerifyFull;
    tunnelled.ca_certificate_pem = Some(ca);

    let mut connect_direct = Vec::new();
    let mut connect_cold = Vec::new();
    let mut connect_warm = Vec::new();
    let warm = bastion::manager();
    let profile = uuid::Uuid::new_v4().to_string();
    // The first lease opens the shared session, so it is not a warm sample.
    drop(bastion::lease_on(&warm, &profile).await);
    for _ in 0..rounds {
        let (session, elapsed) =
            bastion::timed(PostgresSession::connect(&direct, "sonicdb-test-only", None)).await;
        drop(session.unwrap());
        connect_direct.push(elapsed);

        let cold = bastion::manager();
        let cold_profile = uuid::Uuid::new_v4().to_string();
        let (session, elapsed) = bastion::timed(async {
            let lease = bastion::lease_on(&cold, &cold_profile).await;
            PostgresSession::connect(&tunnelled, "sonicdb-test-only", Some(lease)).await
        })
        .await;
        drop(session.unwrap());
        connect_cold.push(elapsed);

        let (session, elapsed) = bastion::timed(async {
            let lease = bastion::lease_on(&warm, &profile).await;
            PostgresSession::connect(&tunnelled, "sonicdb-test-only", Some(lease)).await
        })
        .await;
        drop(session.unwrap());
        connect_warm.push(elapsed);
    }

    let mut query_direct = Vec::new();
    let mut query_tunnel = Vec::new();
    let mut session = PostgresSession::connect(&direct, "sonicdb-test-only", None)
        .await
        .unwrap();
    for _ in 0..rounds {
        let (result, elapsed) = bastion::timed(session.execute("SELECT 1", control())).await;
        assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
        query_direct.push(elapsed);
    }
    let lease = bastion::lease_on(&warm, &profile).await;
    let mut session = PostgresSession::connect(&tunnelled, "sonicdb-test-only", Some(lease))
        .await
        .unwrap();
    for _ in 0..rounds {
        let (result, elapsed) = bastion::timed(session.execute("SELECT 1", control())).await;
        assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
        query_tunnel.push(elapsed);
    }

    bastion::report(
        "postgresql",
        serde_json::json!({
            "engine": "postgresql",
            "rounds": rounds,
            "route": {
                "direct": "localhost:published, TLS verify-full",
                "tunnel": "pg:5432 through the bastion, TLS verify-full",
            },
            "connect_ms": {
                "direct": bastion::timings(&mut connect_direct),
                "tunnel_cold": bastion::timings(&mut connect_cold),
                "tunnel_warm": bastion::timings(&mut connect_warm),
            },
            "query_ms": {
                "direct": bastion::timings(&mut query_direct),
                "tunnel": bastion::timings(&mut query_tunnel),
            },
        }),
    );
}
// M2.4 states a boundary rather than engineering around it: the status
// indicators report the last state SonicDB observed, and a backend the server
// itself ends while the session sits idle is not observed until the next
// statement. This measures both halves against a real server — that what the
// snapshot says agrees with `pg_stat_activity` while the session is alive, and
// exactly what survives in the snapshot once the server has killed it.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_idle_in_transaction_agrees_with_the_server_until_it_ends_the_backend() {
    let mut editor = session().await;
    // A second connection, because a session cannot observe its own death.
    let mut observer = session().await;
    let control = control();
    let tag = format!("sonicdb-idle-{}", uuid::Uuid::new_v4());
    let backend_state = |expected: &str| {
        format!(
            "DO $$ BEGIN \
               IF (SELECT state FROM pg_stat_activity WHERE application_name = '{tag}') \
                  IS DISTINCT FROM '{expected}' \
               THEN RAISE EXCEPTION 'state was %', \
                 (SELECT coalesce(state, '<gone>') FROM pg_stat_activity \
                  WHERE application_name = '{tag}'); \
               END IF; END $$"
        )
    };

    // Set outside the block, so it is a session setting and not something the
    // transaction could roll back.
    succeeds(
        &mut editor,
        &format!(
            "SET application_name = '{tag}'; \
             SET idle_in_transaction_session_timeout = '1s'"
        ),
    )
    .await;

    let result = editor.execute("BEGIN", control.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    let opened = {
        let state = control.state.lock().unwrap();
        assert_eq!(state.transaction, Transaction::Active);
        state.transaction_started_at.expect("a stamped start")
    };

    // The server and SonicDB agree while the session is alive: this backend
    // is inside a transaction and is executing nothing.
    succeeds(&mut observer, &backend_state("idle in transaction")).await;

    // Long enough for the server's own timeout to act on it.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    succeeds(
        &mut observer,
        &format!(
            "DO $$ BEGIN \
               IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '{tag}') \
               THEN RAISE EXCEPTION 'the backend outlived its timeout'; END IF; END $$"
        ),
    )
    .await;

    // The boundary, measured: the backend is gone and the snapshot has not
    // changed, so the indicators still draw an open transaction on a live
    // connection. Nothing observes this until the session is used again.
    {
        let state = control.state.lock().unwrap();
        assert_eq!(state.transaction, Transaction::Active);
        assert_eq!(state.transaction_started_at, Some(opened));
        assert!(state.connected);
    }

    // The next statement is what observes it. `reusable` false is what the
    // session manager turns into `connected: false`, which is the frontend's
    // `Lost` — and `Lost` is never warned about, however old its transaction.
    let result = editor.execute("SELECT 1", control.clone()).await;
    assert_eq!(result.status, QueryStatus::Failed, "{result:?}");
    assert!(!result.reusable, "{result:?}");
    assert_eq!(
        control.state.lock().unwrap().transaction,
        Transaction::Active,
        "a dead connection reports no ReadyForQuery, so the block's state is \
         the last one observed; `connected` is what changes"
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_server_timeout_is_classified() {
    let mut session = session().await;
    succeeds(&mut session, "SET statement_timeout = '50ms'").await;
    let result = session.execute("SELECT pg_sleep(1)", control()).await;
    eprintln!("AUDIT server timeout: {result:?}");
    assert_eq!(result.status, QueryStatus::TimedOut);
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_transaction_age_resets_for_new_transaction() {
    let mut session = session().await;
    let ctl = control();
    let result = session.execute("BEGIN", ctl.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed);
    let first = ctl.state.lock().unwrap().transaction_started_at.unwrap();
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let result = session.execute("COMMIT; BEGIN", ctl.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed);
    let second = ctl.state.lock().unwrap().transaction_started_at.unwrap();
    eprintln!(
        "AUDIT transaction timestamp: first={first}, next={second}, committed={}",
        result.committed
    );
    succeeds(&mut session, "ROLLBACK").await;
    assert!(
        second > first,
        "a new transaction must not inherit the old transaction age"
    );
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_transaction_age_includes_its_running_statement() {
    let mut session = session().await;
    let ctl = control();
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let result = session
        .execute("BEGIN; SELECT pg_sleep(1.1)", ctl.clone())
        .await;
    assert_eq!(result.status, QueryStatus::Completed);
    let marked = ctl.state.lock().unwrap().transaction_started_at.unwrap();
    eprintln!("AUDIT transaction start lag={}ms", marked - before);
    succeeds(&mut session, "ROLLBACK").await;
    assert!(
        marked - before < 500,
        "timestamp was recorded at completion instead of BEGIN"
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_transaction_boundaries_preserve_savepoints_and_reset_chains() {
    let mut session = session().await;
    let ctl = control();
    assert_eq!(
        session.execute("BEGIN", ctl.clone()).await.status,
        QueryStatus::Completed
    );
    // A hidden metadata SELECT would prevent this change of isolation level.
    assert_eq!(
        session
            .execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", ctl.clone())
            .await
            .status,
        QueryStatus::Completed
    );
    let original = ctl.state.lock().unwrap().transaction_started_at;
    for sql in [
        "BEGIN",
        "SAVEPOINT kept",
        "SELECT 1/0",
        "ROLLBACK WORK TO SAVEPOINT kept",
    ] {
        session.execute(sql, ctl.clone()).await;
        assert_eq!(
            ctl.state.lock().unwrap().transaction_started_at,
            original,
            "{sql}"
        );
    }
    for sql in [
        "COMMIT; BEGIN",
        "ROLLBACK; BEGIN",
        "COMMIT AND CHAIN",
        "ROLLBACK AND CHAIN",
    ] {
        let previous = ctl.state.lock().unwrap().transaction_started_at.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let outcome = session.execute(sql, ctl.clone()).await;
        assert_eq!(outcome.status, QueryStatus::Completed, "{sql}");
        assert!(
            ctl.state.lock().unwrap().transaction_started_at.unwrap() > previous,
            "{sql}"
        );
    }
    assert_eq!(
        session.execute("ROLLBACK", ctl.clone()).await.status,
        QueryStatus::Completed
    );
    assert!(ctl.state.lock().unwrap().transaction_started_at.is_none());
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_external_cancellation_is_not_a_statement_timeout() {
    let mut running = session().await;
    let pid: i32 = running
        .client
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    let killer = session().await;
    let cancel = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        killer
            .client
            .query_one("SELECT pg_cancel_backend($1)", &[&pid])
            .await
            .unwrap();
    });
    let outcome = running.execute("SELECT pg_sleep(10)", control()).await;
    cancel.await.unwrap();
    assert_eq!(outcome.status, QueryStatus::Cancelled);
    assert!(outcome.reusable);
    succeeds(&mut running, "SELECT 1").await;
}

const UPDATE: &str = include_str!("../../../../tests/fixtures/edits/update.sql");
const UPDATE_SAVEPOINT: &str =
    include_str!("../../../../tests/fixtures/edits/update-savepoint.sql");
const RECOVER: &str = include_str!("../../../../tests/fixtures/edits/recover-savepoint.sql");
const ROWS: &str = include_str!("../../../../tests/fixtures/edits/rows.sql");
const EDIT_TABLE: &str = "DROP SCHEMA IF EXISTS edit_live CASCADE; CREATE SCHEMA edit_live; \
CREATE TABLE edit_live.accounts (id bigint PRIMARY KEY, name varchar(40) NOT NULL, note text); \
INSERT INTO edit_live.accounts VALUES (9007199254740993, 'x', 'y'), (2, 'b', NULL), (1, 'a', NULL)";
const CHECK_EDITED: &str = "DO $$ BEGIN \
IF (SELECT name FROM edit_live.accounts WHERE id = 9007199254740993) \
  <> E'O''Brien \\\\ \u{1F600}\\nline two' THEN RAISE EXCEPTION 'name'; END IF; \
IF (SELECT note FROM edit_live.accounts WHERE id = 9007199254740993) IS NOT NULL THEN RAISE EXCEPTION 'note'; END IF; \
IF (SELECT name FROM edit_live.accounts WHERE id = 2) <> '' THEN RAISE EXCEPTION 'empty'; END IF; END $$";

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_scripts_save_exactly_or_nothing() {
    let mut session = session().await;
    // Outside a transaction: the block saves every row exactly.
    succeeds(&mut session, EDIT_TABLE).await;
    succeeds(&mut session, UPDATE).await;
    succeeds(&mut session, CHECK_EDITED).await;

    // A row deleted underneath: nothing is saved, and the message names it.
    succeeds(&mut session, EDIT_TABLE).await;
    succeeds(&mut session, "DELETE FROM edit_live.accounts WHERE id = 2").await;
    let failed_control = control();
    let failed = session.execute(UPDATE, failed_control.clone()).await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    assert!(
        failed_control
            .messages
            .lock()
            .unwrap()
            .items
            .iter()
            .any(|message| {
                message.kind == "error"
                    && message
                        .text
                        .contains("The row with id = 2 matched 0 rows, so nothing was saved.")
            }),
        "{failed:?}"
    );
    succeeds(&mut session, "DO $$ BEGIN IF (SELECT name FROM edit_live.accounts WHERE id = 9007199254740993) <> 'x' THEN RAISE EXCEPTION 'partly saved'; END IF; END $$").await;

    // Inside the user's transaction: saved by a savepoint, transaction still open.
    let control = control();
    succeeds(&mut session, EDIT_TABLE).await;
    assert_eq!(
        session.execute("BEGIN", control.clone()).await.status,
        QueryStatus::Completed
    );
    assert_eq!(
        session
            .execute(UPDATE_SAVEPOINT, control.clone())
            .await
            .status,
        QueryStatus::Completed
    );
    assert_eq!(
        control.state.lock().unwrap().transaction,
        Transaction::Active
    );
    succeeds(&mut session, CHECK_EDITED).await;
    // A failure inside it leaves the transaction failed until the recovery runs, then usable.
    assert_eq!(
        session
            .execute(
                "DELETE FROM edit_live.accounts WHERE id = 2",
                control.clone()
            )
            .await
            .status,
        QueryStatus::Completed
    );
    assert_eq!(
        session
            .execute(UPDATE_SAVEPOINT, control.clone())
            .await
            .status,
        QueryStatus::Failed
    );
    assert_eq!(
        control.state.lock().unwrap().transaction,
        Transaction::Failed
    );
    assert_eq!(
        session.execute(RECOVER, control.clone()).await.status,
        QueryStatus::Completed
    );
    assert_eq!(
        control.state.lock().unwrap().transaction,
        Transaction::Active
    );
    assert_eq!(
        session.execute("ROLLBACK", control.clone()).await.status,
        QueryStatus::Completed
    );

    succeeds(&mut session, EDIT_TABLE).await;
    succeeds(&mut session, ROWS).await;
    succeeds(&mut session, "DO $$ BEGIN IF (SELECT name FROM edit_live.accounts WHERE id = 1) <> 'A' OR EXISTS (SELECT 1 FROM edit_live.accounts WHERE id = 2) OR (SELECT name FROM edit_live.accounts WHERE id = 3) <> 'c' THEN RAISE EXCEPTION 'row batch'; END IF; END $$").await;
    let repeated = session.execute(ROWS, control.clone()).await;
    assert_eq!(repeated.status, QueryStatus::Failed, "{repeated:?}");
    assert!(control
        .messages
        .lock()
        .unwrap()
        .items
        .iter()
        .any(|message| {
            message.kind == "error" && message.text.contains("The row with id = 2 matched 0 rows")
        }));
    succeeds(&mut session, "DO $$ BEGIN IF (SELECT count(*) FROM edit_live.accounts WHERE id = 3) <> 1 THEN RAISE EXCEPTION 'duplicate insert'; END IF; END $$").await;

    // A value longer than varchar(40) is an error, not a silent truncation.
    succeeds(&mut session, EDIT_TABLE).await;
    let long = session.execute(&format!(
        "DO $sonicdb$ BEGIN UPDATE edit_live.accounts SET name = E'{}' WHERE id = E'2'; END $sonicdb$;",
        "x".repeat(41)
    ), control.clone()).await;
    assert_eq!(long.status, QueryStatus::Failed, "{long:?}");
}
