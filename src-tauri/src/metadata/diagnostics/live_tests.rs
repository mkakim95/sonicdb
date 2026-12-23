//! These tests use only the disposable databases named by the live runner.
use super::{read, read_catalog, DiagnosticData, DiagnosticSection};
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
            let snapshot = read_catalog(catalog, DiagnosticSection::Blocking)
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
