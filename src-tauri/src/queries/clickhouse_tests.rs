use super::*;
// The production path no longer names TlsMode, so the fixtures that point at a
// plaintext listener import it here rather than through `super::*`.
use crate::connections::model::TlsMode;

#[tokio::test]
async fn read_only_profile_marks_clickhouse_requests_readonly() {
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.tls_mode = TlsMode::Disable;
    draft.read_only = true;
    let session = ClickHouseSession::connect(&draft, "secret").await.unwrap();
    let url = session.url("test-query", true, false).unwrap();
    assert_eq!(
        url.query_pairs()
            .find(|(key, _)| key == "readonly")
            .unwrap()
            .1,
        "1"
    );
    let cancellation = session.url("cancel-query", false, false).unwrap();
    assert!(cancellation.query_pairs().all(|(key, _)| key != "readonly"));
}
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

/// A draft pointed at a listener of this test's own, which the fixtures below
/// answer requests on.
async fn listening() -> (ConnectionDraft, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    (draft, listener)
}

/// Answer one request with `response`, carrying over the query id it arrived
/// with so the session accepts it. Returns the request as it was received.
async fn serve_once(listener: &TcpListener, response: &str) -> String {
    serve_once_after(listener, response, std::time::Duration::ZERO, None).await
}

async fn serve_once_after(
    listener: &TcpListener,
    response: &str,
    delay: std::time::Duration,
    started: Option<tokio::sync::oneshot::Sender<()>>,
) -> String {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    let mut buf = [0; 4096];
    loop {
        let n = socket.read(&mut buf).await.unwrap();
        if n == 0 {
            break;
        }
        request.extend_from_slice(&buf[..n]);
        if let Some(end) = request.windows(4).position(|x| x == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
            let len = headers
                .lines()
                .find_map(|x| x.strip_prefix("content-length: "))
                .unwrap()
                .parse::<usize>()
                .unwrap();
            if request.len() >= end + 4 + len {
                break;
            }
        }
    }
    let request_text = String::from_utf8_lossy(&request);
    let target = request_text
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap();
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
    let query_id = url
        .query_pairs()
        .find(|(k, _)| k == "query_id")
        .unwrap()
        .1
        .to_string();
    let response = response.replace(
        "X-ClickHouse-Query-Id: fixture",
        &format!("X-ClickHouse-Query-Id: {query_id}"),
    );
    if let Some(started) = started {
        let _ = started.send(());
    }
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    socket.write_all(response.as_bytes()).await.unwrap();
    String::from_utf8(request).unwrap()
}

async fn fixture(response: String) -> (ConnectionDraft, tokio::task::JoinHandle<String>) {
    let (draft, listener) = listening().await;
    let task = tokio::spawn(async move { serve_once(&listener, &response).await });
    (draft, task)
}

/// A server for the paths that make more than one request, answering them in
/// the order given.
async fn fixture_many(
    responses: Vec<String>,
) -> (ConnectionDraft, tokio::task::JoinHandle<Vec<String>>) {
    let (draft, listener) = listening().await;
    let task = tokio::spawn(async move {
        let mut requests = Vec::new();
        for response in responses {
            requests.push(serve_once(&listener, &response).await);
        }
        requests
    });
    (draft, task)
}

#[tokio::test]
async fn csv_import_validates_the_table_and_requires_a_verified_empty_response() {
    use crate::queries::csv_import::{ClickHouseCsv, ClickHouseCsvColumn};
    use std::io::{Seek, Write};

    for (engine, selected, value, null_row, reply, expected_error) in [
        ("Memory", "id", "\"1\"", None, "", None),
        ("Null", "id", "\"1\"", None, "", None),
        ("Memory", "note", "\\N", Some(1), "", None),
        ("Memory", "label", "\"\\N\"", None, "", None),
        (
            "Memory",
            "label",
            "\\N",
            Some(1),
            "",
            Some("CSV data row 1 has NULL for column label"),
        ),
        (
            "View",
            "id",
            "\"1\"",
            None,
            "",
            Some("requires a ClickHouse table"),
        ),
        (
            "Memory",
            "derived",
            "\"1\"",
            None,
            "",
            Some("Column derived is not writable"),
        ),
        (
            "Memory",
            "id",
            "\"1\"",
            None,
            "Code: 27.",
            Some("Some rows may already have been inserted"),
        ),
    ] {
        let sql_and_csv = format!(
            "INSERT INTO `test`.`accounts` (`{selected}`) FORMAT CSVWithNames\n\"{selected}\"\n{value}\n"
        );
        let writes = engine != "View"
            && selected != "derived"
            && (selected != "label" || null_row.is_none());
        let mut replies = vec![
            response(&format!("[\"{engine}\"]\n"), ""),
            response(
                "[\"id\",\"UInt64\",\"\"]\n[\"derived\",\"UInt64\",\"MATERIALIZED\"]\n\
                 [\"label\",\"String\",\"\"]\n[\"note\",\"Nullable(String)\",\"\"]\n",
                "",
            ),
        ];
        if writes {
            replies.push(response(reply, ""));
        }
        let (draft, server) = fixture_many(replies).await;
        let session = ClickHouseSession::connect(&draft, "").await.unwrap();
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(sql_and_csv.as_bytes()).unwrap();
        file.rewind().unwrap();
        let result = session
            .import_csv(
                ClickHouseCsv {
                    file,
                    length: sql_and_csv.len() as u64,
                    rows: 1,
                    columns: vec![ClickHouseCsvColumn {
                        name: selected.into(),
                        first_null_row: null_row,
                    }],
                },
                "test",
                "accounts",
                &Arc::default(),
            )
            .await;
        if let Some(expected_error) = expected_error {
            let error = result.unwrap_err();
            assert!(error.contains(expected_error), "{error}");
        } else {
            assert_eq!(result.unwrap(), 1);
        }
        let requests = server.await.unwrap();
        assert!(requests[0].contains("FROM system.tables"));
        assert!(requests[0].contains("param_namespace=test"));
        assert!(requests[1].contains("FROM system.columns"));
        if writes {
            let (headers, body) = requests[2].split_once("\r\n\r\n").unwrap();
            assert!(headers.contains("wait_end_of_query=1"));
            assert!(headers.contains("async_insert=0"));
            assert!(headers.contains("database=test"));
            assert!(headers.contains("insert_distributed_sync=1"));
            assert!(headers.contains("input_format_allow_errors_num=0"));
            assert!(headers.contains("input_format_csv_use_default_on_bad_values=0"));
            assert!(!headers.contains("input_format_csv_deserialize_separate_columns_into_tuple="));
            assert!(!headers.contains("session_id="));
            assert_eq!(body, sql_and_csv);
        }
    }
}

#[tokio::test]
async fn full_csv_export_uses_readonly_unlimited_stream_and_counts_rows() {
    let tag = "X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n";
    let body = "\"n\"\n1\n2\n";
    let (draft, server) = fixture_many(vec![
        response("", tag),
        response(body, &format!("X-ClickHouse-Format: CSVWithNames\r\n{tag}")),
    ])
    .await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let mut sink = crate::queries::full_export::CsvSink::new(
        Vec::new(),
        Arc::new(crate::queries::full_export::Progress::default()),
    );
    assert_eq!(
        session
            .export_csv("SELECT n", "fixture", &mut sink)
            .await
            .unwrap(),
        2
    );
    let requests = server.await.unwrap();
    let target = requests[1]
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap();
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
    let pairs = url
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(pairs["default_format"], "CSVWithNames");
    assert_eq!(pairs["wait_end_of_query"], "0");
    assert_eq!(pairs["max_result_rows"], "0");
    assert_eq!(pairs["max_result_bytes"], "0");
    assert_eq!(pairs["readonly"], "1");
    assert_eq!(pairs["database"], draft.database);
}

#[tokio::test]
async fn full_csv_export_rejects_a_late_clickhouse_exception() {
    let tag = "X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n";
    let body = "\"n\"\n1\n\r\n__exception__\r\nabcdefghijklmnop\r\nCode: 1. DB::Exception";
    let (draft, server) = fixture_many(vec![
        response("", tag),
        response(body, &format!("X-ClickHouse-Format: CSVWithNames\r\n{tag}")),
    ])
    .await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let mut sink = crate::queries::full_export::CsvSink::new(
        Vec::new(),
        Arc::new(crate::queries::full_export::Progress::default()),
    );
    assert!(session
        .export_csv("SELECT n", "fixture", &mut sink)
        .await
        .is_err());
    server.await.unwrap();
}

#[tokio::test]
async fn full_csv_export_buffers_on_a_server_without_exception_tags() {
    let body = "\"n\"\n1\n2\n";
    let (draft, server) = fixture_many(vec![
        response("", ""),
        response(body, "X-ClickHouse-Format: CSVWithNames\r\n"),
    ])
    .await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let mut sink = crate::queries::full_export::CsvSink::new(
        Vec::new(),
        Arc::new(crate::queries::full_export::Progress::default()),
    );
    assert_eq!(
        session
            .export_csv("SELECT n", "fixture", &mut sink)
            .await
            .unwrap(),
        2
    );
    let requests = server.await.unwrap();
    let target = requests[1]
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap();
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
    let pairs = url
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(pairs["wait_end_of_query"], "1");
}
fn response(body: &str, extra: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nX-ClickHouse-Query-Id: fixture\r\n{extra}\r\n{body}",body.len())
}

#[tokio::test]
async fn diagnostics_use_exact_query_id_and_original_database_without_session() {
    let (draft, server) = fixture_many(vec![
        response("12\t12345\t67890\t987654\n", ""),
        response("ReadFromMergeTree\n  Indexes: PrimaryKey\n", ""),
    ])
    .await;
    let session = ClickHouseSession::connect(&draft, "secret").await.unwrap();
    let query_id = uuid::Uuid::new_v4().to_string();
    let analysis = session
        .diagnostics(&query_id, "SELECT count() FROM events", "analytics", 1_000)
        .await;
    let metrics = analysis.metrics.unwrap();
    assert!(!analysis.metrics_pending);
    assert_eq!(metrics.read_rows, "12345");
    assert_eq!(metrics.read_bytes, "67890");
    assert_eq!(metrics.memory_bytes, "987654");
    assert_eq!(metrics.duration_ms, "12");
    assert!(analysis.plan.unwrap().contains("ReadFromMergeTree"));

    let requests = server.await.unwrap();
    assert!(requests[0].contains(&format!("query_id = '{query_id}'")));
    assert!(requests[0].contains("event_date >= toDate(toDateTime(0))"));
    assert!(requests[1].ends_with("EXPLAIN indexes = 1 SELECT count() FROM events"));
    for request in requests {
        let target = request
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
        let pairs = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(pairs["database"], "analytics");
        assert_eq!(pairs["readonly"], "1");
        assert!(!pairs.contains_key("session_id"));
    }
}

#[tokio::test]
async fn diagnostics_keep_explain_when_query_log_has_not_flushed() {
    let (draft, server) =
        fixture_many(vec![response("", ""), response("ReadFromMergeTree\n", "")]).await;
    let session = ClickHouseSession::connect(&draft, "secret").await.unwrap();
    let analysis = session
        .diagnostics(
            &uuid::Uuid::new_v4().to_string(),
            "SELECT 1",
            "default",
            1_000,
        )
        .await;
    assert!(analysis.metrics.is_none());
    assert!(analysis.metrics_pending);
    assert!(analysis
        .metrics_note
        .unwrap()
        .contains("not in system.query_log yet"));
    assert_eq!(analysis.plan.as_deref(), Some("ReadFromMergeTree"));
    assert_eq!(server.await.unwrap().len(), 2);
}

#[tokio::test]
async fn diagnostics_never_explain_a_write_statement() {
    let (draft, server) = fixture(response("1\t0\t0\t0\n", "")).await;
    let session = ClickHouseSession::connect(&draft, "secret").await.unwrap();
    let analysis = session
        .diagnostics(
            &uuid::Uuid::new_v4().to_string(),
            "INSERT INTO events VALUES (1)",
            "default",
            1_000,
        )
        .await;
    assert!(analysis.metrics.is_some());
    assert!(analysis.plan.is_none());
    assert!(analysis.plan_note.unwrap().contains("SELECT queries"));
    let request = server.await.unwrap();
    assert!(request.contains("FROM system.query_log"));
}

#[tokio::test]
async fn diagnostics_do_not_hold_the_user_session_lock_during_network_waits() {
    use crate::queries::{Adapter, AnalysisTarget, SessionManager};
    let (draft, listener) = listening().await;
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        serve_once_after(
            &listener,
            &response("1\t0\t0\t0\n", ""),
            std::time::Duration::from_millis(400),
            Some(started_tx),
        )
        .await;
        serve_once(&listener, &response("ReadFromMergeTree\n", "")).await;
    });
    let session = ClickHouseSession::connect(&draft, "secret").await.unwrap();
    let manager = SessionManager::default();
    let query_id = uuid::Uuid::new_v4().to_string();
    let profile_id = uuid::Uuid::new_v4().to_string();
    let (slot, _, _) = manager
        .reserve("analysis-tab", &profile_id, "", &query_id, "SELECT 1")
        .unwrap();
    *slot.adapter.lock().await = Some(Adapter::ClickHouse(Box::new(session)));
    {
        let mut state = slot.state.lock().unwrap();
        state.activity = Activity::Idle;
        state.engine = crate::connections::model::Engine::ClickHouse;
    }
    slot.analysis_targets
        .lock()
        .unwrap()
        .push_back(AnalysisTarget {
            query_id: query_id.clone(),
            sql: "SELECT 1".into(),
            database: "default".into(),
            started_at_s: 1_000,
            search_path: None,
        });
    let worker = tokio::spawn({
        let manager = manager.clone();
        async move { manager.analyze_clickhouse("analysis-tab", &query_id).await }
    });
    started_rx.await.unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), slot.adapter.lock())
            .await
            .is_ok()
    );
    assert!(worker.await.unwrap().unwrap().metrics.is_some());
    server.await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
async fn live_diagnostics_read_the_original_query_log_and_explain_plan() {
    let port = std::env::var("SONICDB_TEST_CH_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = port;
    draft.database = "default".into();
    draft.username = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    let session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let query_id = uuid::Uuid::new_v4().to_string();
    let started_at_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let sql = "SELECT sum(number) FROM numbers(1000)";
    session.request(sql, &query_id, false, false).await.unwrap();
    session
        .request(
            "SYSTEM FLUSH LOGS",
            &uuid::Uuid::new_v4().to_string(),
            false,
            false,
        )
        .await
        .unwrap();
    let analysis = session
        .diagnostics(&query_id, sql, &draft.database, started_at_s)
        .await;
    assert_eq!(
        analysis
            .metrics
            .as_ref()
            .map(|metrics| metrics.read_rows.as_str()),
        Some("1000"),
        "{analysis:?}"
    );
    assert!(
        analysis
            .plan
            .as_ref()
            .is_some_and(|plan| plan.contains("Expression")),
        "{analysis:?}"
    );
}
#[tokio::test]
async fn query_transport_is_bounded_authenticated_and_session_checked() {
    let (mut draft, server) = fixture(response("", "")).await;
    draft.database = "db & query=bad".into();
    let adapter = ClickHouseSession::connect(&draft, "fixture-secret")
        .await
        .unwrap();
    adapter
        .request("SELECT 1", "fixture", true, true)
        .await
        .unwrap();
    let request = server.await.unwrap();
    let first = request.lines().next().unwrap();
    let target = first.split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
    let pairs = url
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    // The database is never re-sent per request: the server would apply it to
    // this one query and undo whatever `USE` left in the session. It travels
    // only as the name `USE` substitutes when the session is opened.
    assert!(!pairs.contains_key("database"));
    assert_eq!(pairs["param_sonicdb_database"], "db & query=bad");
    assert!(first.contains("session_id="));
    assert!(first.contains("session_check=1"));
    assert!(first.contains("default_format=Null"));
    assert!(first.contains("max_result_rows=100000"));
    assert!(!first.contains("fixture-secret"));
    assert!(request
        .to_lowercase()
        .contains("x-clickhouse-key: fixture-secret"));
    assert!(request.ends_with("SELECT 1"));
}
#[tokio::test]
async fn http_200_exception_and_nonempty_body_are_never_success() {
    for (body, header) in [
        ("Code: 60. DB::Exception", ""),
        ("", "X-ClickHouse-Exception-Code: 60\r\n"),
        ("1\n", ""),
    ] {
        let (draft, server) = fixture(response(body, header)).await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert!(adapter
            .request("SELECT 1", "fixture", true, false)
            .await
            .is_err());
        server.await.unwrap();
    }
}
#[tokio::test]
async fn cancellation_uses_independent_request_without_session_lock() {
    let (draft, server) = fixture(response("", "")).await;
    let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
    adapter.kill("unique-safe-id").await.unwrap();
    let request = server.await.unwrap();
    assert!(!request.lines().next().unwrap().contains("session_id"));
    assert!(request.ends_with("KILL QUERY WHERE query_id = 'unique-safe-id' SYNC FORMAT Null"));
}

fn control() -> Arc<QueryControl> {
    Arc::new(QueryControl::new(Arc::new(std::sync::Mutex::new(
        SessionSnapshot {
            profile_id: uuid::Uuid::new_v4().to_string(),
            engine: crate::connections::model::Engine::ClickHouse,
            activity: Activity::Running,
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
        },
    ))))
}

#[tokio::test]
async fn clickhouse_script_keeps_separate_results_and_request_ids_in_one_session() {
    let headers = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n";
    let (draft, server) = fixture_many(vec![
        response("\u{1}\u{1}x\u{5}UInt8\u{7}", headers),
        response("\u{1}\u{1}y\u{5}UInt8\u{8}", headers),
    ])
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let result = session
        .execute("SELECT 7 AS x; SELECT 8 AS y;", "script", c.clone())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert_eq!(result.rows_seen, 2);
    {
        let mut store = c.results.lock().unwrap();
        let descriptor = store.descriptor(&c.result_id).unwrap();
        assert_eq!(descriptor.sets.len(), 2);
        assert_eq!(
            store.viewport(&c.result_id, 0, 0, 1, 0, 1).unwrap().rows[0][0].text,
            "7"
        );
        assert_eq!(
            store.viewport(&c.result_id, 1, 0, 1, 0, 1).unwrap().rows[0][0].text,
            "8"
        );
    }
    let requests = server.await.unwrap();
    assert!(requests[0].ends_with("SELECT 7 AS x;"));
    assert!(requests[1].ends_with("SELECT 8 AS y;"));
    let targets: Vec<_> = requests
        .iter()
        .map(|request| {
            let path = request
                .lines()
                .next()
                .unwrap()
                .split_whitespace()
                .nth(1)
                .unwrap();
            let url = reqwest::Url::parse(&format!("http://localhost{path}")).unwrap();
            url.query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect::<std::collections::HashMap<_, _>>()
        })
        .collect();
    assert_eq!(targets[0]["session_id"], targets[1]["session_id"]);
    assert_ne!(targets[0]["query_id"], targets[1]["query_id"]);
}

#[tokio::test]
async fn clickhouse_dates_read_in_the_time_zone_the_server_names() {
    let headers =
        "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\nX-ClickHouse-Timezone: Europe/Moscow\r\n";
    // 0x6A000000 seconds and 0x5000 days, as little-endian bytes.
    let body = "\u{2}\u{2}at\u{1}d\u{8}DateTime\u{4}Date\u{0}\u{0}\u{0}j\u{0}P";
    let (draft, server) = fixture_many(vec![response(body, headers)]).await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let result = session.execute("SELECT at, d", "dates", c.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    {
        let mut store = c.results.lock().unwrap();
        let row = &store.viewport(&c.result_id, 0, 0, 1, 0, 2).unwrap().rows[0];
        assert_eq!(row[0].text, "2026-05-10 06:48:16");
        assert_eq!(row[1].text, "2026-01-27");
    }
    server.await.unwrap();
}

#[tokio::test]
async fn clickhouse_script_stops_on_failure_and_keeps_completed_rows() {
    let (draft, server) = fixture_many(vec![
        response(
            "\u{1}\u{1}x\u{5}UInt8\u{7}",
            "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n",
        ),
        response("", "X-ClickHouse-Exception-Code: 62\r\n")
            .replace("200 OK", "500 Internal Server Error"),
    ])
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let result = session
        .execute("SELECT 7 AS x; invalid SQL; SELECT 9;", "script", c.clone())
        .await;
    assert_eq!(result.status, QueryStatus::Failed, "{result:?}");
    assert!(result.reusable);
    assert_eq!(result.rows_seen, 1);
    assert!(
        result.message.contains("Statement 2 of 3"),
        "{}",
        result.message
    );
    assert_eq!(
        c.results
            .lock()
            .unwrap()
            .descriptor(&c.result_id)
            .unwrap()
            .sets
            .len(),
        1
    );
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].ends_with("invalid SQL;"));
}

#[tokio::test]
async fn clickhouse_script_keeps_command_results_aligned_with_select_results() {
    let (draft, server) = fixture_many(vec![
        response("", ""),
        response(
            "\u{1}\u{1}x\u{5}UInt8\u{7}",
            "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n",
        ),
    ])
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let result = session
        .execute(
            "CREATE TEMPORARY TABLE sample (x UInt8); SELECT 7 AS x;",
            "script",
            c.clone(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    let descriptor = c.results.lock().unwrap().descriptor(&c.result_id).unwrap();
    assert_eq!(descriptor.sets.len(), 2);
    assert!(descriptor.sets[0].columns.is_empty());
    assert_eq!(descriptor.sets[1].row_count, 1);
    server.await.unwrap();
}
fn live_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_CH_PORT")
        .expect("disposable CH port")
        .parse()
        .unwrap();
    draft.tls_mode = TlsMode::Disable;
    draft.username = "sonicdb".into();
    draft.database = "default".into();
    draft
}

#[tokio::test]
async fn clickhouse_script_use_moves_following_commands_and_history_keeps_start_database() {
    let (draft, server) = fixture_many(vec![
        response("", ""),
        response("73797374656D\n", ""),
        response(
            "\u{1}\u{1}x\u{5}UInt8\u{7}",
            "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n",
        ),
    ])
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    session.database = Some("default".into());
    let result = session
        .execute("USE system; SELECT 7 AS x;", "script", control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert_eq!(session.current_database().as_deref(), Some("system"));
    assert_eq!(session.ran_in().as_deref(), Some("default"));
    let requests = server.await.unwrap();
    assert!(requests[0].ends_with("USE system;"));
    assert!(requests[1].ends_with("SELECT hex(currentDatabase())"));
    assert!(requests[2].ends_with("SELECT 7 AS x;"));
}

#[tokio::test]
async fn clickhouse_script_cancelled_before_execution_sends_no_commands() {
    let (draft, _listener) = listening().await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    let c = control();
    c.cancel();
    let result = session.execute("SELECT 1; SELECT 2;", "script", c).await;
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(result.reusable);
    assert!(result.message.contains("Statement 1 of 2"));
}

#[tokio::test]
async fn clickhouse_script_ignores_empty_commands_around_a_single_statement() {
    let (draft, server) = fixture(response(
        "\u{1}\u{1}x\u{5}UInt8\u{7}",
        "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n",
    ))
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let result = session
        .execute(";; SELECT 7; ; -- trailing comment", "script", control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed);
    assert!(server.await.unwrap().ends_with("SELECT 7;"));
}

#[tokio::test]
async fn clickhouse_script_cancellation_targets_the_running_second_statement() {
    let (draft, listener) = listening().await;
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let first = serve_once(&listener, &response("", "")).await;
        let second = serve_once_after(
            &listener,
            &response("", "X-ClickHouse-Exception-Code: 394\r\n")
                .replace("200 OK", "500 Internal Server Error"),
            Duration::from_millis(30),
            Some(started_tx),
        )
        .await;
        let kill = serve_once(&listener, &response("", "")).await;
        [first, second, kill]
    });
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let execute = session.execute(
        "CREATE TEMPORARY TABLE sample (x UInt8); SELECT sleep(10); INSERT INTO sample VALUES (7);",
        "script",
        c.clone(),
    );
    tokio::pin!(execute);
    tokio::select! {
        _ = started_rx => c.cancel(),
        result = &mut execute => panic!("script finished before cancellation: {result:?}"),
    }
    let result = execute.await;
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(result.reusable, "{result:?}");
    assert!(result.message.contains("Statement 2 of 3"));
    let requests = server.await.unwrap();
    assert!(requests[1].ends_with("SELECT sleep(10);"));
    assert!(requests[2].ends_with("KILL QUERY WHERE query_id = 'script-2' SYNC FORMAT Null"));
}

#[tokio::test]
async fn clickhouse_script_timeout_budget_is_shared_by_all_statements() {
    let (mut draft, listener) = listening().await;
    draft.query_timeout_seconds = 1;
    let server = tokio::spawn(async move {
        let mut requests = Vec::new();
        for _ in 0..2 {
            requests.push(
                serve_once_after(
                    &listener,
                    &response("", ""),
                    Duration::from_millis(650),
                    None,
                )
                .await,
            );
        }
        requests.push(serve_once(&listener, &response("", "")).await);
        requests
    });
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let result = session
        .execute(
            "SELECT 1; SELECT 2; CREATE TABLE must_not_run (x UInt8);",
            "script",
            control(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::TimedOut, "{result:?}");
    assert!(result.reusable, "{result:?}");
    assert!(result.message.contains("Statement 2 of 3"));
    let requests = server.await.unwrap();
    assert!(requests[2].ends_with("KILL QUERY WHERE query_id = 'script-2' SYNC FORMAT Null"));
}

#[tokio::test]
async fn clickhouse_script_retention_limit_stops_before_the_next_command() {
    let (draft, server) = fixture(response(
        "\u{1}\u{1}x\u{5}UInt8\u{7}",
        "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n",
    ))
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    c.results
        .lock()
        .unwrap()
        .set_limits(crate::queries::results::ResultLimits {
            max_rows: 1,
            query_bytes: 1024 * 1024,
            global_bytes: 2 * 1024 * 1024,
        })
        .unwrap();
    let result = session
        .execute(
            "SELECT 7; CREATE TABLE must_not_run (x UInt8);",
            "script",
            c.clone(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Truncated, "{result:?}");
    assert!(result.reusable);
    assert_eq!(result.rows_seen, 1);
    assert_eq!(
        c.results
            .lock()
            .unwrap()
            .descriptor(&c.result_id)
            .unwrap()
            .sets
            .len(),
        1
    );
    assert!(server.await.unwrap().ends_with("SELECT 7;"));
}

#[tokio::test]
async fn clickhouse_script_analysis_is_not_reported_as_a_single_query() {
    let (draft, server) = fixture_many(vec![
        response("", ""),
        response("", ""),
        response("", ""),
        response("", ""),
    ])
    .await;
    let manager = crate::queries::SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let sql = "CREATE TEMPORARY TABLE sample (x UInt8); INSERT INTO sample VALUES (7);";
    let (slot, c, _) = manager
        .reserve("script", &profile, "", &query, sql)
        .unwrap();
    let outcome = manager
        .run(slot, c, query, sql.into(), async {
            Ok((draft, String::new(), None))
        })
        .await;
    assert_eq!(outcome.status, QueryStatus::Completed, "{outcome:?}");
    assert_eq!(outcome.result.sets.len(), 2);
    assert!(!outcome.analysis_available);
    server.await.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_script_creates_inserts_and_reads_in_the_same_session() {
    let mut session = ClickHouseSession::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let c = control();
    let result = session.execute(
        "CREATE TEMPORARY TABLE script_sample (x UInt8); INSERT INTO script_sample VALUES (7), (8); SELECT x FROM script_sample ORDER BY x; SELECT count() AS total FROM script_sample;",
        &uuid::Uuid::new_v4().to_string(), c.clone(),
    ).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert_eq!(result.rows_seen, 3);
    let mut store = c.results.lock().unwrap();
    let descriptor = store.descriptor(&c.result_id).unwrap();
    assert_eq!(descriptor.sets.len(), 4);
    assert!(descriptor.sets[0].columns.is_empty());
    assert!(descriptor.sets[1].columns.is_empty());
    assert_eq!(
        store
            .viewport(&c.result_id, 2, 0, 2, 0, 1)
            .unwrap()
            .rows
            .iter()
            .map(|row| row[0].text.as_str())
            .collect::<Vec<_>>(),
        vec!["7", "8"]
    );
    assert_eq!(
        store.viewport(&c.result_id, 3, 0, 1, 0, 1).unwrap().rows[0][0].text,
        "2"
    );
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_script_failure_keeps_earlier_changes_and_skips_later_insert() {
    let mut session = ClickHouseSession::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let c = control();
    let result = session.execute(
        "CREATE TEMPORARY TABLE script_failure (x UInt8); INSERT INTO script_failure VALUES (7); SELECT x FROM script_failure; SELECT unknown_identifier; INSERT INTO script_failure VALUES (8);",
        &uuid::Uuid::new_v4().to_string(), c.clone(),
    ).await;
    assert_eq!(result.status, QueryStatus::Failed, "{result:?}");
    assert!(result.reusable);
    assert_eq!(result.rows_seen, 1);
    assert!(result.message.contains("Statement 4 of 5"), "{result:?}");
    assert_eq!(
        c.results
            .lock()
            .unwrap()
            .descriptor(&c.result_id)
            .unwrap()
            .sets
            .len(),
        3
    );
    let next = session
        .execute(
            "SELECT throwIf(count() != 1) FROM script_failure",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(next.status, QueryStatus::Completed, "{next:?}");
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_script_raw_format_keeps_data_semicolons_and_quotes() {
    let mut session = ClickHouseSession::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let result = session.execute(
        "CREATE TEMPORARY TABLE script_raw (value String); INSERT INTO script_raw FORMAT TSV\nhello;world\nquote'value\n",
        &uuid::Uuid::new_v4().to_string(), control(),
    ).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    let c = control();
    let read = session
        .execute(
            "SELECT value FROM script_raw ORDER BY value",
            &uuid::Uuid::new_v4().to_string(),
            c.clone(),
        )
        .await;
    assert_eq!(read.status, QueryStatus::Completed, "{read:?}");
    let rows = c
        .results
        .lock()
        .unwrap()
        .viewport(&c.result_id, 0, 0, 2, 0, 1)
        .unwrap()
        .rows;
    assert_eq!(
        rows.iter()
            .map(|row| row[0].text.as_str())
            .collect::<Vec<_>>(),
        vec!["hello;world", "quote'value"]
    );
}
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_session_state_and_expiration_detection() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    for sql in [
        "CREATE TEMPORARY TABLE session_test (n UInt64)",
        "INSERT INTO session_test VALUES (42)",
        "SELECT throwIf(count() != 1) FROM session_test",
    ] {
        let result = session
            .execute(sql, &uuid::Uuid::new_v4().to_string(), control())
            .await;
        assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    }
    let mut separate = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let result = separate
        .execute(
            "SELECT * FROM session_test",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Failed);
    // A missing established ID is the exact protocol condition after server expiry.
    session.session_id = uuid::Uuid::new_v4().to_string();
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Failed);
    assert!(!result.reusable);
}
#[test]
fn only_a_use_statement_is_read_as_a_database_change() {
    for sql in [
        "USE system",
        "use system",
        " ;\nUSE\t`a b`",
        "SELECT 1; USE x",
    ] {
        assert!(may_change_database(sql), "{sql}");
    }
    for sql in [
        "SELECT user_id FROM t",
        "SELECT * FROM house",
        "SELECT used",
        "SELECT 1",
    ] {
        assert!(!may_change_database(sql), "{sql}");
    }
}

/// The defect this regresses: every request re-sent the profile's database, so
/// `USE` held for exactly one statement and the next one silently ran somewhere
/// else. The session, not the URL, owns the database now.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_use_survives_the_next_submission() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let opened = session
        .execute(
            "SELECT throwIf(currentDatabase() != 'default')",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(opened.status, QueryStatus::Completed, "{opened:?}");
    assert_eq!(session.ran_in(), Some("default".into()));

    let moved = session
        .execute("USE system", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(moved.status, QueryStatus::Completed, "{moved:?}");
    // History has to name where a statement ran: this one ran in the database
    // it was leaving, and it left the session somewhere else.
    assert_eq!(session.ran_in(), Some("default".into()));
    assert_eq!(session.database, Some("system".into()));

    // A separate submission, and the readiness fence that may run between two
    // of them, both stay where the user put the session.
    assert!(session.confirm_existing_session().await);
    let after = session
        .execute(
            "SELECT throwIf(currentDatabase() != 'system')",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(after.status, QueryStatus::Completed, "{after:?}");
    assert_eq!(session.ran_in(), Some("system".into()));
}

/// What completion reads for unqualified names: the database the server says
/// the session is in after each statement, through a move, a refused move and
/// a fresh session.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_current_database_follows_confirmed_use() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    assert_eq!(session.current_database(), None);
    let id = || uuid::Uuid::new_v4().to_string();
    let opened = session.execute("SELECT 1", &id(), control()).await;
    assert_eq!(opened.status, QueryStatus::Completed, "{opened:?}");
    assert_eq!(session.current_database(), Some("default".into()));

    let moved = session.execute("USE system", &id(), control()).await;
    assert_eq!(moved.status, QueryStatus::Completed, "{moved:?}");
    assert_eq!(session.current_database(), Some("system".into()));

    let refused = session
        .execute("USE no_such_database_here", &id(), control())
        .await;
    assert_eq!(refused.status, QueryStatus::Failed, "{refused:?}");
    assert!(refused.reusable);
    assert_eq!(session.current_database(), Some("system".into()));

    // A string that merely mentions USE moves nothing, and says so.
    let mention = session
        .execute("SELECT 'USE default' AS text", &id(), control())
        .await;
    assert_eq!(mention.status, QueryStatus::Completed, "{mention:?}");
    assert_eq!(session.current_database(), Some("system".into()));

    // A new session starts where the profile says, not where the last one was.
    let mut fresh = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let reopened = fresh.execute("SELECT 1", &id(), control()).await;
    assert_eq!(reopened.status, QueryStatus::Completed, "{reopened:?}");
    assert_eq!(fresh.current_database(), Some("default".into()));
}

/// A profile pointing at a database that is not there fails when the session is
/// opened, before a statement can run against some other one by default.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_missing_profile_database_refuses_the_session() {
    let mut draft = live_draft();
    draft.database = "no_such_database_here".into();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let result = session
        .execute(
            "SELECT currentDatabase()",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Failed, "{result:?}");
    assert!(!result.reusable);
    assert_eq!(session.ran_in(), None);
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_cancel_timeout_and_reuse() {
    let mut draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let initial = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(initial.status, QueryStatus::Completed, "{initial:?}");
    let cancel = control();
    let signal = cancel.clone();
    let task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        signal.cancel();
    });
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            cancel,
        )
        .await;
    task.await.unwrap();
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(result.reusable, "{result:?}");
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    draft.query_timeout_seconds = 1;
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert!(
        matches!(result.status, QueryStatus::TimedOut | QueryStatus::Failed),
        "{result:?}"
    );
    assert!(result.message.len() < 1024);
}

#[tokio::test]
async fn verified_cancel_and_timeout_are_distinct_from_transport_failure() {
    for (code, status) in [(394, QueryStatus::Cancelled), (159, QueryStatus::TimedOut)] {
        let (draft, server) = fixture(
            response(
                "safe test exception",
                &format!("X-ClickHouse-Exception-Code: {code}\r\n"),
            )
            .replace("200 OK", "500 Internal Server Error"),
        )
        .await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        let error = adapter
            .request("SELECT 1", "fixture", true, true)
            .await
            .unwrap_err();
        assert_eq!(error.status, status);
        assert!(error.session_confirmed);
        server.await.unwrap();
    }
    let (draft, server) =
        fixture(response("bad framing", "").replace("Content-Length: 11", "Content-Length: 100"))
            .await;
    let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
    let error = adapter
        .request("SELECT 1", "fixture", true, true)
        .await
        .unwrap_err();
    assert!(!error.session_confirmed);
    server.await.unwrap();
}

#[test]
fn tagged_exception_is_rejected_across_every_chunk_boundary_even_if_rows_align() {
    let marker = b"\r\n__exception__\r\nabcdefghijklmnop\r\nCode: 1 DB::Exception";
    for split in 0..marker.len() {
        let mut scanner = ExceptionScanner::new("abcdefghijklmnop".into());
        let first = scanner.feed(&marker[..split]);
        if first.is_ok() {
            assert!(scanner.feed(&marker[split..]).is_err());
        }
    }
}
#[tokio::test]
async fn typed_stream_rejects_complete_http_late_exception_and_missing_tag() {
    for tag in ["X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n", ""] {
        let body="\u{1}\u{1}x\u{5}UInt8\u{1}\r\n__exception__\r\nabcdefghijklmnop\r\nCode: 1 DB::Exception";
        let headers = format!("X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n{tag}");
        let (draft, server) = fixture(response(body, &headers)).await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert!(adapter
            .request_data("SELECT 1", "fixture", true, false, Reply::Rows(&control()))
            .await
            .is_err());
        server.await.unwrap();
    }
}
#[tokio::test]
async fn a_session_asks_once_how_this_server_lets_its_results_be_read() {
    let tagged = "X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n";
    let refused = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Query-Id: fixture\r\nX-ClickHouse-Exception-Code: 241\r\n\r\n";
    for (probe, expected) in [
        (response("", tagged), Streaming::Tagged),
        (response("", ""), Streaming::Buffered),
        // Nothing was learned, so the reading that assumes least is taken
        // rather than the session being refused outright.
        (refused.to_string(), Streaming::Buffered),
    ] {
        let (draft, server) = fixture_many(vec![response("", ""), probe]).await;
        let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert_eq!(session.open_session().await.unwrap(), expected);
        let requests = server.await.unwrap();
        assert!(
            requests[0].contains("USE "),
            "the session is opened first: {}",
            requests[0]
        );
        assert!(
            requests[1].ends_with("SELECT 1"),
            "the probe must read nothing of the user's: {}",
            requests[1]
        );
    }
}

#[tokio::test]
async fn reconnect_establishes_clickhouse_without_submitting_editor_sql() {
    let (draft, server) = fixture_many(vec![response("", ""), response("", "")]).await;
    let manager = crate::queries::SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve_connection("sql-1", &profile, "", &query)
        .unwrap();
    let outcome = manager
        .run_connect(slot, control, query.clone(), async {
            Ok((draft, String::new(), None))
        })
        .await;
    assert_eq!(outcome.status, QueryStatus::Completed);
    assert!(outcome.session.connected);
    assert_eq!(outcome.session.transaction, Transaction::None);
    assert!(manager
        .result_store()
        .lock()
        .unwrap()
        .descriptor(&query)
        .is_err());
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].contains("USE "));
    assert!(requests[1].ends_with("SELECT 1"));
}

#[tokio::test]
async fn an_untagged_server_is_read_by_having_it_finish_the_query_first() {
    // One UInt8 column `x` holding 7, and no exception tag anywhere.
    let body = "\u{1}\u{1}x\u{5}UInt8\u{7}";
    let headers = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n";
    let (draft, server) = fixture(response(body, headers)).await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.streaming = Some(Streaming::Buffered);
    let c = control();
    let rows = session
        .request_data("SELECT x", "fixture", true, true, Reply::Rows(&c))
        .await
        .expect("an untagged body the server completed first is a readable result");
    assert_eq!(rows, 1);
    let value = c
        .results
        .lock()
        .unwrap()
        .viewport(&c.result_id, 0, 0, 1, 0, 1)
        .unwrap()
        .rows[0][0]
        .text
        .clone();
    assert_eq!(value, "7", "the row is decoded, not merely counted");
    let request = server.await.unwrap();
    let target = request
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap();
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
    assert!(
        url.query_pairs()
            .any(|(key, value)| key == "wait_end_of_query" && value == "1"),
        "reading without a tag is only safe once the server has finished: {target}"
    );
}

/// What the tag otherwise proves: that the body is the whole result and not
/// one the server stopped adding to. Untagged, the server's own count is the
/// only thing left to check it against.
#[tokio::test]
async fn an_untagged_body_must_carry_every_row_the_server_says_it_produced() {
    let row = "\u{1}\u{1}x\u{5}UInt8\u{7}";
    let format = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n";
    let summary = |rows: u32| format!("X-ClickHouse-Summary: {{\"result_rows\":\"{rows}\"}}\r\n");
    for (body, headers, whole) in [
        (row, format!("{format}{}", summary(1)), true),
        // One row short of what it claims, which framing alone cannot see.
        (row, format!("{format}{}", summary(2)), false),
        // No count to check against is not a failure; the HTTP status the
        // buffered reading rests on is untouched either way.
        (row, format.to_string(), true),
        // `result_rows` counts what the statement handled, so a response that
        // declares no row format — an INSERT — is not a body to check at all.
        ("", summary(1), true),
    ] {
        let (draft, server) = fixture(response(body, &headers)).await;
        let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
        session.streaming = Some(Streaming::Buffered);
        let read = session
            .request_data("SELECT x", "fixture", true, true, Reply::Rows(&control()))
            .await;
        assert_eq!(read.is_ok(), whole, "{headers:?} -> {read:?}");
        server.await.unwrap();
    }
}

#[tokio::test]
async fn only_a_session_told_this_server_tags_nothing_may_read_an_untagged_body() {
    let body = "\u{1}\u{1}x\u{5}UInt8\u{7}";
    let headers = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n";
    for streaming in [None, Some(Streaming::Tagged)] {
        let (draft, server) = fixture(response(body, headers)).await;
        let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
        session.streaming = streaming;
        let failure = session
            .request_data("SELECT x", "fixture", true, true, Reply::Rows(&control()))
            .await
            .expect_err("an untagged body is unreadable unless the server was asked");
        assert!(!failure.session_confirmed);
        server.await.unwrap();
    }
}

/// What the native run found: a session the server had already expired answers
/// with its code and no query id at all, and the identity check ran first and
/// threw that away. Identity still has to hold for a result, because a result
/// is what it guards.
#[tokio::test]
async fn an_error_is_read_for_its_code_while_a_result_still_proves_its_identity() {
    let expired = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Exception-Code: 372\r\n\r\n";
    let (draft, server) = fixture(expired.to_string()).await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let failure = session
        .request("SELECT 1", "fixture", true, true)
        .await
        .expect_err("an expired session is a failure");
    assert_eq!(failure.code, Some(372));
    assert!(failure.message.contains("expired"), "{}", failure.message);
    assert!(!failure.session_confirmed);
    server.await.unwrap();

    // A response that carries a result must still say which query it is for.
    let stranger = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Query-Id: someone-elses-query\r\n\r\n";
    let (draft, server) = fixture(stranger.to_string()).await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let failure = session
        .request("SELECT 1", "fixture", true, true)
        .await
        .expect_err("a result that names another query is not this one's");
    assert!(
        failure.message.contains("could not be verified"),
        "{}",
        failure.message
    );
    server.await.unwrap();
}

/// A statement the server rejects is not a session that broke. ClickHouse
/// answers a bad statement with its code and a complete body, which is a
/// request it finished and a session it released, so the tab stays connected
/// and the user fixes the SQL instead of reconnecting. Only the session band —
/// expired, locked, empty id, a timeout the server will not grant — and a
/// refusal the server named no code in still cost the session.
#[tokio::test]
async fn a_rejected_statement_keeps_the_session_and_only_a_session_refusal_ends_it() {
    for (code, survives) in [
        // No supertype for the comparison: the refusal a typo produces.
        (386, true),
        // Unknown table, and access denied.
        (60, true),
        (497, true),
        (372, false),
        (373, false),
        (374, false),
        (375, false),
    ] {
        let refused = format!("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Exception-Code: {code}\r\n\r\n");
        let (draft, server) = fixture(refused).await;
        let session = ClickHouseSession::connect(&draft, "").await.unwrap();
        let failure = session
            .request("SELECT 1", "fixture", true, true)
            .await
            .expect_err("a refusal is a failure whatever it costs");
        assert_eq!(failure.status, QueryStatus::Failed);
        assert_eq!(failure.code, Some(code));
        assert_eq!(
            failure.session_confirmed, survives,
            "code {code}: {}",
            failure.message
        );
        // Only a session that is actually gone asks the user to disconnect.
        assert_eq!(
            failure.message.contains("disconnect"),
            !survives,
            "code {code}: {}",
            failure.message
        );
        server.await.unwrap();
    }
    // A refusal the server named no code in proves nothing about the session.
    let (draft, server) = fixture(
        "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
    )
    .await;
    let session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let failure = session
        .request("SELECT 1", "fixture", true, true)
        .await
        .expect_err("an unnamed refusal is a failure");
    assert!(!failure.session_confirmed, "{}", failure.message);
    server.await.unwrap();
}

/// The same fact where the user sees it: a rejected statement leaves the
/// session reusable, which is what keeps the tab out of `Lost` and its banner
/// off the editor.
#[tokio::test]
async fn a_rejected_statement_leaves_the_session_reusable() {
    let refused = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Exception-Code: 386\r\n\r\n";
    let (draft, server) = fixture_many(vec![
        // `USE`, then the streaming probe, then the statement itself.
        response("", ""),
        response("", ""),
        refused.to_string(),
    ])
    .await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Failed, "{result:?}");
    assert!(result.reusable, "{result:?}");
    assert!(!result.message.contains("disconnect"), "{result:?}");
    server.await.unwrap();
}

/// The session's current database is what the server confirms after a
/// statement that may move it, and nothing is guessed from the text: a `USE`
/// that the server refused leaves it where it was, and a move that cannot be
/// read back leaves it unknown rather than at the last known name.
#[tokio::test]
async fn the_current_database_is_read_back_after_use_and_never_guessed() {
    let refused = |code: u32| {
        format!("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Exception-Code: {code}\r\n\r\n")
    };
    let hex = |name: &str| {
        format!(
            "{}\n",
            name.bytes().map(|b| format!("{b:02X}")).collect::<String>()
        )
    };
    for (statement, reply, readback, expected) in [
        // Moved, and the server says where.
        (
            "USE analytics",
            response("", ""),
            Some(response(&hex("analytics"), "")),
            Some("analytics"),
        ),
        // Refused: the server says the session stayed put.
        (
            "USE nowhere",
            refused(81),
            Some(response(&hex("default"), "")),
            Some("default"),
        ),
        // Moved, but where to could not be read back.
        ("USE analytics", response("", ""), Some(refused(159)), None),
        // Nothing that can move it: nothing is asked.
        ("SELECT 1", response("", ""), None, Some("default")),
    ] {
        let mut responses = vec![response("", ""), response("", ""), reply];
        responses.extend(readback.clone());
        let (mut draft, server) = fixture_many(responses).await;
        draft.database = "default".into();
        let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert_eq!(session.current_database(), None, "not open yet");
        let result = session
            .execute(statement, &uuid::Uuid::new_v4().to_string(), control())
            .await;
        assert!(result.reusable, "{statement}: {result:?}");
        assert_eq!(
            session.current_database().as_deref(),
            expected,
            "{statement}"
        );
        // History still names where the statement ran.
        assert_eq!(session.ran_in(), Some("default".into()), "{statement}");
        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 3 + usize::from(readback.is_some()));
        if readback.is_some() {
            assert!(requests[3].ends_with("SELECT hex(currentDatabase())"));
        }
    }
}

/// A server may cap how long an idle session lives. That is its answer, not a
/// refusal to work, so the session asks again for a value every cap admits.
#[tokio::test]
async fn a_lower_cap_on_an_idle_session_is_asked_again_rather_than_given_up_on() {
    let capped = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\nX-ClickHouse-Exception-Code: 374\r\n\r\n";
    let (draft, server) =
        fixture_many(vec![capped.to_string(), response("", ""), response("", "")]).await;
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session
        .open_session()
        .await
        .expect("a capped server still opens a session");
    assert_eq!(session.session_timeout, SESSION_TIMEOUT_FALLBACK);
    let asked = |request: &str| {
        let target = request
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .to_string();
        reqwest::Url::parse(&format!("http://localhost{target}"))
            .unwrap()
            .query_pairs()
            .find(|(key, _)| key == "session_timeout")
            .unwrap()
            .1
            .into_owned()
    };
    let requests = server.await.unwrap();
    assert_eq!(asked(&requests[0]), SESSION_TIMEOUT_WANTED.to_string());
    assert_eq!(
        asked(&requests[1]),
        SESSION_TIMEOUT_FALLBACK.to_string(),
        "the second ask is the one the cap admits"
    );
    assert_eq!(
        asked(&requests[2]),
        SESSION_TIMEOUT_FALLBACK.to_string(),
        "and every request after it keeps that value"
    );
}

/// The user's report, at the speed a test can run it: a session left idle past
/// what the server agreed to keep, and the next statement in it.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_an_expired_session_says_that_it_expired() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    session.session_timeout = 2;
    let first = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(first.status, QueryStatus::Completed, "{first:?}");
    tokio::time::sleep(Duration::from_secs(4)).await;
    let second = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(second.status, QueryStatus::Failed, "{second:?}");
    assert!(!second.reusable, "{second:?}");
    assert!(
        second.message.contains("expired"),
        "the cause is named rather than discarded: {}",
        second.message
    );
}

/// Both readings are real servers, so this pins the pairing rather than one
/// answer: 26.3 tags and takes the streamed path, a 24.x image tags nothing and
/// takes the buffered one. Either way the result must be whole, the session
/// reusable, and the user told exactly when the reading changed under them.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_reads_whole_results_from_a_server_that_tags_nothing() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let c = control();
    let result = session
        .execute(
            "SELECT number FROM numbers(3)",
            &uuid::Uuid::new_v4().to_string(),
            c.clone(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    assert!(
        result.reusable,
        "a whole result leaves the session usable: {result:?}"
    );
    assert_eq!(result.rows_seen, 3);
    let told = c.messages.lock().unwrap().items.iter().any(|m| {
        m.kind == crate::queries::model::MessageKind::Notice
            && m.text.contains("does not tag streamed exceptions")
    });
    assert_eq!(
        session.streaming == Some(Streaming::Buffered),
        told,
        "the buffered reading is the one the user is told about, and only it: {:?}",
        session.streaming
    );
}

/// Written to reproduce a defect the native run found — the second statement
/// of a session failing its query-id check — and kept because it does not: a
/// directly reached server runs statement after statement in one session, each
/// returning a whole result. What it does not cover is the route that fails,
/// which is the same server behind an SSH tunnel.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_consecutive_statements_each_return_a_whole_result() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let sql = "SELECT number, toString(number) AS s, number*2 AS d, \
               toDateTime64(number, 3) AS t FROM numbers(500)";
    for attempt in 0..3 {
        let result = session
            .execute(sql, &uuid::Uuid::new_v4().to_string(), control())
            .await;
        assert_eq!(
            result.status,
            QueryStatus::Completed,
            "attempt {attempt}: {result:?}"
        );
        assert_eq!(result.rows_seen, 500, "attempt {attempt}");
    }
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_exact_values_nested_types_and_client_limits() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let c = control();
    let result=session.execute("SELECT toUInt64('18446744073709551615') AS wide, toDecimal128('12345678901234567890.123456789',9) AS exact, CAST(NULL AS Nullable(String)) AS nil, toDateTime64('2026-09-11 00:01:02.123456789',9,'UTC') AS ts, [toInt64(-1),2] AS arr, map('x',toUInt64(7)) AS m, CAST('a' AS Enum8('a'=1,'b'=-1)) AS e",&uuid::Uuid::new_v4().to_string(),c.clone()).await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    {
        let mut store = c.results.lock().unwrap();
        let d = store.descriptor(&c.result_id).unwrap();
        assert_eq!(d.sets[0].columns[0].native_type, "UInt64");
        assert_eq!(d.sets[0].columns[3].native_type, "DateTime64(9, 'UTC')");
        let v = store.viewport(&c.result_id, 0, 0, 1, 0, 7).unwrap();
        assert_eq!(v.rows[0][0].text, "18446744073709551615");
        assert_eq!(v.rows[0][1].text, "12345678901234567890.123456789");
        assert!(v.rows[0][2].is_null);
        assert_eq!(v.rows[0][3].text, "2026-09-11 00:01:02.123456789");
        assert_eq!(
            v.rows[0][4].encoding,
            crate::queries::results::CellEncoding::Hex
        );
        assert_eq!(v.rows[0][4].text, "02ffffffffffffffff0200000000000000");
        assert_eq!(v.rows[0][6].text, "1");
    }
    let c = control();
    c.results
        .lock()
        .unwrap()
        .set_limits(super::super::results::ResultLimits {
            max_rows: 10,
            query_bytes: 1024 * 1024,
            global_bytes: 2 * 1024 * 1024,
        })
        .unwrap();
    let result = session
        .execute(
            "SELECT number FROM numbers(100000)",
            &uuid::Uuid::new_v4().to_string(),
            c.clone(),
        )
        .await;
    assert_eq!(result.status, QueryStatus::Truncated, "{result:?}");
    assert!(result.reusable, "{result:?}");
    assert_eq!(
        c.results
            .lock()
            .unwrap()
            .descriptor(&c.result_id)
            .unwrap()
            .rows_retained,
        10
    );
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
}

#[tokio::test]
async fn empty_typed_response_requires_tag_and_cannot_hide_explicit_format_or_missing_header() {
    for headers in ["", "X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\nX-ClickHouse-Format: Null\r\n", "X-ClickHouse-Exception-Tag: abcdefghijklmnop\r\nX-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\n"] {
  let(draft,server)=fixture(response("",headers)).await;let adapter=ClickHouseSession::connect(&draft,"").await.unwrap();assert!(adapter.request_data("SELECT 1","fixture",true,false,Reply::Rows(&control())).await.is_err());server.await.unwrap();
 }
}

#[tokio::test]
async fn late_cancel_requires_verified_tag_and_complete_http_body_for_reuse() {
    for (trailer, expected_status, confirmed) in [
        (
            "Code: 394. DB::Exception".to_string(),
            QueryStatus::Cancelled,
            true,
        ),
        (
            "Code: 159. DB::Exception".to_string(),
            QueryStatus::TimedOut,
            true,
        ),
        (
            "Code: 1. DB::Exception".to_string(),
            QueryStatus::Failed,
            false,
        ),
        (
            "noise Code: 394. DB::Exception".to_string(),
            QueryStatus::Failed,
            false,
        ),
        (
            "Code: 394garbage. DB::Exception".to_string(),
            QueryStatus::Failed,
            false,
        ),
        (
            format!("Code: 394. {}", "x".repeat(8192)),
            QueryStatus::Failed,
            false,
        ),
    ] {
        let body =
            format!("\u{1}\u{1}x\u{5}UInt8\u{1}\r\n__exception__\r\nabcdefghijklmnop\r\n{trailer}");
        let headers = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\nX-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n";
        let (draft, server) = fixture(response(&body, headers)).await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        let failure = adapter
            .request_data("SELECT 1", "fixture", true, true, Reply::Rows(&control()))
            .await
            .unwrap_err();
        assert_eq!(failure.status, expected_status);
        assert_eq!(failure.session_confirmed, confirmed);
        server.await.unwrap();
    }
    let body = "\u{1}\u{1}x\u{5}UInt8\u{1}\r\n__exception__\r\nabcdefghijklmnop\r\nCode: 394. DB::Exception";
    let headers = "X-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\nX-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n";
    let incomplete = response(body, headers).replace(
        &format!("Content-Length: {}", body.len()),
        &format!("Content-Length: {}", body.len() + 100),
    );
    let (draft, server) = fixture(incomplete).await;
    let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
    let failure = adapter
        .request_data("SELECT 1", "fixture", true, true, Reply::Rows(&control()))
        .await
        .unwrap_err();
    assert!(!failure.session_confirmed);
    server.await.unwrap();
}

#[tokio::test]
async fn limit_recovery_drains_output_while_synchronous_kill_waits() {
    async fn read_query_id(socket: &mut tokio::net::TcpStream) -> String {
        let mut request = Vec::new();
        loop {
            let mut bytes = [0; 4096];
            let n = socket.read(&mut bytes).await.unwrap();
            assert!(n > 0);
            request.extend_from_slice(&bytes[..n]);
            if let Some(end) = request.windows(4).position(|v| v == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
                let len = headers
                    .lines()
                    .find_map(|v| v.strip_prefix("content-length: "))
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                if request.len() >= end + 4 + len {
                    break;
                }
            }
        }
        let request = String::from_utf8(request).unwrap();
        let target = request
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
        url.query_pairs()
            .find(|(key, _)| key == "query_id")
            .unwrap()
            .1
            .to_string()
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let server = tokio::spawn(async move {
        let (mut query, _) = listener.accept().await.unwrap();
        let query_id = read_query_id(&mut query).await;
        let mut initial = b"\x01\x01x\x05UInt8".to_vec();
        initial.extend_from_slice(&[0; 64]);
        let trailer = b"\r\n__exception__\r\nabcdefghijklmnop\r\nCode: 394. DB::Exception";
        let bulk_bytes = 8 * 1024 * 1024;
        let headers = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nX-ClickHouse-Query-Id: {query_id}\r\nX-ClickHouse-Format: RowBinaryWithNamesAndTypes\r\nX-ClickHouse-Exception-Tag: abcdefghijklmnop\r\n\r\n", initial.len() + bulk_bytes + trailer.len());
        query.write_all(headers.as_bytes()).await.unwrap();
        query.write_all(&initial).await.unwrap();
        let (mut kill, _) = listener.accept().await.unwrap();
        let kill_id = read_query_id(&mut kill).await;
        // Model a synchronous KILL waiting for the original writer to finish.
        // More than the socket buffers prevents a false pass without draining.
        for _ in 0..32 {
            query.write_all(&vec![0; bulk_bytes / 32]).await.unwrap();
        }
        query.write_all(trailer).await.unwrap();
        query.shutdown().await.unwrap();
        kill.write_all(
            response("", "")
                .replace(
                    "X-ClickHouse-Query-Id: fixture",
                    &format!("X-ClickHouse-Query-Id: {kill_id}"),
                )
                .as_bytes(),
        )
        .await
        .unwrap();
    });
    let mut session = ClickHouseSession::connect(&draft, "").await.unwrap();
    session.established = true;
    let c = control();
    c.results
        .lock()
        .unwrap()
        .set_limits(super::super::results::ResultLimits {
            max_rows: 1,
            query_bytes: 1024 * 1024,
            global_bytes: 2 * 1024 * 1024,
        })
        .unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        session.execute("SELECT n", &uuid::Uuid::new_v4().to_string(), c),
    )
    .await
    .expect("KILL and response draining must progress together");
    assert_eq!(result.status, QueryStatus::Truncated);
    assert!(result.reusable, "{result:?}");
    server.await.unwrap();
}

#[tokio::test]
async fn readiness_fence_checks_same_existing_session_and_rejects_missing_locked_or_partial() {
    for (reply, expected) in [
        (response("", ""), true),
        (
            response("missing", "X-ClickHouse-Exception-Code: 372\r\n")
                .replace("200 OK", "500 Internal Server Error"),
            false,
        ),
        (
            response("locked", "X-ClickHouse-Exception-Code: 373\r\n")
                .replace("200 OK", "500 Internal Server Error"),
            false,
        ),
        (
            response("", "").replace("Content-Length: 0", "Content-Length: 1"),
            false,
        ),
    ] {
        let (draft, server) = fixture(reply).await;
        let adapter = ClickHouseSession::connect(&draft, "").await.unwrap();
        assert_eq!(adapter.confirm_existing_session().await, expected);
        let request = server.await.unwrap();
        let target = request
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let url = reqwest::Url::parse(&format!("http://localhost{target}")).unwrap();
        let pairs = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(pairs["session_id"], adapter.session_id);
        assert_eq!(pairs["session_check"], "1");
        assert_eq!(pairs["default_format"], "Null");
        assert_eq!(pairs["wait_end_of_query"], "1");
        assert!(request.ends_with("SELECT 1 FORMAT Null"));
    }
}

/// The defect the native run found, on the route it was found on: the same
/// server behind a bastion, reached in plaintext the way the reporting profile
/// reaches it. The first statement of a session has always worked; this is
/// about every one after it.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_ssh_every_statement_of_a_session_completes() {
    let mut draft = live_draft();
    draft.host = "ch".into();
    draft.port = 8123;
    draft.tls_mode = TlsMode::Disable;
    draft.ssh = Some(crate::ssh::live_tests::settings());
    let mut session = ClickHouseSession::connect_with_tunnel(
        &draft,
        "sonicdb-test-only",
        Some(crate::ssh::live_tests::lease().await),
    )
    .await
    .unwrap();
    for attempt in 0..3 {
        let result = session
            .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
            .await;
        assert_eq!(
            result.status,
            QueryStatus::Completed,
            "attempt {attempt}: {result:?}"
        );
    }
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_ssh_cancel_timeout_and_reuse() {
    let mut draft = live_draft();
    draft.host = "ch".into();
    draft.port = 8443;
    draft.tls_mode = TlsMode::VerifyFull;
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
    draft.ssh = Some(crate::ssh::live_tests::settings());
    let mut session = ClickHouseSession::connect_with_tunnel(
        &draft,
        "sonicdb-test-only",
        Some(crate::ssh::live_tests::lease().await),
    )
    .await
    .unwrap();
    let initial = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(initial.status, QueryStatus::Completed, "{initial:?}");
    let cancel = control();
    let signal = cancel.clone();
    let task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        signal.cancel();
    });
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            cancel,
        )
        .await;
    task.await.unwrap();
    assert_eq!(result.status, QueryStatus::Cancelled, "{result:?}");
    assert!(result.reusable, "{result:?}");
    let result = session
        .execute("SELECT 1", &uuid::Uuid::new_v4().to_string(), control())
        .await;
    assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
    draft.query_timeout_seconds = 1;
    let mut session = ClickHouseSession::connect_with_tunnel(
        &draft,
        "sonicdb-test-only",
        Some(crate::ssh::live_tests::lease().await),
    )
    .await
    .unwrap();
    let result = session
        .execute(
            "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        )
        .await;
    assert!(
        matches!(result.status, QueryStatus::TimedOut | QueryStatus::Failed),
        "{result:?}"
    );
    assert!(result.message.len() < 1024);
}

#[tokio::test]
#[ignore = "requires disposable bastion"]
async fn live_clickhouse_ssh_auth_and_first_channel_share_connect_budget() {
    use tokio::net::{TcpListener, TcpStream};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    let mut settings = crate::ssh::live_tests::settings();
    let bastion_port = settings.port;
    settings.port = proxy_port;
    let proxy = tokio::spawn(async move {
        let (mut downstream, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_millis(1200)).await;
        let mut upstream = TcpStream::connect(("127.0.0.1", bastion_port))
            .await
            .unwrap();
        let _ = tokio::io::copy_bidirectional(&mut downstream, &mut upstream).await;
    });
    let temp = tempfile::tempdir().unwrap();
    let known_hosts = temp.path().join("known_hosts");
    let recorded =
        std::fs::read_to_string(std::env::var("SONICDB_TEST_SSH_KNOWN_HOSTS").unwrap()).unwrap();
    std::fs::write(
        &known_hosts,
        recorded.replace(
            &format!("[127.0.0.1]:{bastion_port}"),
            &format!("[127.0.0.1]:{proxy_port}"),
        ),
    )
    .unwrap();
    let mut draft = live_draft();
    // An unused address on the harness-owned /24: SYN cannot complete, so the
    // first remote channel consumes whatever remains after SSH authentication.
    let address = std::env::var("SONICDB_TEST_CH_IP").unwrap();
    draft.host = format!("{}.254", address.rsplit_once('.').unwrap().0);
    draft.port = 8123;
    draft.connect_timeout_seconds = 2;
    draft.query_timeout_seconds = 5;
    draft.ssh = Some(settings.clone());
    let profile = uuid::Uuid::new_v4().to_string();
    let request = crate::ssh::TunnelRequest {
        manager: crate::ssh::SshManager::with_known_hosts(known_hosts),
        profile: profile.clone(),
        settings,
        passphrase: None,
        budget: Duration::from_secs(2),
    };
    let manager = crate::queries::SessionManager::default();
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("deadline", &profile, "", &query, "SELECT 1")
        .unwrap();
    let started = std::time::Instant::now();
    let outcome = tokio::time::timeout(
        Duration::from_secs(8),
        manager.run(slot, control, query, "SELECT 1".into(), async {
            Ok((draft, "sonicdb-test-only".into(), Some(request)))
        }),
    )
    .await;
    let elapsed = started.elapsed();
    proxy.abort();
    let outcome = outcome.unwrap();
    assert_eq!(outcome.status, QueryStatus::Failed, "{}", outcome.message);
    assert!(
        elapsed < Duration::from_millis(2800),
        "SSH auth plus first channel exceeded the one 2s budget: {elapsed:?}; {}",
        outcome.message
    );
}

// The harness publishes ClickHouse's plaintext port and keeps HTTPS reachable
// only through the bastion, so the like-for-like pair is HTTP on both routes:
// that isolates the tunnel from TLS. The verified HTTPS route is measured too,
// because it is the one a user would actually configure.
#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_tunnel_latency_against_direct() {
    use crate::ssh::live_tests as bastion;
    let Some(rounds) = bastion::latency_rounds() else {
        return;
    };
    let direct = live_draft();
    let mut tunnelled = live_draft();
    tunnelled.host = "ch".into();
    tunnelled.port = 8123;
    tunnelled.ssh = Some(bastion::settings());
    let mut secured = tunnelled.clone();
    secured.port = 8443;
    secured.tls_mode = TlsMode::VerifyFull;
    secured.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());

    let mut connect_direct = Vec::new();
    let mut connect_cold = Vec::new();
    let mut connect_warm = Vec::new();
    let mut connect_secured = Vec::new();
    let warm = bastion::manager();
    let profile = uuid::Uuid::new_v4().to_string();
    drop(bastion::lease_on(&warm, &profile).await);
    for _ in 0..rounds {
        let (session, elapsed) =
            bastion::timed(ClickHouseSession::connect(&direct, "sonicdb-test-only")).await;
        drop(session.unwrap());
        connect_direct.push(elapsed);

        let cold = bastion::manager();
        let cold_profile = uuid::Uuid::new_v4().to_string();
        let (session, elapsed) = bastion::timed(async {
            let lease = bastion::lease_on(&cold, &cold_profile).await;
            ClickHouseSession::connect_with_tunnel(&tunnelled, "sonicdb-test-only", Some(lease))
                .await
        })
        .await;
        drop(session.unwrap());
        connect_cold.push(elapsed);

        for (draft, samples) in [
            (&tunnelled, &mut connect_warm),
            (&secured, &mut connect_secured),
        ] {
            let (session, elapsed) = bastion::timed(async {
                let lease = bastion::lease_on(&warm, &profile).await;
                ClickHouseSession::connect_with_tunnel(draft, "sonicdb-test-only", Some(lease))
                    .await
            })
            .await;
            drop(session.unwrap());
            samples.push(elapsed);
        }
    }

    let mut query_direct = Vec::new();
    let mut query_tunnel = Vec::new();
    let mut query_secured = Vec::new();
    let mut session = ClickHouseSession::connect(&direct, "sonicdb-test-only")
        .await
        .unwrap();
    for _ in 0..rounds {
        let (result, elapsed) = bastion::timed(session.execute(
            "SELECT 1",
            &uuid::Uuid::new_v4().to_string(),
            control(),
        ))
        .await;
        assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
        query_direct.push(elapsed);
    }
    for (draft, samples) in [
        (&tunnelled, &mut query_tunnel),
        (&secured, &mut query_secured),
    ] {
        let lease = bastion::lease_on(&warm, &profile).await;
        let mut session =
            ClickHouseSession::connect_with_tunnel(draft, "sonicdb-test-only", Some(lease))
                .await
                .unwrap();
        for _ in 0..rounds {
            let (result, elapsed) = bastion::timed(session.execute(
                "SELECT 1",
                &uuid::Uuid::new_v4().to_string(),
                control(),
            ))
            .await;
            assert_eq!(result.status, QueryStatus::Completed, "{result:?}");
            samples.push(elapsed);
        }
    }

    bastion::report(
        "clickhouse",
        serde_json::json!({
            "engine": "clickhouse",
            "rounds": rounds,
            "route": {
                "direct": "127.0.0.1:published, plaintext",
                "tunnel": "ch:8123 through the bastion, plaintext",
                "tunnel_tls": "ch:8443 through the bastion, TLS verify-full",
            },
            "connect_ms": {
                "direct": bastion::timings(&mut connect_direct),
                "tunnel_cold": bastion::timings(&mut connect_cold),
                "tunnel_warm": bastion::timings(&mut connect_warm),
                "tunnel_warm_tls": bastion::timings(&mut connect_secured),
            },
            "query_ms": {
                "direct": bastion::timings(&mut query_direct),
                "tunnel": bastion::timings(&mut query_tunnel),
                "tunnel_tls": bastion::timings(&mut query_secured),
            },
        }),
    );
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse SONICDB_TEST_CH_PORT"]
async fn live_csv_import_options_clickhouse() {
    use crate::queries::csv_import::{fingerprint, stage_clickhouse_csv};
    let mut session = ClickHouseSession::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let table = format!("csv_import_{}", uuid::Uuid::new_v4().simple());
    let id = || uuid::Uuid::new_v4().to_string();
    let create = session
        .execute(
            &format!(
                "CREATE TABLE default.{table} (id UInt32, note Nullable(String)) ENGINE=Memory"
            ),
            &id(),
            control(),
        )
        .await;
    assert_eq!(create.status, QueryStatus::Completed, "{create:?}");
    let source = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(source.path(), b"1;NA\n2;\"NA\"\n3;\\N\n4;\n").unwrap();
    let options = serde_json::from_value(serde_json::json!({
        "delimiter":"semicolon","hasHeader":false,"nullToken":"NA"
    }))
    .unwrap();
    let job = Arc::default();
    let csv = stage_clickhouse_csv(
        source.path(),
        &fingerprint(source.path()).unwrap(),
        "default",
        &table,
        &[Some("id".into()), Some("note".into())],
        &options,
        &job,
    )
    .unwrap();
    assert_eq!(
        session
            .import_csv(csv, "default", &table, &job)
            .await
            .unwrap(),
        4
    );
    let verify = session.execute(&format!("SELECT throwIf(count() != 4 OR countIf(id=1 AND isNull(note)) != 1 OR countIf(id=2 AND note='NA') != 1 OR countIf(id=3 AND hex(note)='5C4E') != 1 OR countIf(id=4 AND note='') != 1) FROM default.{table}"), &id(), control()).await;
    let cleanup = session
        .execute(&format!("DROP TABLE default.{table}"), &id(), control())
        .await;
    assert_eq!(cleanup.status, QueryStatus::Completed, "{cleanup:?}");
    assert_eq!(verify.status, QueryStatus::Completed, "{verify:?}");
}

#[tokio::test]
#[ignore = "requires disposable ClickHouse SONICDB_TEST_CH_PORT"]
async fn live_csv_import_cancel_clickhouse_stops_an_active_insert() {
    use crate::queries::csv_import::{fingerprint, stage_clickhouse_csv};
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let table = format!("csv_cancel_{}", uuid::Uuid::new_v4().simple());
    let create = session.execute(
        &format!("CREATE TABLE default.{table} (id UInt32, delay UInt8 MATERIALIZED sleepEachRow(0.1)) ENGINE=Memory"),
        &uuid::Uuid::new_v4().to_string(), control(),
    ).await;
    assert_eq!(create.status, QueryStatus::Completed, "{create:?}");
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), format!("id\n{}", "1\n".repeat(24))).unwrap();
    let job = Arc::default();
    let csv = stage_clickhouse_csv(
        file.path(),
        &fingerprint(file.path()).unwrap(),
        "default",
        &table,
        &[Some("id".into())],
        &Default::default(),
        &job,
    )
    .unwrap();
    let writer = {
        let job = job.clone();
        let table = table.clone();
        tokio::spawn(async move { session.import_csv(csv, "default", &table, &job).await })
    };
    // Observe the server-side INSERT before cancelling so this exercises KILL QUERY.
    let observer = reqwest::Client::new();
    let endpoint = format!("http://127.0.0.1:{}", draft.port);
    let active = || async {
        observer.post(&endpoint).basic_auth("sonicdb", Some("sonicdb-test-only"))
            .body(format!("SELECT count() FROM system.processes WHERE startsWith(query, 'INSERT INTO') AND position(query, '{table}') > 0"))
            .send().await.unwrap().error_for_status().unwrap().text().await.unwrap().trim() != "0"
    };
    tokio::time::timeout(Duration::from_secs(8), async {
        while !active().await {
            assert!(
                !writer.is_finished(),
                "The INSERT ended before the cancellation check."
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    job.cancel();
    let error = tokio::time::timeout(Duration::from_secs(8), writer)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(error.contains("CSV import cancelled."), "{error}");
    assert!(!active().await, "The cancelled INSERT is still running");
    observer
        .post(endpoint)
        .basic_auth("sonicdb", Some("sonicdb-test-only"))
        .body(format!("DROP TABLE default.{table}"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
}
