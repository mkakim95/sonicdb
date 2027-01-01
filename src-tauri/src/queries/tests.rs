use super::*;

#[tokio::test]
async fn stalled_redshift_query_connection_explains_a_possible_wake_up() {
    use crate::connections::model::{example, TlsMode};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    draft.connect_timeout_seconds = 1;
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("sql-1", &profile, "", &query, "SELECT 1")
        .unwrap();
    let outcome = tokio::time::timeout(
        Duration::from_secs(3),
        manager.run(slot, control, query, "SELECT 1".into(), async {
            Ok((draft, String::new(), None))
        }),
    )
    .await
    .expect("query connection should honor the connect timeout");
    assert_eq!(outcome.status, QueryStatus::Failed);
    assert!(
        outcome
            .message
            .contains("Redshift connection timed out after 1 second"),
        "{}",
        outcome.message
    );
    assert!(
        outcome.message.contains("may be waking up"),
        "{}",
        outcome.message
    );
}

#[test]
fn postgres_analysis_context_is_bound_to_the_selected_result_and_live_profile() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, _, _) = manager
        .reserve("tab", &profile, "", &query, "SELECT 1")
        .unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = Engine::PostgreSql;
    *slot.target.lock().unwrap() = Some(draft.clone());
    {
        let mut state = slot.state.lock().unwrap();
        state.engine = Engine::PostgreSql;
        state.connected = true;
        state.activity = Activity::Idle;
    }
    slot.analysis_targets
        .lock()
        .unwrap()
        .push_back(AnalysisTarget {
            query_id: query.clone(),
            sql: "SELECT 1".into(),
            database: draft.database.clone(),
            started_at_s: 0,
            search_path: Some(vec!["selected_schema".into()]),
        });
    let (actual_profile, actual_draft, actual_sql, actual_path) = manager
        .wire_analysis_target("tab", &query, &Engine::PostgreSql)
        .unwrap();
    assert_eq!(actual_profile, profile);
    assert_eq!(actual_draft.target_key(), draft.target_key());
    assert_eq!(actual_sql, "SELECT 1");
    assert_eq!(actual_path, Some(vec!["selected_schema".into()]));
    assert!(manager
        .wire_analysis_target(
            "tab",
            &uuid::Uuid::new_v4().to_string(),
            &Engine::PostgreSql
        )
        .is_err());
}

#[test]
fn analysis_targets_follow_retained_results_beyond_sixteen_runs() {
    let mut results = results::ResultStore::default();
    let mut targets = std::collections::VecDeque::new();
    let mut ids = Vec::new();
    for _ in 0..20 {
        let id = uuid::Uuid::new_v4().to_string();
        results.begin("tab", &id).unwrap();
        results.finish(&id, "completed");
        targets.push_back(AnalysisTarget {
            query_id: id.clone(),
            sql: "SELECT 1".into(),
            database: "default".into(),
            started_at_s: 1_000,
            search_path: None,
        });
        ids.push(id);
    }
    results.release(&ids[1]).unwrap();
    prune_analysis_targets(&mut targets, &results);
    assert!(targets.iter().any(|target| target.query_id == ids[0]));
    assert!(!targets.iter().any(|target| target.query_id == ids[1]));
    assert!(targets.iter().any(|target| target.query_id == ids[19]));
}

#[test]
fn read_only_sql_accepts_reads_and_refuses_session_changes_and_writes() {
    let allows = super::read_only::allows_sql;
    for sql in [
        "SELECT 1",
        "/* comment */ SELECT ';'; SHOW search_path",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "EXPLAIN SELECT * FROM public.users",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
    ] {
        assert!(allows(sql), "refused read: {sql}");
    }
    for sql in [
        "UPDATE public.users SET name = 'x'",
        "SELECT 1; COMMIT; UPDATE users SET name = 'x'",
        "SET default_transaction_read_only = off",
        "SELECT pg_catalog.set_config('default_transaction_read_only', 'off', false)",
        "SELECT pg_catalog.\"set_config\"('default_transaction_read_only', 'off', false)",
        "BEGIN READ WRITE",
        "SELECT 1; /* gap */ SET ROLE admin",
        "DO $$ BEGIN INSERT INTO users VALUES (1); END $$",
        "EXPLAIN ANALYZE DELETE FROM users",
    ] {
        assert!(!allows(sql), "accepted write or mode change: {sql}");
    }
}

#[test]
fn shared_scanner_preserves_read_only_boundaries_in_both_dialects() {
    let allows = super::read_only::allows_sql_for_engine;
    assert!(allows(
        "SELECT E'escaped\\\'; DELETE FROM users'",
        &Engine::PostgreSql
    ));
    assert!(!allows(
        "SELECT 'backslash\\'; DELETE FROM users",
        &Engine::PostgreSql
    ));
    assert!(allows(
        "SELECT 'escaped\\\'; DROP TABLE users'",
        &Engine::ClickHouse
    ));
    assert!(!allows(
        "SELECT 'escaped\\\''; DROP TABLE users",
        &Engine::ClickHouse
    ));
    for sql in [
        "SELECT 'unclosed",
        "SELECT 1 /* unclosed",
        "SELECT $$unclosed",
        "SELECT 1; \"SELECT\"",
        "EXPLAIN ANALYSE DELETE FROM users",
    ] {
        assert!(!allows(sql, &Engine::PostgreSql), "{sql}");
    }
}

#[tokio::test]
async fn dangerous_sql_is_refused_before_reserving_a_session_and_cannot_override_read_only() {
    use crate::connections::model::PasswordChange;
    use tauri::Manager;
    for read_only in [false, true] {
        let mock = crate::test_app::mock_app();
        let app = mock.handle();
        let mut draft = crate::connections::model::example();
        draft.id = None;
        draft.read_only = read_only;
        let saved = crate::connections::save_connection(
            app.clone(),
            app.state(),
            draft,
            PasswordChange::Forget,
            None,
        )
        .await
        .unwrap();
        let profile = saved.profile.draft.id.unwrap();
        let warnings = query_safety(app.clone(), profile.clone(), "DELETE FROM users".into())
            .await
            .unwrap();
        assert_eq!(warnings.is_empty(), read_only);
        for confirmed in [None, Some(false), Some(true)] {
            // An invalid tab lets the confirmed case prove it reached normal
            // validation without connecting to any database.
            let error = execute_query(
                app.clone(),
                app.state(),
                "invalid tab".into(),
                profile.clone(),
                uuid::Uuid::new_v4().to_string(),
                "DELETE FROM users".into(),
                None,
                None,
                confirmed,
                None,
                None,
            )
            .await
            .unwrap_err();
            let expected = if read_only {
                super::read_only::REFUSAL
            } else if confirmed == Some(true) {
                "Invalid editor tab identifier."
            } else {
                super::safety::REFUSAL
            };
            assert_eq!(error, expected);
            assert!(app
                .state::<SessionManager>()
                .snapshot("invalid tab")
                .is_none());
        }
    }
}

#[tokio::test]
async fn closing_an_unbound_tab_releases_results_kept_during_rebind() {
    let manager = SessionManager::default();
    {
        let mut results = manager.results.lock().unwrap();
        results.begin("sql-1", "old-result").unwrap();
        results.finish("old-result", "completed");
    }
    manager.close("sql-1").await.unwrap();
    assert!(manager
        .results
        .lock()
        .unwrap()
        .descriptor("old-result")
        .is_err());
}

#[test]
fn snapshot_is_lazy_and_invalid_requests_never_create_sessions() {
    let manager = SessionManager::default();
    assert!(manager.snapshot("sql-1").is_none());
    assert!(manager
        .reserve("sql-1", "bad-id", "", "bad-id", "SELECT 1")
        .is_err());
    assert!(manager.snapshot("sql-1").is_none());
}

#[test]
fn one_operation_per_tab_and_stale_cancel_cannot_cancel_the_next_query() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("sql-1", &profile, "", &query, "SELECT 1")
        .unwrap();
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            "",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 2"
        )
        .is_err());
    assert!(manager
        .reserve(
            "sql-2",
            &profile,
            "",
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
            "",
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
        assert!(manager
            .reserve("sql-1", &profile, "", &query, &sql)
            .is_err());
    }
    let (slot, _, _) = manager
        .reserve("sql-1", &profile, "", &query, "BEGIN")
        .unwrap();
    slot.state.lock().unwrap().activity = Activity::Idle;
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            "",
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
        .reserve("sql-1", &profile, "", &query, "SELECT 1")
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
        .reserve("sql-1", &profile, "", &query, "SELECT 1")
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
            "",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1"
        )
        .is_err());
    manager.close("sql-1").await.unwrap();
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            "",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1"
        )
        .is_ok());
}

/// The session a submission left behind, as `execute_query` reads it back.
fn left(transaction: Transaction, connected: bool) -> SessionSnapshot {
    SessionSnapshot {
        profile_id: "00000000-0000-4000-8000-000000000001".into(),
        engine: Engine::PostgreSql,
        activity: Activity::Idle,
        transaction,
        affinity: Affinity::Unknown,
        connected,
        query_id: None,
        transaction_started_at: None,
        capabilities: vec![],
        search_path: None,
        current_database: None,
        server: None,
        server_warning: None,
    }
}

#[test]
fn a_failed_clickhouse_script_invalidates_schema_changes_that_ran_before_failure() {
    let session = SessionSnapshot {
        engine: Engine::ClickHouse,
        ..left(Transaction::None, true)
    };
    for status in [
        QueryStatus::Failed,
        QueryStatus::Cancelled,
        QueryStatus::TimedOut,
    ] {
        let verdict = cache_verdict(true, status, &session, false, false);
        assert!(verdict.invalidate, "{status:?}");
        assert!(!verdict.pending);
        assert!(!cache_verdict(false, status, &session, false, false).invalidate);
    }
}

#[test]
fn a_schema_change_inside_a_transaction_invalidates_again_when_it_ends() {
    let open = left(Transaction::Active, true);
    let closed = left(Transaction::None, true);

    // BEGIN; CREATE TABLE t — the metadata connection cannot see the table
    // yet, so the discard is owed a second time.
    let after_ddl = cache_verdict(true, QueryStatus::Completed, &open, false, false);
    assert_eq!(
        after_ddl,
        CacheVerdict {
            invalidate: true,
            pending: true
        }
    );

    // Ordinary statements inside the same transaction neither settle the
    // change nor forget it.
    let waiting = cache_verdict(
        false,
        QueryStatus::Completed,
        &open,
        false,
        after_ddl.pending,
    );
    assert_eq!(
        waiting,
        CacheVerdict {
            invalidate: false,
            pending: true
        }
    );

    // COMMIT is recognized by the transaction it closes, not by its text.
    assert_eq!(
        cache_verdict(
            false,
            QueryStatus::Completed,
            &closed,
            true,
            waiting.pending
        ),
        CacheVerdict {
            invalidate: true,
            pending: false
        }
    );

    // A transaction that failed has not ended, and the change is still owed
    // once the rollback that ends it arrives.
    let failed = left(Transaction::Failed, true);
    assert!(cache_verdict(false, QueryStatus::Failed, &failed, false, true).pending);
    assert!(cache_verdict(false, QueryStatus::Completed, &closed, true, true).invalidate);

    // A lost session rolled its transaction back, but a commit that succeeded
    // before the session was lost is indistinguishable here: reload rather
    // than risk a tree that is missing a table.
    assert_eq!(
        cache_verdict(
            false,
            QueryStatus::Failed,
            &left(Transaction::Active, false),
            false,
            true
        ),
        CacheVerdict {
            invalidate: true,
            pending: false
        }
    );
}

#[test]
fn a_change_outside_a_transaction_still_invalidates_exactly_once() {
    let closed = left(Transaction::None, true);
    // CREATE TABLE t in autocommit, and BEGIN; CREATE TABLE t; COMMIT as one
    // submission: both are visible the moment they return.
    assert_eq!(
        cache_verdict(true, QueryStatus::Completed, &closed, false, false),
        CacheVerdict {
            invalidate: true,
            pending: false
        }
    );
    // ClickHouse reports no transaction at all, so it never defers.
    let clickhouse = SessionSnapshot {
        engine: Engine::ClickHouse,
        ..closed.clone()
    };
    assert_eq!(
        cache_verdict(true, QueryStatus::Truncated, &clickhouse, false, false),
        CacheVerdict {
            invalidate: true,
            pending: false
        }
    );
    // A statement the server refused changed nothing.
    for status in [
        QueryStatus::Failed,
        QueryStatus::Cancelled,
        QueryStatus::TimedOut,
    ] {
        assert_eq!(
            cache_verdict(true, status, &closed, false, false),
            CacheVerdict {
                invalidate: false,
                pending: false
            },
            "a {status:?} statement invalidated the cache"
        );
    }
    // A read leaves the cache alone.
    assert_eq!(
        cache_verdict(false, QueryStatus::Completed, &closed, false, false),
        CacheVerdict {
            invalidate: false,
            pending: false
        }
    );
}

#[test]
fn a_committed_change_is_invalidated_even_if_a_later_statement_fails() {
    // BEGIN; CREATE TABLE probe(id int); COMMIT; SELECT 1/0;
    // The error cannot undo the CREATE that already committed.
    for status in [
        QueryStatus::Failed,
        QueryStatus::Cancelled,
        QueryStatus::TimedOut,
    ] {
        let verdict = cache_verdict(true, status, &left(Transaction::None, true), true, false);
        assert!(verdict.invalidate, "missed a commit before {status:?}");
        assert!(!verdict.pending);
        assert!(
            !cache_verdict(false, status, &left(Transaction::None, true), true, false).invalidate
        );
    }
}

#[test]
fn a_commit_that_opens_another_transaction_still_settles_the_change() {
    let open = left(Transaction::Active, true);

    // COMMIT; BEGIN as one submission. The change is committed and visible,
    // but the submission ends inside a transaction again, so the end state on
    // its own would say nothing happened.
    assert_eq!(
        cache_verdict(false, QueryStatus::Completed, &open, true, true),
        CacheVerdict {
            invalidate: true,
            pending: false
        }
    );

    // COMMIT AND CHAIN reaches here the same way, as does a commit followed by
    // a change: what follows the commit is owed again, and nothing says on
    // which side of the commit the change fell.
    assert_eq!(
        cache_verdict(true, QueryStatus::Completed, &open, true, true),
        CacheVerdict {
            invalidate: true,
            pending: true
        }
    );

    // ROLLBACK TO SAVEPOINT ends nothing, and is not reported as a commit, so
    // the change stays owed until the transaction really ends.
    let after_savepoint = cache_verdict(false, QueryStatus::Completed, &open, false, true);
    assert_eq!(
        after_savepoint,
        CacheVerdict {
            invalidate: false,
            pending: true
        }
    );
    assert!(
        cache_verdict(
            false,
            QueryStatus::Completed,
            &left(Transaction::None, true),
            false,
            after_savepoint.pending
        )
        .invalidate,
        "the change was forgotten before its transaction ended"
    );

    // A commit owing nothing invalidates nothing: an editor working in
    // explicit transactions does not reload the tree on every COMMIT.
    assert_eq!(
        cache_verdict(false, QueryStatus::Completed, &open, true, false),
        CacheVerdict {
            invalidate: false,
            pending: false
        }
    );
}

#[test]
fn a_change_a_savepoint_rescues_from_a_failed_statement_is_still_owed() {
    // BEGIN; CREATE TABLE t (x int); SAVEPOINT sp; SELECT 1/0 — one submission
    // the server refused. The error does not undo what ran before it: the
    // table is still in the transaction, waiting behind the savepoint.
    let refused = cache_verdict(
        true,
        QueryStatus::Failed,
        &left(Transaction::Failed, true),
        false,
        false,
    );
    assert_eq!(
        refused,
        CacheVerdict {
            // Nothing is visible to the metadata connection while the
            // transaction is open, so nothing needs discarding yet.
            invalidate: false,
            pending: true
        }
    );

    // ROLLBACK TO SAVEPOINT sp recovers the transaction to a point that still
    // has the table, and ends nothing.
    let recovered = cache_verdict(
        false,
        QueryStatus::Completed,
        &left(Transaction::Active, true),
        false,
        refused.pending,
    );
    assert_eq!(
        recovered,
        CacheVerdict {
            invalidate: false,
            pending: true
        }
    );

    // COMMIT persists the table, so the tree that does not have it is stale.
    assert_eq!(
        cache_verdict(
            false,
            QueryStatus::Completed,
            &left(Transaction::None, true),
            true,
            recovered.pending
        ),
        CacheVerdict {
            invalidate: true,
            pending: false
        },
        "a table that survived the error and committed never reached the tree"
    );

    // A cancellation and a timeout abort the statement the same way, and a
    // savepoint rescues the change from them the same way.
    for status in [QueryStatus::Cancelled, QueryStatus::TimedOut] {
        assert!(
            cache_verdict(true, status, &left(Transaction::Failed, true), false, false).pending,
            "a change {status:?} left behind a savepoint was forgotten"
        );
    }

    // A refusal outside a transaction still changed nothing: there is no
    // savepoint to rescue it and nothing left open to commit it.
    assert_eq!(
        cache_verdict(
            true,
            QueryStatus::Failed,
            &left(Transaction::None, true),
            false,
            false
        ),
        CacheVerdict {
            invalidate: false,
            pending: false
        }
    );
    // A refusal that took the session with it rolled the transaction back.
    assert_eq!(
        cache_verdict(
            true,
            QueryStatus::Failed,
            &left(Transaction::Active, false),
            false,
            false
        ),
        CacheVerdict {
            invalidate: false,
            pending: false
        }
    );
}

/// A tab may be opened on a database other than the profile's own, because the
/// tree browses the whole server. `run` connects only when it has no adapter,
/// so a second database asked for on a live session would be ignored and its
/// statement would run in the first one — that is refused rather than ignored.
#[test]
fn a_tab_binds_to_one_database_and_refuses_to_be_moved() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let (slot, _, new) = manager
        .reserve(
            "sql-1",
            &profile,
            "reporting",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1",
        )
        .unwrap();
    assert!(new);
    assert_eq!(*slot.requested_database.lock().unwrap(), "reporting");
    slot.state.lock().unwrap().activity = Activity::Idle;
    slot.state.lock().unwrap().connected = true;
    assert_eq!(
        manager
            .reserve(
                "sql-1",
                &profile,
                "analytics",
                &uuid::Uuid::new_v4().to_string(),
                "SELECT 1",
            )
            .err(),
        Some("Disconnect this tab before changing its database.".to_string())
    );
    // The profile's own database is the empty string, so it is a change too.
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            "",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1",
        )
        .is_err());
    assert!(manager
        .reserve(
            "sql-1",
            &profile,
            "reporting",
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1",
        )
        .is_ok());
}

#[test]
fn an_unusable_database_name_never_creates_a_session() {
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    for database in ["  ", "with\u{0}nul", "line\nbreak", &"x".repeat(257)] {
        assert!(manager
            .reserve(
                "sql-1",
                &profile,
                database,
                &uuid::Uuid::new_v4().to_string(),
                "SELECT 1",
            )
            .is_err());
    }
    assert!(manager.snapshot("sql-1").is_none());
}

#[tokio::test]
async fn an_open_data_context_that_does_not_match_the_sql_still_runs_the_read() {
    use crate::connections::model::{PasswordChange, TlsMode};
    use tauri::Manager;
    let mock = crate::test_app::mock_app();
    let app = mock.handle();
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    // Discard: refused at once, so the submission ends while connecting.
    draft.port = 9;
    draft.tls_mode = TlsMode::Disable;
    draft.connect_timeout_seconds = 2;
    draft.id = None;
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    // The pager and Rust disagree on the statement: the page must still be
    // read as ordinary SQL, only without row versions for editing.
    let outcome = execute_query(
        app.clone(),
        app.state(),
        "open-data-tab".into(),
        saved.profile.draft.id.clone().unwrap(),
        uuid::Uuid::new_v4().to_string(),
        "SELECT * FROM \"public\".\"orders\" LIMIT 100".into(),
        None,
        Some(table_read::TableReadRequest {
            node_id: "t\u{1f}analytics\u{1f}public\u{1f}other".into(),
            filter: String::new(),
            order: String::new(),
            size: 100,
            offset: 0,
        }),
        None,
        None,
        None,
    )
    .await
    .expect("a mismatched Open Data context must not refuse the read");
    assert_eq!(outcome.status, QueryStatus::Failed);
}
