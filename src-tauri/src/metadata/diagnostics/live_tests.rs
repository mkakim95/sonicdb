//! These tests use only the disposable databases named by the live runner.
use super::{
    postgres_statements::{SlowQueries, StatementAvailability},
    postgres_tables::PostgresTables,
    read, read_catalog, read_ordered, DiagnosticData, DiagnosticOrder, DiagnosticSection,
};
use crate::connections::model::{self, ConnectionDraft, Engine, TlsMode};
use crate::metadata::{
    monitor::{SessionIdentity, TerminationOutcome},
    postgres::PostgresCatalog,
    Catalog,
};
use std::time::Duration;

fn draft(engine: Engine) -> ConnectionDraft {
    let mut draft = model::example();
    let variable = if engine == Engine::PostgreSql {
        "SONICDB_TEST_PG_PORT"
    } else {
        "SONICDB_TEST_CH_PORT"
    };
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var(variable).unwrap().parse().unwrap();
    draft.database = if engine == Engine::PostgreSql {
        "sonicdb"
    } else {
        "default"
    }
    .into();
    draft.username = "sonicdb".into();
    draft.engine = engine;
    draft.tls_mode = TlsMode::Disable;
    draft
}

async fn postgres(
    draft: &ConnectionDraft,
) -> (
    tokio_postgres::Client,
    tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
) {
    let mut config = tokio_postgres::Config::new();
    config
        .host(&draft.host)
        .port(draft.port)
        .dbname(&draft.database)
        .user(&draft.username)
        .password("sonicdb-test-only");
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.unwrap();
    (client, tokio::spawn(connection))
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_database_diagnostics_report_restricted_postgres_statistics() {
    let admin_draft = draft(Engine::PostgreSql);
    let (admin, admin_task) = postgres(&admin_draft).await;
    let role = format!("diagnostic_reader_{}", uuid::Uuid::new_v4().simple());
    admin
        .batch_execute(&format!(
            "CREATE ROLE {role} LOGIN PASSWORD 'sonicdb-test-only'"
        ))
        .await
        .unwrap();
    let mut reader = admin_draft.clone();
    reader.username = role.clone();
    let limited = read(
        &reader,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Blocking,
    )
    .await;
    admin
        .batch_execute(&format!("GRANT pg_read_all_stats TO {role}"))
        .await
        .unwrap();
    let full = read(
        &reader,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Blocking,
    )
    .await;
    admin
        .batch_execute(&format!("DROP ROLE {role}"))
        .await
        .unwrap();
    admin_task.abort();
    assert!(limited.unwrap().limited_visibility);
    assert!(!full.unwrap().limited_visibility);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT; takes one minute"]
async fn live_database_diagnostics_find_blockers_and_idle_long_transactions() {
    let draft = draft(Engine::PostgreSql);
    let (holder, holder_task) = postgres(&draft).await;
    let holder_pid: i32 = holder
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    holder
        .batch_execute("BEGIN; SELECT pg_advisory_xact_lock(847259010632)")
        .await
        .unwrap();
    let (waiter, waiter_task) = postgres(&draft).await;
    let waiter_pid: i32 = waiter
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    let waiting = tokio::spawn(async move {
        waiter
            .batch_execute("SELECT pg_advisory_xact_lock(847259010632)")
            .await
    });
    let session = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snapshot = read(
                &draft,
                "sonicdb-test-only",
                None,
                DiagnosticSection::Blocking,
            )
            .await
            .unwrap();
            let DiagnosticData::Blocking(rows) = snapshot.data else {
                panic!("expected blockers")
            };
            if let Some(row) = rows
                .into_iter()
                .find(|row| row.pid == waiter_pid.to_string())
            {
                break row;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(session.wait_event_type.as_deref(), Some("Lock"));
    let blocker = session
        .blockers
        .iter()
        .find(|blocker| blocker.pid == holder_pid.to_string())
        .unwrap();
    assert_eq!(blocker.state, "idle in transaction");
    assert!(blocker.query.contains("pg_advisory_xact_lock"));
    let snapshot = read(
        &draft,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Transactions,
    )
    .await
    .unwrap();
    let DiagnosticData::Transactions(rows) = snapshot.data else {
        panic!("expected transactions")
    };
    assert!(
        !rows.iter().any(|row| row.pid == holder_pid.to_string()),
        "a new transaction is not a long transaction"
    );
    tokio::time::sleep(Duration::from_secs(61)).await;
    let snapshot = read(
        &draft,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Transactions,
    )
    .await
    .unwrap();
    let DiagnosticData::Transactions(rows) = snapshot.data else {
        panic!("expected transactions")
    };
    let held = rows
        .iter()
        .find(|row| row.pid == holder_pid.to_string())
        .unwrap();
    assert_eq!(held.state, "idle in transaction");
    assert!(held.transaction_age_ms.unwrap() >= 60_000);
    holder.batch_execute("ROLLBACK").await.unwrap();
    waiting.await.unwrap().unwrap();
    holder_task.abort();
    waiter_task.abort();
}

const TERMINATION_LOCK: &str = "SELECT pg_advisory_xact_lock(847259010633)";

type Connection = tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>;

/// A client that is idle inside a transaction, a session waiting for its
/// lock, and the holder's identity as the monitor reported it.
struct BlockedPair {
    holder: tokio_postgres::Client,
    waiting: tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
    identity: SessionIdentity,
    connections: [Connection; 2],
}

async fn blocked_pair(catalog: &mut Catalog, draft: &ConnectionDraft) -> BlockedPair {
    let (holder, holder_task) = postgres(draft).await;
    let holder_pid: i32 = holder
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    holder
        .batch_execute(&format!("BEGIN; {TERMINATION_LOCK}"))
        .await
        .unwrap();
    let (waiter, waiter_task) = postgres(draft).await;
    let waiting = tokio::spawn(async move { waiter.batch_execute(TERMINATION_LOCK).await });
    let blocker = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snapshot = read_catalog(catalog, DiagnosticSection::Blocking, None)
                .await
                .unwrap();
            let DiagnosticData::Blocking(rows) = snapshot.data else {
                panic!("expected blockers")
            };
            if let Some(blocker) = rows
                .into_iter()
                .flat_map(|row| row.blockers)
                .find(|blocker| blocker.pid == holder_pid.to_string())
            {
                break blocker;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(blocker.state, "idle in transaction");
    BlockedPair {
        holder,
        waiting,
        identity: SessionIdentity {
            pid: blocker.pid,
            user: blocker.user,
            backend_started_at: blocker.backend_started_at.unwrap(),
            transaction_started_at: blocker.transaction_started_at,
        },
        connections: [holder_task, waiter_task],
    }
}

async fn catalog(draft: &ConnectionDraft) -> Catalog {
    Catalog::Postgres(Box::new(
        PostgresCatalog::connect_with_tunnel(draft, "sonicdb-test-only", None)
            .await
            .unwrap(),
    ))
}

async fn terminate(catalog: &mut Catalog, identity: &SessionIdentity) -> TerminationOutcome {
    let Catalog::Postgres(catalog) = catalog else {
        panic!("expected PostgreSQL")
    };
    catalog.terminate_session(identity).await.unwrap()
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_termination_ends_an_idle_blocker() {
    let draft = draft(Engine::PostgreSql);
    let mut catalog = catalog(&draft).await;
    let pair = blocked_pair(&mut catalog, &draft).await;
    assert!(pair.identity.transaction_started_at.is_some());
    assert_eq!(
        terminate(&mut catalog, &pair.identity).await,
        TerminationOutcome::Requested
    );
    // The blocked statement completes once the holder's transaction is gone.
    tokio::time::timeout(Duration::from_secs(10), pair.waiting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(pair.holder.simple_query("SELECT 1").await.is_err());
    // The session is gone, so confirming the same row again sends nothing.
    assert_eq!(
        terminate(&mut catalog, &pair.identity).await,
        TerminationOutcome::SessionChanged
    );
    pair.connections.iter().for_each(|task| task.abort());
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_termination_skips_a_session_whose_transaction_changed() {
    let draft = draft(Engine::PostgreSql);
    let mut catalog = catalog(&draft).await;
    let pair = blocked_pair(&mut catalog, &draft).await;
    // The pooled connection moves on to its next unit of work.
    pair.holder
        .batch_execute("COMMIT; BEGIN; SELECT 1")
        .await
        .unwrap();
    assert_eq!(
        terminate(&mut catalog, &pair.identity).await,
        TerminationOutcome::SessionChanged
    );
    assert!(pair.holder.simple_query("SELECT 1").await.is_ok());
    // Between transactions there is no start time to match at all.
    pair.holder.batch_execute("COMMIT").await.unwrap();
    assert_eq!(
        terminate(&mut catalog, &pair.identity).await,
        TerminationOutcome::SessionChanged
    );
    assert!(pair.holder.simple_query("SELECT 1").await.is_ok());
    pair.waiting.await.unwrap().unwrap();
    pair.connections.iter().for_each(|task| task.abort());
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_termination_reports_missing_privilege_and_keeps_the_connection() {
    let admin_draft = draft(Engine::PostgreSql);
    let (admin, admin_task) = postgres(&admin_draft).await;
    // It can see every session, but has no pg_signal_backend.
    let role = format!("termination_reader_{}", uuid::Uuid::new_v4().simple());
    admin
        .batch_execute(&format!(
            "CREATE ROLE {role} LOGIN PASSWORD 'sonicdb-test-only'; GRANT pg_read_all_stats TO {role}"
        ))
        .await
        .unwrap();
    let mut reader_draft = admin_draft.clone();
    reader_draft.username = role.clone();
    let mut reader = catalog(&reader_draft).await;
    let pair = blocked_pair(&mut reader, &admin_draft).await;
    let outcome = terminate(&mut reader, &pair.identity).await;
    let Catalog::Postgres(connection) = &mut reader else {
        panic!("expected PostgreSQL")
    };
    let still_usable = connection.active_queries().await;
    pair.holder.batch_execute("ROLLBACK").await.unwrap();
    pair.waiting.await.unwrap().unwrap();
    pair.connections.iter().for_each(|task| task.abort());
    drop(reader);
    admin
        .batch_execute(&format!("DROP ROLE {role}"))
        .await
        .unwrap();
    admin_task.abort();
    assert_eq!(outcome, TerminationOutcome::NotPermitted);
    assert!(still_usable.is_ok());
}

async fn tables(draft: &ConnectionDraft, order: Option<DiagnosticOrder>) -> PostgresTables {
    let snapshot = read_ordered(
        draft,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Tables,
        order,
    )
    .await
    .unwrap();
    let DiagnosticData::Tables(tables) = snapshot.data else {
        panic!("expected tables")
    };
    tables
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_tables_report_sizes_and_dead_rows() {
    let draft = draft(Engine::PostgreSql);
    let (admin, admin_task) = postgres(&draft).await;
    let schema = format!("diagnostic_tables_{}", uuid::Uuid::new_v4().simple());
    // The extra option guards the autovacuum check, which casts only its own
    // value to a boolean. Statistics are flushed before ANALYZE replaces them.
    for sql in [
        format!("CREATE SCHEMA {schema}"),
        format!("CREATE TABLE {schema}.bloated (id integer PRIMARY KEY, pad text) WITH (fillfactor = 70, autovacuum_enabled = off)"),
        format!("CREATE TABLE {schema}.larger (pad text)"),
        format!("INSERT INTO {schema}.bloated SELECT i, 'x' FROM generate_series(1, 1000) i"),
        format!("DELETE FROM {schema}.bloated WHERE id <= 400"),
        format!("INSERT INTO {schema}.larger SELECT repeat('y', 300) FROM generate_series(1, 5000)"),
        // As text, "9" outranks "400" and "98304" outranks "2105344".
        format!("CREATE TABLE {schema}.tiny (id integer) WITH (autovacuum_enabled = off)"),
        format!("INSERT INTO {schema}.tiny SELECT generate_series(1, 2000)"),
        format!("DELETE FROM {schema}.tiny WHERE id <= 9"),
        "SELECT pg_stat_force_next_flush()".into(),
        format!("ANALYZE {schema}.bloated"),
        format!("ANALYZE {schema}.tiny"),
    ] {
        admin.batch_execute(&sql).await.unwrap();
    }
    let sizes = admin
        .query_one(
            &format!("SELECT pg_total_relation_size('{schema}.bloated')::text, pg_indexes_size('{schema}.bloated')::text"),
            &[],
        )
        .await
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let result = tables(&draft, None).await;
            if result
                .tables
                .iter()
                .any(|row| row.schema == schema && row.dead_rows == "400")
            {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    let by_dead_rows = tables(&draft, Some(DiagnosticOrder::DeadRows)).await;
    admin
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    admin_task.abort();

    let result = result.expect("the table should be listed with its dead rows");
    let position = |result: &PostgresTables, name: &str| {
        result
            .tables
            .iter()
            .position(|row| row.schema == schema && row.table == name)
            .unwrap()
    };
    assert!(!result.estimated);
    let bloated = &result.tables[position(&result, "bloated")];
    assert_eq!(bloated.total_bytes, Some(sizes.get(0)));
    assert_eq!(bloated.index_bytes, Some(sizes.get(1)));
    assert_eq!(bloated.live_rows, "600");
    assert!(bloated.autovacuum_off);
    assert!(bloated.analyzed_ago_ms.is_some());
    assert!(bloated.vacuumed_ago_ms.is_none());
    let larger = &result.tables[position(&result, "larger")];
    assert!(!larger.autovacuum_off);
    let names = |result: &PostgresTables| {
        result
            .tables
            .iter()
            .filter(|row| row.schema == schema)
            .map(|row| row.table.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&result), ["larger", "bloated", "tiny"]);
    assert_eq!(names(&by_dead_rows), ["bloated", "tiny", "larger"]);
    let tiny = &by_dead_rows.tables[position(&by_dead_rows, "tiny")];
    assert_eq!(tiny.dead_rows, "9");
    assert_eq!(
        by_dead_rows.tables[position(&by_dead_rows, "bloated")].total_bytes,
        bloated.total_bytes
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_tables_fall_back_to_estimates_behind_an_exclusive_lock() {
    let draft = draft(Engine::PostgreSql);
    let (admin, admin_task) = postgres(&draft).await;
    let schema = format!("diagnostic_locked_{}", uuid::Uuid::new_v4().simple());
    admin
        .batch_execute(&format!(
            "CREATE SCHEMA {schema}; CREATE TABLE {schema}.held (id integer PRIMARY KEY); \
             INSERT INTO {schema}.held SELECT generate_series(1, 1000); CREATE TABLE {schema}.fresh (id integer); \
             CREATE TABLE {schema}.larger AS SELECT repeat('y', 300) FROM generate_series(1, 5000); \
             ANALYZE {schema}.larger"
        ))
        .await
        .unwrap();
    admin
        .batch_execute(&format!("ANALYZE {schema}.held"))
        .await
        .unwrap();
    let exact: String = admin
        .query_one(
            &format!("SELECT (pg_relation_size('{schema}.held') + pg_indexes_size('{schema}.held'))::text"),
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let mut catalog = catalog(&draft).await;
    admin
        .batch_execute(&format!(
            "BEGIN; LOCK TABLE {schema}.held IN ACCESS EXCLUSIVE MODE"
        ))
        .await
        .unwrap();
    let mut estimates = Vec::new();
    let orders = [DiagnosticOrder::Size, DiagnosticOrder::DeadRows];
    for order in orders {
        estimates.push(
            tokio::time::timeout(
                Duration::from_secs(3),
                read_catalog(&mut catalog, DiagnosticSection::Tables, Some(order)),
            )
            .await,
        );
    }
    admin.batch_execute("ROLLBACK").await.unwrap();
    // The same connection must be left as it was found.
    let after = read_catalog(&mut catalog, DiagnosticSection::Tables, None).await;
    let Catalog::Postgres(connection) = &mut catalog else {
        panic!("expected PostgreSQL")
    };
    let lock_timeout: String = connection
        .client(None)
        .await
        .unwrap()
        .query_one("SHOW lock_timeout", &[])
        .await
        .unwrap()
        .get(0);
    admin
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    admin_task.abort();

    for (order, estimate) in orders.into_iter().zip(estimates) {
        let snapshot = estimate
            .expect("a locked table must not hold up the list")
            .unwrap();
        let DiagnosticData::Tables(tables) = snapshot.data else {
            panic!("expected tables")
        };
        assert!(tables.estimated);
        let row = |name: &str| {
            tables
                .tables
                .iter()
                .find(|row| row.schema == schema && row.table == name)
                .unwrap()
        };
        assert_eq!(row("held").total_bytes.as_ref(), Some(&exact));
        assert!(row("held").index_bytes.is_some());
        assert_eq!(row("fresh").total_bytes, None);
        assert_eq!(row("fresh").index_bytes, None);
        if matches!(order, DiagnosticOrder::Size) {
            let names: Vec<_> = tables
                .tables
                .iter()
                .filter(|row| row.schema == schema)
                .map(|row| row.table.as_str())
                .collect();
            // Unknown sizes come last.
            assert_eq!(names, ["larger", "held", "fresh"]);
        }
    }
    let DiagnosticData::Tables(tables) = after.unwrap().data else {
        panic!("expected tables")
    };
    assert!(!tables.estimated);
    assert_eq!(lock_timeout, "0");
}

/// The statements and whether the account's visibility is limited.
async fn statements(
    draft: &ConnectionDraft,
    order: Option<DiagnosticOrder>,
) -> (SlowQueries, bool) {
    let snapshot = read_ordered(
        draft,
        "sonicdb-test-only",
        None,
        DiagnosticSection::SlowQueries,
        order,
    )
    .await
    .unwrap();
    let DiagnosticData::SlowQueries(queries) = snapshot.data else {
        panic!("expected slow queries")
    };
    (queries, snapshot.limited_visibility)
}

/// A database of its own, so that each test starts without the extension.
async fn statistics_database(
    admin: &tokio_postgres::Client,
    draft: &ConnectionDraft,
) -> ConnectionDraft {
    let mut own = draft.clone();
    own.database = format!("statistics_{}", uuid::Uuid::new_v4().simple());
    admin
        .batch_execute(&format!("CREATE DATABASE {}", own.database))
        .await
        .unwrap();
    own
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT with pg_stat_statements preloaded"]
async fn live_postgres_statements_rank_queries_from_a_custom_schema() {
    let (admin, admin_task) = postgres(&draft(Engine::PostgreSql)).await;
    let draft = statistics_database(&admin, &draft(Engine::PostgreSql)).await;
    let (missing, _) = statements(&draft, None).await;
    let (client, task) = postgres(&draft).await;
    // Outside search_path, as on Supabase, and needing quotes.
    client
        .batch_execute("CREATE SCHEMA \"Query stats\"; CREATE EXTENSION pg_stat_statements SCHEMA \"Query stats\"")
        .await
        .unwrap();
    client
        .query("SELECT \"Query stats\".pg_stat_statements_reset()", &[])
        .await
        .unwrap();
    client.batch_execute("SELECT pg_sleep(0.2)").await.unwrap();
    for _ in 0..20 {
        client.batch_execute("SELECT 1").await.unwrap();
    }
    // The statistics cover the whole server; the list covers one database.
    admin
        .batch_execute("SELECT 'elsewhere' AS other_database_marker")
        .await
        .unwrap();
    let (by_total, limited) = statements(&draft, None).await;
    let (by_mean, _) = statements(&draft, Some(DiagnosticOrder::MeanTime)).await;
    let (by_calls, _) = statements(&draft, Some(DiagnosticOrder::Calls)).await;
    drop(client);
    task.abort();
    admin
        .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", draft.database))
        .await
        .unwrap();
    admin_task.abort();

    assert_eq!(missing.availability, StatementAvailability::NotInstalled);
    assert!(missing.statements.is_empty());
    assert_eq!(by_total.availability, StatementAvailability::Ready);
    assert!(!limited);
    assert!(by_total.collecting_for_ms.is_some());
    let text = |queries: &SlowQueries| queries.statements[0].query.clone().unwrap();
    assert!(text(&by_total).contains("pg_sleep"));
    assert!(text(&by_mean).contains("pg_sleep"));
    let slowest = &by_total.statements[0];
    assert_eq!(slowest.calls, "1");
    assert_eq!(slowest.user, "sonicdb");
    assert_eq!(slowest.rows, "1");
    assert!(slowest.total_ms >= 200.0);
    assert!(slowest.text_complete);
    assert!(slowest.query_id.is_some());
    assert!(text(&by_calls).contains("SELECT $1"));
    assert_eq!(by_calls.statements[0].calls, "20");
    assert!(!by_total.statements.iter().any(|row| row
        .query
        .as_ref()
        .is_some_and(|query| query.contains("other_database_marker"))));
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT with pg_stat_statements preloaded"]
async fn live_postgres_statements_hide_other_users_text() {
    let (admin, admin_task) = postgres(&draft(Engine::PostgreSql)).await;
    let owner = statistics_database(&admin, &draft(Engine::PostgreSql)).await;
    let role = format!("statistics_reader_{}", uuid::Uuid::new_v4().simple());
    let (client, task) = postgres(&owner).await;
    client
        .batch_execute(&format!(
            "CREATE EXTENSION pg_stat_statements; CREATE ROLE {role} LOGIN PASSWORD 'sonicdb-test-only'"
        ))
        .await
        .unwrap();
    client.batch_execute("SELECT 'private'").await.unwrap();
    let mut reader = owner.clone();
    reader.username = role.clone();
    let (hidden, limited) = statements(&reader, None).await;
    client
        .batch_execute("REVOKE SELECT ON pg_stat_statements FROM PUBLIC")
        .await
        .unwrap();
    let (refused, _) = statements(&reader, None).await;
    drop(client);
    task.abort();
    admin
        .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", owner.database))
        .await
        .unwrap();
    admin
        .batch_execute(&format!("DROP ROLE {role}"))
        .await
        .unwrap();
    admin_task.abort();

    assert!(limited);
    assert_eq!(hidden.availability, StatementAvailability::Ready);
    let other = hidden
        .statements
        .iter()
        .find(|row| row.user == "sonicdb")
        .unwrap();
    assert_eq!(other.query, None);
    assert!(!other.text_complete);
    assert_eq!(refused.availability, StatementAvailability::NotPermitted);
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL 15 SONICDB_TEST_PG15_PORT without pg_stat_statements preloaded"]
async fn live_pg15_statistics_report_an_unloaded_extension() {
    let mut server = draft(Engine::PostgreSql);
    server.port = std::env::var("SONICDB_TEST_PG15_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let (admin, admin_task) = postgres(&server).await;
    let draft = statistics_database(&admin, &server).await;
    let (client, task) = postgres(&draft).await;
    client
        .batch_execute("CREATE EXTENSION pg_stat_statements")
        .await
        .unwrap();
    let (unloaded, _) = statements(&draft, None).await;
    drop(client);
    task.abort();
    admin
        .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", draft.database))
        .await
        .unwrap();
    admin_task.abort();
    assert_eq!(unloaded.availability, StatementAvailability::NotLoaded);
    assert!(unloaded.statements.is_empty());
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse SONICDB_TEST_CH_PORT"]
async fn live_database_diagnostics_read_clickhouse_system_tables_and_mutation_failures() {
    let draft = draft(Engine::ClickHouse);
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{}/", draft.port);
    let table = format!("diagnostic_fixture_{}", uuid::Uuid::new_v4().simple());
    let sql = |query: String| {
        client
            .post(&url)
            .header("X-ClickHouse-User", "sonicdb")
            .header("X-ClickHouse-Key", "sonicdb-test-only")
            .body(query)
            .send()
    };
    sql(format!(
        "CREATE TABLE {table} (id UInt64, label String, value UInt64) ENGINE=MergeTree ORDER BY id"
    ))
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    sql(format!(
        "INSERT INTO {table} VALUES (1, 'invalid integer', 0)"
    ))
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    sql(format!("ALTER TABLE {table} UPDATE value = toUInt64(label) WHERE id = 1 SETTINGS mutations_sync = 0")).await.unwrap().error_for_status().unwrap();
    let snapshot = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let result = read(
                &draft,
                "sonicdb-test-only",
                None,
                DiagnosticSection::Mutations,
            )
            .await
            .unwrap();
            if let DiagnosticData::Mutations(rows) = &result.data {
                if rows
                    .iter()
                    .any(|row| row.table == table && !row.latest_fail_reason.is_empty())
                {
                    break result;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await;
    let merges = read(&draft, "sonicdb-test-only", None, DiagnosticSection::Merges).await;
    let replicas = read(
        &draft,
        "sonicdb-test-only",
        None,
        DiagnosticSection::Replicas,
    )
    .await;
    sql(format!("DROP TABLE {table} SYNC"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert!(matches!(merges.unwrap().data, DiagnosticData::Merges(_)));
    assert!(matches!(
        replicas.unwrap().data,
        DiagnosticData::Replicas(_)
    ));
    let DiagnosticData::Mutations(rows) = snapshot.unwrap().data else {
        panic!("expected mutations")
    };
    assert!(rows
        .iter()
        .any(|row| row.table == table && row.parts_to_do != "0"));
}
