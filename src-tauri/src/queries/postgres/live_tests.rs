use super::*;
use crate::connections::model::Engine;
use crate::queries::model::SessionSnapshot;
use crate::queries::results::RowVersion;
use crate::queries::table_read::{TableRead, TableReadRequest};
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
        current_database: None,
        server: None,
        server_warning: None,
    }))))
}
fn conflict_schema() -> String {
    format!("sonicdb_conflict_{}", uuid::Uuid::new_v4().simple())
}
async fn read_version_for(
    session: &mut PostgresSession,
    schema: &str,
    relation: &str,
    filter: &str,
) -> RowVersion {
    let node_id = format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}{relation}");
    let sql = format!("SELECT * FROM \"{schema}\".\"{relation}\" WHERE {filter} LIMIT 100");
    let control = control();
    *control.table_read.lock().unwrap() = Some(
        TableRead::validate(
            TableReadRequest {
                node_id: node_id.clone(),
                filter: filter.into(),
                order: String::new(),
                size: 100,
                offset: 0,
            },
            &sql,
        )
        .unwrap(),
    );
    let outcome = session.execute(&sql, control.clone()).await;
    assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
    let mut results = control.results.lock().unwrap();
    results.finish("test", "completed");
    let descriptor = results.descriptor("test").unwrap();
    assert!(descriptor.sets[0].row_versions);
    results
        .row_version("test", "test", &node_id, 0)
        .unwrap()
        .unwrap()
}
async fn read_version(session: &mut PostgresSession, schema: &str, id: i64) -> RowVersion {
    read_version_for(session, schema, "accounts", &format!("id = {id}")).await
}
fn guarded_update(schema: &str, id: i64, version: &RowVersion, name: &str) -> String {
    assert!(version.valid());
    format!("DO $sonicdb$ DECLARE affected bigint; BEGIN UPDATE \"{schema}\".\"accounts\" SET name = E'{name}' WHERE id = {id} AND tableoid = E'{}'::oid AND xmin = E'{}'::xid AND ctid = E'{}'::tid; GET DIAGNOSTICS affected = ROW_COUNT; IF affected <> 1 THEN RAISE EXCEPTION USING MESSAGE = 'The row with id = {id} matched ' || affected || ' rows, so nothing was saved.', ERRCODE = 'SDB01'; END IF; END $sonicdb$;", version.table_oid, version.xmin, version.ctid)
}
fn guarded_delete(schema: &str, id: i64, version: &RowVersion) -> String {
    assert!(version.valid());
    format!("DO $sonicdb$ DECLARE affected bigint; BEGIN DELETE FROM \"{schema}\".\"accounts\" WHERE id = {id} AND tableoid = E'{}'::oid AND xmin = E'{}'::xid AND ctid = E'{}'::tid; GET DIAGNOSTICS affected = ROW_COUNT; IF affected <> 1 THEN RAISE EXCEPTION USING MESSAGE = 'The row with id = {id} matched ' || affected || ' rows, so nothing was saved.', ERRCODE = 'SDB01'; END IF; END $sonicdb$;", version.table_oid, version.xmin, version.ctid)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_plain_select_updates_only_its_original_row() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text, note text); INSERT INTO \"{schema}\".accounts VALUES (9007199254740993, 'old', NULL), (2, 'untouched', NULL)")).await;
    let sql = format!("SELECT id, name FROM \"{schema}\".accounts;");
    let read = control();
    let outcome = a.execute(&sql, read.clone()).await;
    assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
    let node_id = format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}accounts");
    let version = {
        let mut results = read.results.lock().unwrap();
        results.finish("test", "completed");
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(descriptor.table_node_id.as_deref(), Some(node_id.as_str()));
        assert!(descriptor.sets[0].row_versions);
        assert_eq!(
            descriptor.sets[0]
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "name"]
        );
        assert_eq!(
            results.copy_cell("test", 0, 0, 0).unwrap().data,
            "9007199254740993"
        );
        results
            .row_version("test", "test", &node_id, 0)
            .unwrap()
            .unwrap()
    };
    succeeds(
        &mut a,
        &guarded_update(&schema, 9007199254740993, &version, "applied"),
    )
    .await;
    succeeds(&mut a, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 9007199254740993) <> 'applied' OR (SELECT name FROM \"{schema}\".accounts WHERE id = 2) <> 'untouched' THEN RAISE EXCEPTION 'wrong row updated'; END IF; END $$")).await;
    // Reusing the original result must detect its stale heap version.
    assert_eq!(
        a.execute(
            &guarded_update(&schema, 9007199254740993, &version, "stale"),
            control()
        )
        .await
        .status,
        QueryStatus::Failed
    );
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_plain_select_uses_session_search_path_and_preserves_names() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".\"Odd Table\" (id integer PRIMARY KEY, \"where\" text); INSERT INTO \"{schema}\".\"Odd Table\" VALUES (1, 'original'); SET search_path TO \"{schema}\", public")).await;
    let read = control();
    assert_eq!(
        a.execute(
            "/* LIMIT */ SELECT id, \"where\" -- WHERE id = 1\nFROM \"Odd Table\";",
            read.clone()
        )
        .await
        .status,
        QueryStatus::Completed
    );
    {
        let results = read.results.lock().unwrap();
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(
            descriptor.table_node_id,
            Some(format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}Odd Table"))
        );
        assert_eq!(descriptor.sets[0].columns[1].name, "where");
        assert!(descriptor.sets[0].row_versions);
    }
    succeeds(
        &mut a,
        &format!("RESET search_path; DROP SCHEMA \"{schema}\" CASCADE"),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_unsupported_select_forms_and_views_stay_readonly() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'original'); CREATE VIEW \"{schema}\".account_view AS SELECT * FROM \"{schema}\".accounts")).await;
    for sql in [
        format!("SELECT count(*) FROM \"{schema}\".accounts"),
        format!("SELECT id AS other FROM \"{schema}\".accounts"),
        format!("SELECT id, NULL FROM \"{schema}\".accounts"),
        format!("SELECT id, accounts FROM \"{schema}\".accounts"),
        format!("SELECT * FROM \"{schema}\".account_view"),
        format!("SELECT * FROM \"{schema}\".accounts; SELECT * FROM \"{schema}\".accounts"),
    ] {
        let read = control();
        assert_eq!(
            a.execute(&sql, read.clone()).await.status,
            QueryStatus::Completed,
            "{sql}"
        );
        let results = read.results.lock().unwrap();
        let descriptor = results.descriptor("test").unwrap();
        assert!(descriptor.table_node_id.is_none(), "{sql}");
        assert!(descriptor.sets.iter().all(|set| !set.row_versions), "{sql}");
    }
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_filtered_select_keeps_its_rows_and_original_versions() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text, note text); INSERT INTO \"{schema}\".accounts VALUES (1, 'first', NULL), (9007199254740993, 'second', NULL), (3, 'third', NULL)")).await;
    let sql = format!(
        "SELECT id, name FROM \"{schema}\".accounts WHERE id <> 3 ORDER BY name LIMIT 1 OFFSET 1;"
    );
    let read = control();
    assert_eq!(
        a.execute(&sql, read.clone()).await.status,
        QueryStatus::Completed
    );
    let node_id = format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}accounts");
    let version = {
        let mut results = read.results.lock().unwrap();
        results.finish("test", "completed");
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(descriptor.table_node_id.as_deref(), Some(node_id.as_str()));
        assert!(descriptor.sets[0].row_versions);
        assert_eq!(descriptor.sets[0].row_count, 1);
        assert_eq!(descriptor.sets[0].columns.len(), 2);
        assert_eq!(
            results.copy_cell("test", 0, 0, 0).unwrap().data,
            "9007199254740993"
        );
        assert_eq!(results.copy_cell("test", 0, 0, 1).unwrap().data, "second");
        results
            .row_version("test", "test", &node_id, 0)
            .unwrap()
            .unwrap()
    };
    succeeds(
        &mut a,
        &guarded_update(&schema, 9007199254740993, &version, "applied"),
    )
    .await;
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 9007199254740993) <> 'applied' OR (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'first' OR (SELECT name FROM \"{schema}\".accounts WHERE id = 3) <> 'third' THEN RAISE EXCEPTION 'wrong row updated'; END IF; END $$")).await;
    assert_eq!(
        a.execute(
            &guarded_update(&schema, 9007199254740993, &version, "stale"),
            control()
        )
        .await
        .status,
        QueryStatus::Failed
    );
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_select_invalid_order_positions_remain_errors() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'one')")).await;
    for sql in [
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY 2"),
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY ((2)) DESC"),
        format!("SELECT * FROM \"{schema}\".accounts ORDER BY 3"),
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY 0x2"),
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY (0o2)"),
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY 0b10"),
        format!("SELECT id FROM \"{schema}\".accounts ORDER BY 0_2"),
    ] {
        let outcome = a.execute(&sql, control()).await;
        assert_eq!(outcome.status, QueryStatus::Failed, "{sql}");
        assert!(outcome.message.contains("42P10"), "{outcome:?}");
    }
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_open_data_order_positions_only_address_visible_columns() {
    let schema = conflict_schema();
    let mut session = session().await;
    succeeds(&mut session, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (2, 'two'), (1, 'one')")).await;
    for order in [
        "1 DESC",
        "2",
        "3",
        "((3)) DESC",
        "0x3",
        "0o3",
        "0b11",
        "0_3",
    ] {
        let sql = format!("SELECT * FROM \"{schema}\".\"accounts\" ORDER BY {order} LIMIT 100");
        let direct = session.client.simple_query(&sql).await;
        let ctl = control();
        *ctl.table_read.lock().unwrap() = Some(
            TableRead::validate(
                TableReadRequest {
                    node_id: format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}accounts"),
                    filter: String::new(),
                    order: order.into(),
                    size: 100,
                    offset: 0,
                },
                &sql,
            )
            .unwrap(),
        );
        let outcome = session.execute(&sql, ctl.clone()).await;
        if direct.is_ok() {
            assert_eq!(
                outcome.status,
                QueryStatus::Completed,
                "{order}: {outcome:?}"
            );
            let mut results = ctl.results.lock().unwrap();
            let descriptor = results.descriptor("test").unwrap();
            assert!(descriptor.sets[0].row_versions, "{order}");
            assert_eq!(descriptor.sets[0].columns.len(), 2);
            assert_eq!(
                results.copy_cell("test", 0, 0, 0).unwrap().data,
                if order == "1 DESC" { "2" } else { "1" }
            );
        } else {
            assert_eq!(outcome.status, QueryStatus::Failed, "{order}: {outcome:?}");
            assert!(outcome.message.contains("42P10"), "{outcome:?}");
        }
    }
    succeeds(&mut session, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_plain_select_keeps_column_only_grants_readable() {
    let schema = conflict_schema();
    let role = format!("sonicdb_select_{}", uuid::Uuid::new_v4().simple());
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'original'); CREATE ROLE \"{role}\"; GRANT USAGE ON SCHEMA \"{schema}\" TO \"{role}\"; GRANT SELECT (id, name) ON \"{schema}\".accounts TO \"{role}\"; SET ROLE \"{role}\"")).await;
    let read = control();
    let sql = format!("SELECT id, name FROM \"{schema}\".accounts");
    assert_eq!(
        a.execute(&sql, read.clone()).await.status,
        QueryStatus::Completed
    );
    {
        let mut results = read.results.lock().unwrap();
        let descriptor = results.descriptor("test").unwrap();
        assert!(descriptor.table_node_id.is_none());
        assert!(!descriptor.sets[0].row_versions);
        assert_eq!(descriptor.sets[0].columns[0].name, "id");
        assert_eq!(descriptor.sets[0].columns[1].name, "name");
        assert_eq!(results.copy_cell("test", 0, 0, 1).unwrap().data, "original");
    }
    succeeds(
        &mut a,
        &format!("RESET ROLE; DROP SCHEMA \"{schema}\" CASCADE; DROP ROLE \"{role}\""),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_other_session_update_and_delete() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text, note text); INSERT INTO \"{schema}\".accounts VALUES (9007199254740993, 'old', NULL), (2, 'two', NULL)")).await;
    let old = read_version(&mut a, &schema, 9007199254740993).await;
    succeeds(
        &mut b,
        &format!(
            "UPDATE \"{schema}\".accounts SET note = 'other column' WHERE id = 9007199254740993"
        ),
    )
    .await;
    let failed = a
        .execute(
            &guarded_update(&schema, 9007199254740993, &old, "lost"),
            control(),
        )
        .await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 9007199254740993) <> 'old' THEN RAISE EXCEPTION 'overwritten'; END IF; END $$")).await;
    let deleted = read_version(&mut a, &schema, 2).await;
    succeeds(&mut b, &format!("DELETE FROM \"{schema}\".accounts WHERE id = 2; INSERT INTO \"{schema}\".accounts VALUES (2, 'replacement', NULL)")).await;
    assert_eq!(
        a.execute(&guarded_update(&schema, 2, &deleted, "lost"), control())
            .await
            .status,
        QueryStatus::Failed
    );
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 2) <> 'replacement' THEN RAISE EXCEPTION 'replacement overwritten'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_stale_delete_and_fresh_retry() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'old'), (2, 'remove')")).await;
    let old = read_version(&mut a, &schema, 1).await;
    let deleted = read_version(&mut a, &schema, 2).await;
    succeeds(&mut b, &format!("UPDATE \"{schema}\".accounts SET name = 'fresh' WHERE id = 1; DELETE FROM \"{schema}\".accounts WHERE id = 2")).await;
    assert_eq!(
        a.execute(&guarded_delete(&schema, 1, &old), control())
            .await
            .status,
        QueryStatus::Failed
    );
    assert_eq!(
        a.execute(&guarded_update(&schema, 2, &deleted, "lost"), control())
            .await
            .status,
        QueryStatus::Failed
    );
    // Retrying the draft unchanged still fails. A new read yields a token
    // which can save an intentional edit of the fresh version.
    assert_eq!(
        a.execute(&guarded_update(&schema, 1, &old, "lost"), control())
            .await
            .status,
        QueryStatus::Failed
    );
    let fresh = read_version(&mut a, &schema, 1).await;
    succeeds(&mut a, &guarded_update(&schema, 1, &fresh, "reviewed")).await;
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'reviewed' OR EXISTS (SELECT 1 FROM \"{schema}\".accounts WHERE id = 2) THEN RAISE EXCEPTION 'wrong final rows'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_savepoint_preserves_outer_transaction() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text, note text); INSERT INTO \"{schema}\".accounts VALUES (1, 'one', NULL), (2, 'two', NULL)")).await;
    let version = read_version(&mut a, &schema, 1).await;
    succeeds(&mut a, "BEGIN").await;
    succeeds(
        &mut a,
        &format!("UPDATE \"{schema}\".accounts SET note = 'outer' WHERE id = 2"),
    )
    .await;
    succeeds(
        &mut b,
        &format!("UPDATE \"{schema}\".accounts SET name = 'fresh' WHERE id = 1"),
    )
    .await;
    let script = format!("SAVEPOINT sonicdb_edit; DO $sonicdb$ DECLARE affected bigint; BEGIN UPDATE \"{schema}\".accounts SET name = 'batch' WHERE id = 2; INSERT INTO \"{schema}\".accounts VALUES (3, 'new', NULL); {} END $sonicdb$; RELEASE SAVEPOINT sonicdb_edit;", guarded_update(&schema, 1, &version, "stale").replace("DO $sonicdb$ DECLARE affected bigint; BEGIN ", "").replace(" END $sonicdb$;", ""));
    // The helper above yields one checked UPDATE body after a successful one.
    let failed = a.execute(&script, control()).await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    succeeds(
        &mut a,
        "ROLLBACK TO SAVEPOINT sonicdb_edit; RELEASE SAVEPOINT sonicdb_edit;",
    )
    .await;
    succeeds(&mut a, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 2) <> 'two' OR (SELECT note FROM \"{schema}\".accounts WHERE id = 2) <> 'outer' OR EXISTS (SELECT 1 FROM \"{schema}\".accounts WHERE id = 3) THEN RAISE EXCEPTION 'batch or outer wrong'; END IF; END $$")).await;
    succeeds(&mut a, "COMMIT").await;
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT note FROM \"{schema}\".accounts WHERE id = 2) <> 'outer' OR (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'fresh' THEN RAISE EXCEPTION 'wrong final values'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_same_xmin_new_ctid() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'old')")).await;
    succeeds(&mut a, "BEGIN").await;
    succeeds(
        &mut a,
        &format!("UPDATE \"{schema}\".accounts SET name = 'first' WHERE id = 1"),
    )
    .await;
    let first = read_version(&mut a, &schema, 1).await;
    succeeds(
        &mut a,
        &format!("UPDATE \"{schema}\".accounts SET name = 'second' WHERE id = 1"),
    )
    .await;
    let second = read_version(&mut a, &schema, 1).await;
    assert_eq!(first.xmin, second.xmin);
    assert_ne!(first.ctid, second.ctid);
    succeeds(&mut a, "SAVEPOINT sonicdb_edit").await;
    assert_eq!(
        a.execute(&guarded_update(&schema, 1, &first, "stale"), control())
            .await
            .status,
        QueryStatus::Failed
    );
    succeeds(
        &mut a,
        "ROLLBACK TO SAVEPOINT sonicdb_edit; RELEASE SAVEPOINT sonicdb_edit; COMMIT",
    )
    .await;
    succeeds(&mut a, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'second' THEN RAISE EXCEPTION 'stale version saved'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_waits_for_locked_row_then_rechecks() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'old')")).await;
    let old = read_version(&mut a, &schema, 1).await;
    let pid: i32 = a
        .client
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    succeeds(&mut a, "SET statement_timeout = '8s'").await;
    succeeds(&mut b, "BEGIN").await;
    succeeds(
        &mut b,
        &format!("UPDATE \"{schema}\".accounts SET name = 'fresh' WHERE id = 1"),
    )
    .await;
    let sql = guarded_update(&schema, 1, &old, "stale");
    let pending = tokio::spawn(async move { a.execute(&sql, control()).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let waiting: bool = b
                .client
                .query_one("SELECT cardinality(pg_blocking_pids($1)) > 0", &[&pid])
                .await
                .unwrap()
                .get(0);
            if waiting {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("A did not reach the row lock");
    succeeds(&mut b, "COMMIT").await;
    let failed = tokio::time::timeout(std::time::Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'fresh' THEN RAISE EXCEPTION 'concurrent update overwritten'; END IF; END $$")).await;
    succeeds(&mut b, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_composite_exact_key_and_large_values() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    let key = "part = 9007199254740993 AND token = 'b7c65478-281b-4cff-9b79-01364ac9da32' AND tenant = E'O''Brien'";
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (part bigint NOT NULL, token uuid NOT NULL, tenant text NOT NULL, name text, note text, payload jsonb, bytes bytea, body text, PRIMARY KEY (part, token, tenant)); INSERT INTO \"{schema}\".accounts VALUES (9007199254740993, 'b7c65478-281b-4cff-9b79-01364ac9da32', E'O''Brien', 'old', NULL, '{{\"n\":1}}', decode('00ff', 'hex'), repeat('x', 100000))")).await;
    let old = read_version_for(&mut a, &schema, "accounts", key).await;
    succeeds(
        &mut b,
        &format!("UPDATE \"{schema}\".accounts SET note = 'changed' WHERE {key}"),
    )
    .await;
    let guarded = |version: &RowVersion, name: &str| {
        format!("DO $sonicdb$ DECLARE affected bigint; BEGIN UPDATE \"{schema}\".accounts SET name = {name} WHERE part = E'9007199254740993' AND token = E'b7c65478-281b-4cff-9b79-01364ac9da32' AND tenant = E'O''Brien' AND tableoid = E'{}'::oid AND xmin = E'{}'::xid AND ctid = E'{}'::tid; GET DIAGNOSTICS affected = ROW_COUNT; IF affected <> 1 THEN RAISE EXCEPTION USING MESSAGE = 'conflict', ERRCODE = 'SDB01'; END IF; END $sonicdb$;", version.table_oid, version.xmin, version.ctid)
    };
    assert_eq!(
        a.execute(&guarded(&old, "'lost'"), control()).await.status,
        QueryStatus::Failed
    );
    let fresh = read_version_for(&mut a, &schema, "accounts", key).await;
    succeeds(&mut a, &guarded(&fresh, "E'O''Brien \\\\ reviewed'")).await;
    let row = b.client.query_one(&format!("SELECT part, tenant, name, note, payload::text, encode(bytes, 'hex'), length(body) FROM \"{schema}\".accounts WHERE {key}"), &[]).await.unwrap();
    assert_eq!(row.get::<_, i64>(0), 9007199254740993);
    assert_eq!(row.get::<_, String>(1), "O'Brien");
    assert_eq!(row.get::<_, String>(2), "O'Brien \\ reviewed");
    assert_eq!(row.get::<_, String>(3), "changed");
    assert_eq!(row.get::<_, String>(4), "{\"n\": 1}");
    assert_eq!(row.get::<_, String>(5), "00ff");
    assert_eq!(row.get::<_, i32>(6), 100000);
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_partition_move_changes_tableoid() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint, region integer NOT NULL, name text, PRIMARY KEY (id, region)) PARTITION BY LIST (region); CREATE TABLE \"{schema}\".accounts_one PARTITION OF \"{schema}\".accounts FOR VALUES IN (1); CREATE TABLE \"{schema}\".accounts_two PARTITION OF \"{schema}\".accounts FOR VALUES IN (2); INSERT INTO \"{schema}\".accounts VALUES (1, 1, 'old')")).await;
    let old = read_version(&mut a, &schema, 1).await;
    succeeds(
        &mut b,
        &format!("UPDATE \"{schema}\".accounts SET region = 2 WHERE id = 1"),
    )
    .await;
    let fresh = read_version(&mut a, &schema, 1).await;
    assert_ne!(old.table_oid, fresh.table_oid);
    assert_eq!(
        a.execute(&guarded_update(&schema, 1, &old, "lost"), control())
            .await
            .status,
        QueryStatus::Failed
    );
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT region FROM \"{schema}\".accounts WHERE id = 1) <> 2 OR (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'old' THEN RAISE EXCEPTION 'moved row overwritten'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_repeatable_read_does_not_retry() {
    let schema = conflict_schema();
    let mut a = session().await;
    let mut b = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id bigint PRIMARY KEY, name text); INSERT INTO \"{schema}\".accounts VALUES (1, 'old')")).await;
    succeeds(&mut a, "BEGIN ISOLATION LEVEL REPEATABLE READ").await;
    let old = read_version(&mut a, &schema, 1).await;
    succeeds(
        &mut b,
        &format!("UPDATE \"{schema}\".accounts SET name = 'fresh' WHERE id = 1"),
    )
    .await;
    let check = control();
    let failed = a
        .execute(&guarded_update(&schema, 1, &old, "lost"), check.clone())
        .await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    assert!(check
        .messages
        .lock()
        .unwrap()
        .items
        .iter()
        .any(|message| message.sql_state.as_deref() == Some("40001")));
    assert_eq!(check.state.lock().unwrap().transaction, Transaction::Failed);
    assert_eq!(
        a.execute("SELECT 1", control()).await.status,
        QueryStatus::Failed
    );
    succeeds(&mut a, "ROLLBACK").await;
    succeeds(&mut b, &format!("DO $$ BEGIN IF (SELECT name FROM \"{schema}\".accounts WHERE id = 1) <> 'fresh' THEN RAISE EXCEPTION 'serialization overwrote data'; END IF; END $$")).await;
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_user_column_named_like_hidden_alias_sorts_normally() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, \"__sonicdb_xmin\" text); INSERT INTO \"{schema}\".accounts VALUES (1, 'z'), (2, 'a')")).await;
    let sql =
        format!("SELECT * FROM \"{schema}\".\"accounts\" ORDER BY \"__sonicdb_xmin\" LIMIT 100");
    let node_id = format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}accounts");
    let control = control();
    *control.table_read.lock().unwrap() = Some(
        TableRead::validate(
            TableReadRequest {
                node_id: node_id.clone(),
                filter: String::new(),
                order: "\"__sonicdb_xmin\"".into(),
                size: 100,
                offset: 0,
            },
            &sql,
        )
        .unwrap(),
    );
    let outcome = a.execute(&sql, control.clone()).await;
    assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
    {
        let mut results = control.results.lock().unwrap();
        results.finish("test", "completed");
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(
            descriptor.sets[0]
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "__sonicdb_xmin"]
        );
        assert_eq!(results.copy_cell("test", 0, 0, 1).unwrap().data, "a");
        assert!(results
            .row_version("test", "test", &node_id, 0)
            .unwrap()
            .is_some());
    }
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_conflict_view_and_plain_sql_keep_user_columns() {
    let schema = conflict_schema();
    let mut a = session().await;
    succeeds(&mut a, &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".accounts (id integer PRIMARY KEY, \"__sonicdb_xmin\" text); INSERT INTO \"{schema}\".accounts VALUES (1, 'visible'); CREATE VIEW \"{schema}\".accounts_view AS SELECT * FROM \"{schema}\".accounts")).await;
    let sql = format!("SELECT * FROM \"{schema}\".\"accounts_view\" LIMIT 100");
    let read_control = control();
    *read_control.table_read.lock().unwrap() = Some(
        TableRead::validate(
            TableReadRequest {
                node_id: format!("t\u{1f}sonicdb\u{1f}{schema}\u{1f}accounts_view"),
                filter: String::new(),
                order: String::new(),
                size: 100,
                offset: 0,
            },
            &sql,
        )
        .unwrap(),
    );
    assert_eq!(
        a.execute(&sql, read_control.clone()).await.status,
        QueryStatus::Completed
    );
    {
        let mut results = read_control.results.lock().unwrap();
        results.finish("test", "completed");
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(
            descriptor.sets[0]
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "__sonicdb_xmin"]
        );
        assert!(!descriptor.sets[0].row_versions);
        assert_eq!(results.copy_cell("test", 0, 0, 1).unwrap().data, "visible");
    }
    let plain = control();
    assert_eq!(
        a.execute(
            &format!("SELECT * FROM \"{schema}\".accounts LIMIT 100"),
            plain.clone()
        )
        .await
        .status,
        QueryStatus::Completed
    );
    {
        let results = plain.results.lock().unwrap();
        let descriptor = results.descriptor("test").unwrap();
        assert_eq!(descriptor.sets[0].columns[1].name, "__sonicdb_xmin");
        assert!(descriptor.sets[0].row_versions);
    }
    succeeds(&mut a, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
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
async fn live_postgres_explain_returns_json_and_cannot_write() {
    let mut session = session().await;
    let plan = session
        .explain_json("SELECT sum(n) FROM generate_series(1, 100) AS n")
        .await
        .unwrap();
    assert_eq!(plan[0]["Plan"]["Node Type"], "Aggregate");
    assert!(plan[0]["Execution Time"].as_f64().unwrap() >= 0.0);

    let schema = conflict_schema();
    succeeds(
        &mut session,
        &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".probe (id integer)"),
    )
    .await;
    let other = PostgresSession::connect(&draft(), "sonicdb-test-only", None)
        .await
        .unwrap();
    let plan_in_path = other
        .explain_json_in_path("SELECT count(*) FROM probe", std::slice::from_ref(&schema))
        .await
        .unwrap();
    assert_eq!(plan_in_path[0]["Plan"]["Node Type"], "Aggregate");
    let unchanged_path: String = other
        .client
        .query_one("SHOW search_path", &[])
        .await
        .unwrap()
        .get(0);
    assert!(!unchanged_path.contains(&schema));
    let rejected = session
        .explain_json(&format!(
            "WITH added AS (INSERT INTO \"{schema}\".probe VALUES (1) RETURNING id) SELECT id FROM added"
        ))
        .await
        .unwrap_err();
    assert!(
        rejected.contains("needs one read statement"),
        "a visible write must be refused before it is sent: {rejected}"
    );
    // A function hides its write from that check. EXPLAIN ANALYZE runs it, so
    // only the server's read-only transaction can stop it.
    succeeds(
        &mut session,
        &format!(
            "CREATE FUNCTION \"{schema}\".add_probe() RETURNS integer LANGUAGE sql \
             AS 'INSERT INTO \"{schema}\".probe VALUES (1) RETURNING id'"
        ),
    )
    .await;
    let rejected = session
        .explain_json(&format!("SELECT \"{schema}\".add_probe()"))
        .await
        .unwrap_err();
    assert!(rejected.contains("25006"), "{rejected}");
    let count: i64 = session
        .client
        .query_one(&format!("SELECT count(*) FROM \"{schema}\".probe"), &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 0);
    succeeds(&mut session, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;

    let timed_out = session
        .explain_json_with_limit("SELECT pg_sleep(2)", Duration::from_millis(50))
        .await
        .unwrap_err();
    assert!(timed_out.contains("timed out"), "{timed_out}");
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_csv_import_maps_columns_and_rolls_back_bad_row() {
    let schema = conflict_schema();
    let mut session = session().await;
    succeeds(
        &mut session,
        &format!("CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".items (id integer PRIMARY KEY, note text)"),
    )
    .await;
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), "skip,ID,note\nunused,1,\"\"\nunused,2,\\N\n").unwrap();
    let rows = session
        .import_csv(
            file.path(),
            &schema,
            "items",
            &[None, Some("id".into()), Some("note".into())],
        )
        .await
        .unwrap();
    assert_eq!(rows, 2);
    let actual = session
        .client
        .query(
            &format!("SELECT id, note FROM \"{schema}\".items ORDER BY id"),
            &[],
        )
        .await
        .unwrap();
    assert_eq!(actual[0].get::<_, i32>(0), 1);
    assert_eq!(actual[0].get::<_, Option<String>>(1), Some(String::new()));
    assert_eq!(actual[1].get::<_, i32>(0), 2);
    assert_eq!(actual[1].get::<_, Option<String>>(1), None);

    std::fs::write(file.path(), "id,note\n3,ok\n2,duplicate\n").unwrap();
    let error = session
        .import_csv(
            file.path(),
            &schema,
            "items",
            &[Some("id".into()), Some("note".into())],
        )
        .await
        .unwrap_err();
    assert!(error.contains("CSV data row 2"), "{error}");
    assert!(error.contains("duplicate key"), "{error}");
    let count: i64 = session
        .client
        .query_one(&format!("SELECT count(*) FROM \"{schema}\".items"), &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 2, "the first row of the failed file was rolled back");
    std::fs::write(file.path(), "id,note\nnot-an-integer,bad\n").unwrap();
    let error = session
        .import_csv(
            file.path(),
            &schema,
            "items",
            &[Some("id".into()), Some("note".into())],
        )
        .await
        .unwrap_err();
    assert!(error.contains("CSV data row 1 (column id)"), "{error}");
    let mut large = String::from("id,note\n");
    for id in 100..10_100 {
        large.push_str(&format!("{id},\"mapped row {id}\"\n"));
    }
    std::fs::write(file.path(), large).unwrap();
    assert_eq!(
        session
            .import_csv(
                file.path(),
                &schema,
                "items",
                &[Some("id".into()), Some("note".into())],
            )
            .await
            .unwrap(),
        10_000
    );
    let count: i64 = session
        .client
        .query_one(&format!("SELECT count(*) FROM \"{schema}\".items"), &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 10_002, "COPY must stream past multiple send buffers");
    succeeds(&mut session, &format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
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
    draft.host = "127.0.0.1".into();
    draft.endpoint_hostname = Some("localhost".into());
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
    draft.endpoint_hostname = None;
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
            .any(|m| m.kind == crate::queries::model::MessageKind::Notice
                && m.text.contains("hello 🙂")));
        assert!(
            messages
                .items
                .iter()
                .any(|m| m.kind == crate::queries::model::MessageKind::Command
                    && m.text == "SELECT 1")
        );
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
    let error = messages
        .items
        .iter()
        .find(|m| m.kind == crate::queries::model::MessageKind::Error)
        .unwrap();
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
    // Neither BEGIN nor the first SET may acquire a hidden query snapshot.
    for sql in [
        "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
        "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    ] {
        let outcome = session.execute(sql, ctl.clone()).await;
        assert_eq!(outcome.status, QueryStatus::Completed, "{sql}: {outcome:?}");
    }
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
async fn live_postgres_transaction_setup_preserves_initial_search_path_without_a_snapshot() {
    let mut session = session().await;
    for start in ["BEGIN", "START TRANSACTION"] {
        let ctl = control();
        let started = session.execute(start, ctl.clone()).await;
        assert_eq!(started.status, QueryStatus::Completed, "{started:?}");
        assert_eq!(
            ctl.state.lock().unwrap().search_path,
            Some(vec!["public".to_string()]),
            "{start}"
        );
        for sql in [
            "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
            "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
        ] {
            let configured = session.execute(sql, ctl.clone()).await;
            assert_eq!(configured.status, QueryStatus::Completed, "{configured:?}");
        }
        succeeds(&mut session, "ROLLBACK").await;
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_transaction_settings_do_not_acquire_a_hidden_snapshot() {
    let mut session = session().await;
    for start in [
        "BEGIN; SET LOCAL statement_timeout = '5s'",
        "START TRANSACTION; SET SESSION statement_timeout TO DEFAULT",
        "BEGIN; RESET statement_timeout",
        "BEGIN; SET LOCAL search_path TO pg_catalog",
        "BEGIN; SAVEPOINT kept; RELEASE SAVEPOINT kept",
        "BEGIN; COMMIT AND CHAIN",
        "BEGIN; ROLLBACK AND CHAIN",
        "COMMIT; BEGIN",
        "BEGIN; SELECT 1; COMMIT AND CHAIN",
        "BEGIN; SELECT 1; ROLLBACK AND CHAIN",
        "SELECT 1; COMMIT; BEGIN",
        "BEGIN; LOCK TABLE pg_catalog.pg_class IN ACCESS SHARE MODE",
        "BEGIN; LISTEN sonicdb_test; NOTIFY sonicdb_test; UNLISTEN *",
    ] {
        // Check that the same sequence succeeds without SonicDB's metadata reads.
        session.client.batch_execute(&format!("{start}; SET LOCAL lock_timeout = '1s'; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; SET TRANSACTION ISOLATION LEVEL READ COMMITTED; ROLLBACK")).await.unwrap();
        let ctl = control();
        let started = session.execute(start, ctl.clone()).await;
        assert_eq!(
            started.status,
            QueryStatus::Completed,
            "{start}: {started:?}"
        );
        for sql in [
            "SET LOCAL lock_timeout = '1s'",
            "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
            "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
        ] {
            let outcome = session.execute(sql, ctl.clone()).await;
            assert_eq!(
                outcome.status,
                QueryStatus::Completed,
                "{start} -> {sql}: {outcome:?}"
            );
        }
        succeeds(&mut session, "ROLLBACK").await;
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_legacy_setup_strings_do_not_acquire_a_hidden_snapshot() {
    let mut session = session().await;
    succeeds(&mut session, "SET standard_conforming_strings = off").await;
    for start in [
        "BEGIN; SET LOCAL application_name = 'it\\'s setup'",
        "BEGIN; SET LOCAL application_name = 'it\\'; SELECT 1; --'",
    ] {
        session.client.batch_execute(start).await.unwrap();
        session
            .client
            .batch_execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; ROLLBACK")
            .await
            .unwrap();
        let ctl = control();
        let started = session.execute(start, ctl.clone()).await;
        assert_eq!(started.status, QueryStatus::Completed, "{started:?}");
        assert_eq!(ctl.state.lock().unwrap().search_path, None);
        let outcome = session
            .execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", ctl)
            .await;
        assert_eq!(
            outcome.status,
            QueryStatus::Completed,
            "{start}: {outcome:?}"
        );
        succeeds(&mut session, "ROLLBACK").await;
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_session_authorization_setting_defers_search_path() {
    let role = conflict_schema();
    let mut session = session().await;
    succeeds(
        &mut session,
        &format!("CREATE ROLE \"{role}\"; CREATE SCHEMA \"{role}\" AUTHORIZATION \"{role}\""),
    )
    .await;
    for setting in ["session_authorization", "\"session_authorization\""] {
        let ctl = control();
        let outcome = session
            .execute(
                &format!("BEGIN; SET LOCAL {setting} = '{role}'"),
                ctl.clone(),
            )
            .await;
        assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
        assert_eq!(ctl.state.lock().unwrap().search_path, None, "{setting}");
        let outcome = session
            .execute("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", ctl.clone())
            .await;
        assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
        let outcome = session.execute("SELECT 1", ctl.clone()).await;
        assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
        assert_eq!(
            ctl.state.lock().unwrap().search_path,
            Some(vec![role.clone(), "public".into()])
        );
        succeeds(&mut session, "ROLLBACK").await;
    }
    succeeds(
        &mut session,
        &format!("DROP SCHEMA \"{role}\"; DROP ROLE \"{role}\""),
    )
    .await;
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
async fn fixture_with_versions(session: &PostgresSession, script: &str) -> String {
    let mut script = script.to_string();
    for row in session
        .client
        .query(
            "SELECT id, tableoid::text, xmin::text, ctid::text FROM edit_live.accounts",
            &[],
        )
        .await
        .unwrap()
    {
        let id: i64 = row.get(0);
        let old = format!("WHERE \"id\" = E'{id}' AND tableoid = E'16384'::oid AND xmin = E'123456'::xid AND ctid = E'(0,7)'::tid");
        let new = format!("WHERE \"id\" = E'{id}' AND tableoid = E'{}'::oid AND xmin = E'{}'::xid AND ctid = E'{}'::tid", row.get::<_, String>(1), row.get::<_, String>(2), row.get::<_, String>(3));
        script = script.replace(&old, &new);
    }
    script
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_scripts_save_exactly_or_nothing() {
    let mut session = session().await;
    // Outside a transaction: the block saves every row exactly.
    succeeds(&mut session, EDIT_TABLE).await;
    let update = fixture_with_versions(&session, UPDATE).await;
    succeeds(&mut session, &update).await;
    succeeds(&mut session, CHECK_EDITED).await;

    // A row deleted underneath: nothing is saved, and the message names it.
    succeeds(&mut session, EDIT_TABLE).await;
    let update = fixture_with_versions(&session, UPDATE).await;
    succeeds(&mut session, "DELETE FROM edit_live.accounts WHERE id = 2").await;
    let failed_control = control();
    let failed = session.execute(&update, failed_control.clone()).await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    assert!(
        failed_control
            .messages
            .lock()
            .unwrap()
            .items
            .iter()
            .any(|message| {
                message.kind == crate::queries::model::MessageKind::Error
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
    let update_savepoint = fixture_with_versions(&session, UPDATE_SAVEPOINT).await;
    assert_eq!(
        session.execute("BEGIN", control.clone()).await.status,
        QueryStatus::Completed
    );
    assert_eq!(
        session
            .execute(&update_savepoint, control.clone())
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
            .execute(&update_savepoint, control.clone())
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
    let rows = fixture_with_versions(&session, ROWS).await;
    succeeds(&mut session, &rows).await;
    succeeds(&mut session, "DO $$ BEGIN IF (SELECT name FROM edit_live.accounts WHERE id = 1) <> 'A' OR EXISTS (SELECT 1 FROM edit_live.accounts WHERE id = 2) OR (SELECT name FROM edit_live.accounts WHERE id = 3) <> 'c' THEN RAISE EXCEPTION 'row batch'; END IF; END $$").await;
    let repeated = session.execute(&rows, control.clone()).await;
    assert_eq!(repeated.status, QueryStatus::Failed, "{repeated:?}");
    assert!(control
        .messages
        .lock()
        .unwrap()
        .items
        .iter()
        .any(|message| {
            message.kind == crate::queries::model::MessageKind::Error
                && message.text.contains("The row with id = 2 matched 0 rows")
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

/// Completion resolves unqualified names by the path this exact session has
/// after each query: transaction setup defers path reads until a user query.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_search_path_follows_set_reset_and_local_rollback() {
    let mut first = session().await;
    let schema = format!("sonicdb_path_{}", uuid::Uuid::new_v4().simple());
    let ctl = control();
    let path = |ctl: &Arc<QueryControl>| ctl.state.lock().unwrap().search_path.clone();
    for (sql, expected) in [
        (
            format!("CREATE SCHEMA {schema}"),
            Some(vec!["public".to_string()]),
        ),
        (
            format!("SET search_path TO {schema}, public"),
            Some(vec![schema.clone(), "public".into()]),
        ),
        ("RESET search_path".into(), Some(vec!["public".into()])),
        ("BEGIN".into(), Some(vec!["public".into()])),
        (format!("SET LOCAL search_path TO {schema}"), None),
        ("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE".into(), None),
        ("SELECT 1".into(), Some(vec![schema.clone()])),
        ("ROLLBACK".into(), Some(vec!["public".into()])),
    ] {
        let result = first.execute(&sql, ctl.clone()).await;
        assert_eq!(result.status, QueryStatus::Completed, "{sql}: {result:?}");
        assert_eq!(path(&ctl), expected, "{sql}");
    }
    // Another session is untouched by this one's SET.
    let mut other = session().await;
    let other_ctl = control();
    let seen = other.execute("SELECT 1", other_ctl.clone()).await;
    assert_eq!(seen.status, QueryStatus::Completed);
    assert_eq!(path(&other_ctl), Some(vec!["public".to_string()]));
    let dropped = first
        .execute(&format!("DROP SCHEMA {schema}"), ctl.clone())
        .await;
    assert_eq!(dropped.status, QueryStatus::Completed);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_plain_select_uses_one_catalog_probe_and_keeps_the_recent_path() {
    let mut session = session().await;
    succeeds(
        &mut session,
        "CREATE TEMP TABLE sonicdb_plain_select (id integer); INSERT INTO sonicdb_plain_select VALUES (1)",
    )
    .await;
    let sampled = control();
    assert_eq!(
        session.execute("SELECT 1", sampled.clone()).await.status,
        QueryStatus::Completed,
    );
    let path = sampled.state.lock().unwrap().search_path.clone().unwrap();
    let ctl = control();
    ctl.state.lock().unwrap().search_path = Some(path.clone());
    let before = session.observer.lock().unwrap().sequence;
    let result = session
        .execute("SELECT * FROM pg_temp.sonicdb_plain_select", ctl.clone())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert!(result.reusable);
    let after = session.observer.lock().unwrap().sequence;
    // One typed catalog probe and one simple query.
    assert_eq!(after - before, 2);
    assert!(ctl.results.lock().unwrap().descriptor("test").unwrap().sets[0].row_versions);
    assert_eq!(ctl.state.lock().unwrap().search_path.as_ref(), Some(&path));

    let constant = control();
    constant.state.lock().unwrap().search_path = Some(path);
    assert_eq!(
        session.execute("SELECT 42", constant).await.status,
        QueryStatus::Completed
    );
    assert_eq!(session.observer.lock().unwrap().sequence - after, 1);

    let changed = control();
    assert_eq!(
        session
            .execute(
                "SELECT pg_catalog.set_config('search_path', 'pg_catalog', false)",
                changed.clone()
            )
            .await
            .status,
        QueryStatus::Completed
    );
    assert_eq!(
        changed.state.lock().unwrap().search_path,
        Some(vec!["pg_catalog".into()])
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_csv_import_options_postgres() {
    use crate::queries::csv_import::{fingerprint, stage_postgres_csv};
    let schema = conflict_schema();
    let mut session = session().await;
    succeeds(&mut session, &format!("CREATE SCHEMA {schema}; CREATE TABLE {schema}.items (id integer PRIMARY KEY, note text)")).await;
    let source = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(source.path(), b"1;NA\n2;\"NA\"\n3;\\N\n4;\n").unwrap();
    let options = serde_json::from_value(serde_json::json!({
        "delimiter":"semicolon","hasHeader":false,"nullToken":"NA"
    }))
    .unwrap();
    let job = Default::default();
    let mapping = [Some("id".into()), Some("note".into())];
    let staged = stage_postgres_csv(
        source.path(),
        Some(&fingerprint(source.path()).unwrap()),
        &mapping,
        &options,
        &job,
    )
    .unwrap();
    assert_eq!(
        session
            .import_staged_csv(staged, &schema, "items", &mapping, &job)
            .await
            .unwrap(),
        4
    );
    let rows = session
        .client
        .query(&format!("SELECT note FROM {schema}.items ORDER BY id"), &[])
        .await
        .unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| r.get::<_, Option<String>>(0))
            .collect::<Vec<_>>(),
        [
            None,
            Some("NA".into()),
            Some("\\N".into()),
            Some(String::new())
        ]
    );
    succeeds(&mut session, &format!("DROP SCHEMA {schema} CASCADE")).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_csv_import_cancel_postgres_rolls_back_a_partially_processed_copy() {
    use crate::queries::csv_import::stage_postgres_csv;
    use crate::queries::csv_import_job::ImportJob;
    let schema = conflict_schema();
    let observer = session().await;
    let writer = session().await;
    let pid: i32 = writer
        .client
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    // Hold the second row in a trigger after COPY has accepted the first row.
    observer.client.batch_execute(&format!("CREATE SCHEMA {schema};
        CREATE TABLE {schema}.items(id integer);
        CREATE FUNCTION {schema}.pause_second() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.id = 2 THEN PERFORM pg_advisory_xact_lock({pid}); END IF; RETURN NEW; END $$;
        CREATE TRIGGER pause BEFORE INSERT ON {schema}.items FOR EACH ROW EXECUTE FUNCTION {schema}.pause_second();
        SELECT pg_advisory_lock({pid});")).await.unwrap();
    let source = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(source.path(), b"id\n1\n2\n").unwrap();
    let mapping = [Some("id".into())];
    let job = Arc::new(ImportJob::default());
    let staged =
        stage_postgres_csv(source.path(), None, &mapping, &Default::default(), &job).unwrap();
    let import_job = job.clone();
    let dest = schema.clone();
    let importing = tokio::spawn(async move {
        writer
            .import_staged_csv(staged, &dest, "items", &mapping, &import_job)
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if observer
                .client
                .query_one(
                    "SELECT EXISTS(SELECT FROM pg_locks WHERE pid = $1 AND NOT granted)",
                    &[&pid],
                )
                .await
                .unwrap()
                .get::<_, bool>(0)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the second row must reach its trigger");
    assert!(job.cancel());
    let outcome = tokio::time::timeout(Duration::from_secs(2), importing)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(outcome.contains("CSV import canceled."), "{outcome}");
    observer
        .client
        .batch_execute(&format!("SELECT pg_advisory_unlock({pid})"))
        .await
        .unwrap();
    // Wait for the writer's transaction to disappear before checking persisted rows.
    observer
        .client
        .batch_execute(&format!("BEGIN; LOCK TABLE {schema}.items;"))
        .await
        .unwrap();
    let count: i64 = observer
        .client
        .query_one(&format!("SELECT count(*) FROM {schema}.items"), &[])
        .await
        .unwrap()
        .get(0);
    observer
        .client
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE; COMMIT"))
        .await
        .unwrap();
    assert_eq!(count, 0);
}
