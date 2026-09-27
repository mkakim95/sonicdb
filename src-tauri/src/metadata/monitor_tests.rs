use super::monitor;
use crate::connections::model::{self, Engine, TlsMode};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn answer(listener: &TcpListener, body: &str) -> String {
    let (mut socket, _) = listener.accept().await.unwrap();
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
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
    String::from_utf8(request).unwrap()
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
