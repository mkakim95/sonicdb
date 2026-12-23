use super::monitor;
use crate::connections::model::{self, Engine, TlsMode};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

async fn answer(listener: &TcpListener, body: &str) -> String {
    let (mut socket, _) = listener.accept().await.unwrap();
    answer_on(&mut socket, body, "close").await
}

async fn answer_on(socket: &mut TcpStream, body: &str, connection: &str) -> String {
    let mut request = Vec::new();
    let mut buf = [0; 4096];
    loop {
        let count = socket.read(&mut buf).await.unwrap();
        assert!(count > 0);
        request.extend_from_slice(&buf[..count]);
        if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
            let length = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse::<usize>()
                .unwrap();
            if request.len() >= end + 4 + length {
                break;
            }
        }
    }
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: {connection}\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
    String::from_utf8(request).unwrap()
}

#[tokio::test]
async fn monitor_and_diagnostics_reuse_one_http_connection() {
    use super::diagnostics::{database_diagnostics, DiagnosticSection};
    use crate::connections::model::PasswordChange;
    use std::time::Duration;
    use tauri::Manager;

    let mock = crate::test_app::mock_app();
    let app = mock.handle();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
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
    let target = saved.profile.target_key;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(answer_on(&mut socket, "", "keep-alive")
            .await
            .contains("system.processes"));
        assert!(answer_on(&mut socket, "", "keep-alive")
            .await
            .contains("system.mutations"));
        assert!(answer_on(&mut socket, "", "close")
            .await
            .contains("system.processes"));
    });

    tokio::time::timeout(Duration::from_secs(5), async {
        assert!(
            monitor::list_active_queries(app.clone(), profile.clone(), target.clone())
                .await
                .unwrap()
                .is_empty()
        );
        database_diagnostics(
            app.clone(),
            profile.clone(),
            target.clone(),
            DiagnosticSection::Mutations,
            None,
        )
        .await
        .unwrap();
        assert!(monitor::list_active_queries(app, profile, target)
            .await
            .unwrap()
            .is_empty());
        server.await.unwrap();
    })
    .await
    .expect("all three polls should use the one accepted socket");
}

#[tokio::test]
async fn security_readonly_monitor_refuses_cancellation_before_target_validation() {
    for engine in [Engine::PostgreSql, Engine::Redshift, Engine::ClickHouse] {
        let mut draft = model::example();
        draft.engine = engine;
        draft.read_only = true;
        let error = monitor::cancel(&draft, "", None, "", "", "", "", 0)
            .await
            .unwrap_err();
        assert!(error.contains("read-only"), "{error}");
    }
}

#[tokio::test]
async fn diagnostics_preserve_exact_clickhouse_counts_and_bound_rows() {
    use super::diagnostics::{read, DiagnosticData, DiagnosticSection};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let server = tokio::spawn(async move {
        let mutation = answer(&listener, "[\"default\",\"events\",\"mutation_1.txt\",\"DELETE WHERE x = 1\",\"2026-10-25 10:00:00\",\"0\",\"all_1_2_1\",\"Disk is full\"]\n").await;
        let merge = answer(&listener, "[\"default\",\"events\",2500,0.25,\"3\",\"all_1_3_1\",\"18446744073709551615\",\"4096\",1]\n").await;
        let replicas = "[\"default\",\"events\",\"replica-2\",1,0,\"18446744073709551615\",\"90\",3,2,\"Cannot fetch part\",\"\"]\n".repeat(101);
        let replica = answer(&listener, &replicas).await;
        (mutation, merge, replica)
    });
    let snapshot = read(&draft, "secret", None, DiagnosticSection::Mutations)
        .await
        .unwrap();
    let DiagnosticData::Mutations(rows) = snapshot.data else {
        panic!("expected mutations")
    };
    assert_eq!(rows[0].parts_to_do, "0");
    assert_eq!(rows[0].latest_fail_reason, "Disk is full");
    let snapshot = read(&draft, "secret", None, DiagnosticSection::Merges)
        .await
        .unwrap();
    let DiagnosticData::Merges(rows) = snapshot.data else {
        panic!("expected merges")
    };
    assert_eq!(rows[0].progress, 0.25);
    assert_eq!(rows[0].size_bytes, "18446744073709551615");
    assert!(rows[0].is_mutation);
    let snapshot = read(&draft, "secret", None, DiagnosticSection::Replicas)
        .await
        .unwrap();
    assert!(snapshot.truncated);
    let DiagnosticData::Replicas(rows) = snapshot.data else {
        panic!("expected replicas")
    };
    assert_eq!(rows.len(), 100);
    assert_eq!(rows[0].queue_size, "18446744073709551615");
    assert!(rows[0].read_only);
    let (mutation, merge, replica) = server.await.unwrap();
    assert!(mutation.contains("FROM system.mutations WHERE is_done = 0"));
    assert!(merge.contains("FROM system.merges"));
    assert!(replica.contains("FROM system.replicas"));
    for request in [mutation, merge, replica] {
        assert!(request.contains("param_limit=101"));
        assert!(!request.contains("session_id="));
    }
}

#[tokio::test]
async fn diagnostics_reject_sections_for_the_wrong_engine_without_connecting() {
    use super::diagnostics::{read, DiagnosticSection};
    let draft = model::example();
    assert!(read(&draft, "", None, DiagnosticSection::Mutations)
        .await
        .unwrap_err()
        .contains("PostgreSQL"));
    let mut draft = draft;
    draft.engine = Engine::ClickHouse;
    assert!(read(&draft, "", None, DiagnosticSection::Blocking)
        .await
        .unwrap_err()
        .contains("ClickHouse"));
}

#[tokio::test]
async fn diagnostics_reject_an_order_from_another_section() {
    use super::diagnostics::{read_ordered, DiagnosticOrder, DiagnosticSection};
    let draft = model::example();
    let error = read_ordered(
        &draft,
        "",
        None,
        DiagnosticSection::Blocking,
        Some(DiagnosticOrder::Size),
    )
    .await
    .unwrap_err();
    assert_eq!(
        error,
        "This sort order is not available for this diagnostic."
    );
}

#[tokio::test]
async fn diagnostics_reject_malformed_counts_instead_of_showing_zero() {
    use super::diagnostics::{read, DiagnosticSection};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let server = tokio::spawn(async move {
        answer(&listener, "[\"default\",\"events\",\"m1\",\"DELETE WHERE x = 1\",\"2026-10-25\",\"not-a-number\",\"\",\"\"]\n").await;
    });
    let error = read(&draft, "", None, DiagnosticSection::Mutations)
        .await
        .unwrap_err();
    assert!(error.contains("unexpected diagnostic response"));
    server.await.unwrap();
}

#[tokio::test]
async fn diagnostics_reject_a_changed_target_before_network_access() {
    use crate::connections::model::PasswordChange;
    use tauri::Manager;
    let mock = crate::test_app::mock_app();
    let app = mock.handle();
    let mut draft = model::example();
    draft.host = "127.0.0.1".into();
    draft.port = 1;
    draft.tls_mode = TlsMode::Disable;
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        None,
    )
    .await
    .unwrap();
    let error = super::diagnostics::database_diagnostics(
        app,
        saved.profile.draft.id.unwrap(),
        "old-target".into(),
        super::diagnostics::DiagnosticSection::Blocking,
        None,
    )
    .await
    .unwrap_err();
    assert!(error.contains("connection changed"));
}

#[tokio::test]
async fn clickhouse_monitor_lists_queries_and_binds_cancellation_identity() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let server = tokio::spawn(async move {
        let listing = answer(
            &listener,
            "[\"query-1\",\"analyst\",\"sales\",\"2500\",\"10.0.0.8\",\"SELECT sleep(30)\",\"1790427723000\",9000]\n",
        )
        .await;
        let killing = answer(&listener, "[\"finished\"]\n").await;
        (listing, killing)
    });

    let queries = monitor::list(&draft, "secret", None).await.unwrap();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].id, "query-1");
    assert_eq!(queries[0].elapsed_ms, 2500);
    assert_eq!(queries[0].started_at, "1790427723000");
    assert_eq!(queries[0].client_port, 9000);
    assert_eq!(queries[0].query, "SELECT sleep(30)");
    let cancelled = monitor::cancel(
        &draft,
        "secret",
        None,
        "query-1' OR 1=1 --",
        &queries[0].started_at,
        "analyst",
        &queries[0].client,
        queries[0].client_port,
    )
    .await
    .unwrap();
    assert!(cancelled);
    let (listing, killing) = server.await.unwrap();
    assert!(listing.contains("system.processes"));
    assert!(killing.contains("KILL QUERY WHERE query_id = {id:String}"));
    assert!(killing.contains("{start_ms:Int64}"));
    assert!(!killing.contains("query_id = 'query-1' OR"));
    assert!(killing.contains("param_id=query-1%27+OR+1%3D1+--"));
    assert!(killing.contains("param_user=analyst"));
    assert!(killing.contains("param_start_ms=1790427723000"));
    assert!(killing.contains("param_port=9000"));
    assert!(killing.contains("param_address=10.0.0.8"));
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_monitor_rejects_stale_identity_and_cancels_current_query() {
    let mut draft = model::example();
    draft.engine = Engine::PostgreSql;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.database = "sonicdb".into();
    draft.username = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    let mut config = tokio_postgres::Config::new();
    config
        .host(&draft.host)
        .port(draft.port)
        .dbname(&draft.database)
        .user(&draft.username)
        .password("sonicdb-test-only");
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.unwrap();
    let connection_task = tokio::spawn(connection);
    let pid: i32 = client
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    let running = tokio::spawn(async move { client.query("SELECT pg_sleep(20)", &[]).await });
    let query = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let found = monitor::list(&draft, "sonicdb-test-only", None)
                .await
                .unwrap()
                .into_iter()
                .find(|query| query.id == pid.to_string());
            if let Some(query) = found {
                break query;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert!(query.query.contains("pg_sleep(20)"));
    assert!(!monitor::cancel(
        &draft,
        "sonicdb-test-only",
        None,
        &query.id,
        "stale start",
        &query.user,
        &query.client,
        query.client_port,
    )
    .await
    .unwrap());
    assert!(monitor::cancel(
        &draft,
        "sonicdb-test-only",
        None,
        &query.id,
        &query.started_at,
        &query.user,
        &query.client,
        query.client_port,
    )
    .await
    .unwrap());
    let error = running.await.unwrap().unwrap_err();
    assert_eq!(error.code().unwrap().code(), "57014");
    connection_task.abort();
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse SONICDB_TEST_CH_PORT"]
async fn live_clickhouse_monitor_cancels_a_running_query() {
    let mut draft = model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_CH_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.database = "default".into();
    draft.username = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    let url = format!(
        "http://127.0.0.1:{}/?query_id=monitor-fixture&wait_end_of_query=1",
        draft.port
    );
    let running = tokio::spawn(async move {
        reqwest::Client::new()
            .post(url)
            .header("X-ClickHouse-User", "sonicdb")
            .header("X-ClickHouse-Key", "sonicdb-test-only")
            .body("SELECT sleep(10) SETTINGS function_sleep_max_microseconds_per_block = 10000000")
            .send()
            .await
    });
    let query = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let found = monitor::list(&draft, "sonicdb-test-only", None)
                .await
                .unwrap()
                .into_iter()
                .find(|query| query.id == "monitor-fixture");
            if let Some(query) = found {
                break query;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert!(query.query.contains("sleep(10)"));
    let stale_start = (query.started_at.parse::<i64>().unwrap() + 10_000).to_string();
    assert!(!monitor::cancel(
        &draft,
        "sonicdb-test-only",
        None,
        &query.id,
        &stale_start,
        &query.user,
        &query.client,
        query.client_port,
    )
    .await
    .unwrap());
    assert!(monitor::cancel(
        &draft,
        "sonicdb-test-only",
        None,
        &query.id,
        &query.started_at,
        &query.user,
        &query.client,
        query.client_port,
    )
    .await
    .unwrap());
    let _ = running.await.unwrap();
    assert!(!monitor::list(&draft, "sonicdb-test-only", None)
        .await
        .unwrap()
        .iter()
        .any(|active| active.id == "monitor-fixture"));
}
