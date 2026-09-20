use super::*;
// The production path no longer names TlsMode, so the fixtures that point at a
// plaintext listener import it here rather than through `super::*`.
use crate::connections::model::TlsMode;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn fixture(response: String) -> (ConnectionDraft, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    let task = tokio::spawn(async move {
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
        socket.write_all(response.as_bytes()).await.unwrap();
        String::from_utf8(request).unwrap()
    });
    (draft, task)
}
fn response(body: &str, extra: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nX-ClickHouse-Query-Id: fixture\r\n{extra}\r\n{body}",body.len())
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
    assert_eq!(pairs["param_nimbledb_database"], "db & query=bad");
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
        },
    ))))
}
fn live_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = crate::connections::model::Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("NIMBLEDB_TEST_CH_PORT")
        .expect("disposable CH port")
        .parse()
        .unwrap();
    draft.tls_mode = TlsMode::Disable;
    draft.username = "nimbledb".into();
    draft.database = "default".into();
    draft
}
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_session_state_and_expiration_detection() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
    let mut separate = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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

/// A profile pointing at a database that is not there fails when the session is
/// opened, before a statement can run against some other one by default.
#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_missing_profile_database_refuses_the_session() {
    let mut draft = live_draft();
    draft.database = "no_such_database_here".into();
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_exact_values_nested_types_and_client_limits() {
    let draft = live_draft();
    let mut session = ClickHouseSession::connect(&draft, "nimbledb-test-only")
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
        assert!(v.rows[0][3]
            .text
            .ends_with(".123456789 seconds since Unix epoch"));
        assert_eq!(v.rows[0][4].encoding, "hex");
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

#[tokio::test]
#[ignore = "requires disposable ClickHouse"]
async fn live_clickhouse_ssh_cancel_timeout_and_reuse() {
    let mut draft = live_draft();
    draft.host = "ch".into();
    draft.port = 8443;
    draft.tls_mode = TlsMode::VerifyFull;
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("NIMBLEDB_TEST_CA").unwrap()).unwrap());
    draft.ssh = Some(crate::ssh::live_tests::settings());
    let mut session = ClickHouseSession::connect_with_tunnel(
        &draft,
        "nimbledb-test-only",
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
        "nimbledb-test-only",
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
        std::fs::read_to_string(std::env::var("NIMBLEDB_TEST_SSH_KNOWN_HOSTS").unwrap()).unwrap();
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
    let address = std::env::var("NIMBLEDB_TEST_CH_IP").unwrap();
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
            Ok((draft, "nimbledb-test-only".into(), Some(request)))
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
        Some(std::fs::read_to_string(std::env::var("NIMBLEDB_TEST_CA").unwrap()).unwrap());

    let mut connect_direct = Vec::new();
    let mut connect_cold = Vec::new();
    let mut connect_warm = Vec::new();
    let mut connect_secured = Vec::new();
    let warm = bastion::manager();
    let profile = uuid::Uuid::new_v4().to_string();
    drop(bastion::lease_on(&warm, &profile).await);
    for _ in 0..rounds {
        let (session, elapsed) =
            bastion::timed(ClickHouseSession::connect(&direct, "nimbledb-test-only")).await;
        drop(session.unwrap());
        connect_direct.push(elapsed);

        let cold = bastion::manager();
        let cold_profile = uuid::Uuid::new_v4().to_string();
        let (session, elapsed) = bastion::timed(async {
            let lease = bastion::lease_on(&cold, &cold_profile).await;
            ClickHouseSession::connect_with_tunnel(&tunnelled, "nimbledb-test-only", Some(lease))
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
                ClickHouseSession::connect_with_tunnel(draft, "nimbledb-test-only", Some(lease))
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
    let mut session = ClickHouseSession::connect(&direct, "nimbledb-test-only")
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
            ClickHouseSession::connect_with_tunnel(draft, "nimbledb-test-only", Some(lease))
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
