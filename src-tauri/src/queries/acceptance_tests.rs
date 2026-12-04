//! Real adapter -> SessionManager -> viewport/release acceptance. No Tauri/WebView claims.
use super::*;
use crate::connections::model::TlsMode;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, BufWriter, Write};

fn draft(engine: Engine) -> ConnectionDraft {
    let mut d = crate::connections::model::example();
    let variable = if engine == Engine::PostgreSql {
        "SONICDB_TEST_PG_PORT"
    } else {
        "SONICDB_TEST_CH_PORT"
    };
    d.port = std::env::var(variable)
        .expect("run scripts/test-results-live.sh")
        .parse()
        .unwrap();
    d.id = Some(uuid::Uuid::new_v4().to_string());
    d.host = "127.0.0.1".into();
    d.database = if engine == Engine::PostgreSql {
        "sonicdb"
    } else {
        "default"
    }
    .into();
    d.engine = engine;
    d.username = "sonicdb".into();
    d.tls_mode = TlsMode::Disable;
    d.query_timeout_seconds = 60;
    d
}
async fn execute(manager: &SessionManager, draft: &ConnectionDraft, sql: &str) -> QueryOutcome {
    let id = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager
        .reserve("acceptance", draft.id.as_deref().unwrap(), "", &id, sql)
        .unwrap();
    manager
        .run(slot, control, id, sql.into(), async {
            Ok((draft.clone(), "sonicdb-test-only".into(), None))
        })
        .await
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and ClickHouse SONICDB_TEST_*_PORT"]
async fn acceptance_read_only_connection_reads_but_cannot_write() {
    for engine in [Engine::PostgreSql, Engine::ClickHouse] {
        let mut source = draft(engine.clone());
        source.read_only = true;
        let manager = SessionManager::default();
        let read = execute(&manager, &source, "SELECT 1").await;
        assert_eq!(
            read.status,
            QueryStatus::Completed,
            "{engine:?}: {}",
            read.message
        );
        let write = if engine == Engine::PostgreSql {
            "CREATE TABLE sonicdb_read_only_probe (id integer)"
        } else {
            "CREATE TABLE sonicdb_read_only_probe (id Int32) ENGINE = Memory"
        };
        let denied = execute(&manager, &source, write).await;
        assert_eq!(denied.status, QueryStatus::Failed, "{engine:?}");
        if engine == Engine::PostgreSql {
            let hidden_write = execute(
                &manager,
                &source,
                "SELECT 1 INTO TEMP TABLE sonicdb_read_only_probe",
            )
            .await;
            assert_eq!(hidden_write.status, QueryStatus::Failed);
        }
    }
}
fn release(manager: &SessionManager, result: &results::ResultDescriptor, baseline: usize) -> f64 {
    // Time the synchronous retirement. The command reclaims packed rows separately.
    let started = Instant::now();
    let retired = manager
        .results
        .lock()
        .unwrap()
        .release(&result.result_id)
        .unwrap();
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;
    let store = manager.results.lock().unwrap();
    assert_eq!(
        store.total_bytes(),
        baseline,
        "released buffers leaked retained accounting"
    );
    assert!(store.descriptor(&result.result_id).is_err());
    drop(store);
    drop(retired);
    elapsed
}

async fn full_csv(engine: Engine, sql: &str) -> (u64, tempfile::NamedTempFile) {
    let mut source = draft(engine.clone());
    source.query_timeout_seconds = 3600;
    let progress = Arc::new(super::full_export::Progress::default());
    let mut file = tempfile::NamedTempFile::new().unwrap();
    let rows = {
        let mut writer = BufWriter::new(file.as_file_mut());
        let mut sink = super::full_export::CsvSink::new(&mut writer, progress);
        let rows = match engine {
            Engine::PostgreSql | Engine::Redshift => {
                let session =
                    postgres::PostgresSession::connect(&source, "sonicdb-test-only", None)
                        .await
                        .unwrap();
                session
                    .export_csv(
                        postgres::ExportQuery::prepare(sql, &engine).unwrap(),
                        &mut sink,
                    )
                    .await
                    .unwrap()
            }
            Engine::ClickHouse => {
                let session = clickhouse::ClickHouseSession::connect(&source, "sonicdb-test-only")
                    .await
                    .unwrap();
                session
                    .export_csv(sql, &uuid::Uuid::new_v4().to_string(), &mut sink)
                    .await
                    .unwrap()
            }
        };
        writer.flush().unwrap();
        rows
    };
    (rows, file)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and ClickHouse SONICDB_TEST_*_PORT"]
async fn acceptance_full_query_export_writes_one_million_rows_per_engine() {
    for engine in [Engine::PostgreSql, Engine::ClickHouse] {
        let sql = if engine == Engine::PostgreSql {
            "SELECT n FROM generate_series(1, 1000000) AS n;"
        } else {
            "SELECT number + 1 AS n FROM numbers(1000000)"
        };
        let (rows, file) = full_csv(engine.clone(), sql).await;
        assert_eq!(rows, 1_000_000, "{engine:?}");
        let mut lines = BufReader::new(file.reopen().unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap().trim_matches('"'), "n");
        assert_eq!(lines.next().unwrap().unwrap().trim_matches('"'), "1");
        assert_eq!(lines.count(), 999_999, "{engine:?}");
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and ClickHouse SONICDB_TEST_*_PORT"]
async fn acceptance_full_query_export_exceeds_the_64_mib_result_budget() {
    for engine in [Engine::PostgreSql, Engine::ClickHouse] {
        let sql = if engine == Engine::PostgreSql {
            "SELECT repeat('x', 1024) AS payload FROM generate_series(1, 70000)"
        } else {
            "SELECT repeat('x', 1024) AS payload FROM numbers(70000)"
        };
        let (rows, file) = full_csv(engine.clone(), sql).await;
        assert_eq!(rows, 70_000, "{engine:?}");
        assert!(
            file.as_file().metadata().unwrap().len() > 64 * 1024 * 1024,
            "{engine:?}"
        );
    }
}

// Missing adapter cancellation, disabled row/byte bounds, unbounded IPC previews or
// forgotten ResultStore release must each fail this real database acceptance.
async fn acceptance(engine: Engine, name: &str) {
    let draft = draft(engine.clone());
    let manager = SessionManager::default();
    let baseline = manager.results.lock().unwrap().total_bytes();
    let mut samples = Vec::new();
    let mut reuse_failures = Vec::new();
    // Repeat all scales to catch accounting accumulation on the same reusable session.
    for repetition in 0..3 {
        for candidates in [100usize, 100_000, 1_000_000] {
            let sql = if engine == Engine::PostgreSql {
                format!("SELECT n::bigint AS n, repeat('x', 32) AS payload FROM generate_series(1, {candidates}) AS n")
            } else {
                format!(
                    "SELECT number + 1 AS n, repeat('x', 32) AS payload FROM numbers({candidates})"
                )
            };
            let started = Instant::now();
            let outcome = execute(&manager, &draft, &sql).await;
            let query_ms = started.elapsed().as_secs_f64() * 1000.0;
            if candidates == 100 {
                assert_eq!(outcome.status, QueryStatus::Completed);
            } else {
                assert_eq!(outcome.status, QueryStatus::Truncated);
            }
            if !outcome.session.connected {
                reuse_failures.push(format!("narrow {candidates} repetition {repetition}"));
            }
            assert_eq!(outcome.session.activity, Activity::Idle);
            assert_eq!(outcome.result.rows_retained, candidates.min(100_000));
            assert!(outcome.result.retained_bytes <= 64 * 1024 * 1024);
            let mut viewport_ms = Vec::new();
            let mut maximum_ipc_bytes = 0;
            for start in [
                0,
                outcome.result.rows_retained / 2,
                outcome.result.rows_retained.saturating_sub(200),
            ] {
                let started = Instant::now();
                let mut store = manager.results.lock().unwrap();
                let view = store
                    .viewport(&outcome.query_id, 0, start, 200, 0, 2)
                    .unwrap();
                assert_eq!(view.rows[0][0].text, (start + 1).to_string());
                assert!(view.rows.len() <= 200);
                assert!(view
                    .rows
                    .iter()
                    .all(|row| row.len() == 2 && row[1].text == "x".repeat(32)));
                let encoded = serde_json::to_vec(&view).unwrap().len();
                assert!(
                    encoded <= 2 * 1024 * 1024,
                    "encoded viewport exceeds IPC safety envelope"
                );
                maximum_ipc_bytes = maximum_ipc_bytes.max(encoded);
                viewport_ms.push(started.elapsed().as_secs_f64() * 1000.0);
                assert!(store.viewport(&outcome.query_id, 0, 0, 201, 0, 2).is_err());
            }
            let cleanup_ms = release(&manager, &outcome.result, baseline);
            samples.push(json!({
                "fixture":"narrow-generated-v1",
                "repetition":repetition,
                "candidateRows":candidates,
                "sessionReusable":outcome.session.connected,
                "rowsRetained":outcome.result.rows_retained,
                "retainedBytes":outcome.result.retained_bytes,
                "queryCompletionMs":query_ms,
                "viewportEncodeMs":viewport_ms,
                "maxViewportEncodedBytes":maximum_ipc_bytes,
                "releaseMs":cleanup_ms,
                "retainedBytesAfterRelease":baseline
            }));
            if !outcome.session.connected {
                manager.close_all().await.unwrap();
            }
        }
    }
    let wide_sql = if engine == Engine::PostgreSql {
        "SELECT repeat('x', 524288) FROM generate_series(1, 256)"
    } else {
        "SELECT repeat('x', 524288) FROM numbers(256) SETTINGS max_block_size=1"
    };
    let wide = execute(&manager, &draft, wide_sql).await;
    assert_eq!(
        wide.status,
        QueryStatus::Truncated,
        "wide fixture: {}",
        wide.message
    );
    if !wide.session.connected {
        reuse_failures.push("wide byte cap".into());
    }
    assert!(wide.result.rows_retained > 0 && wide.result.rows_retained < 128);
    assert!(wide.result.retained_bytes <= 64 * 1024 * 1024);
    assert!(wide.result.limit_reason.is_some());
    let wide_ipc = {
        let mut store = manager.results.lock().unwrap();
        let view = store.viewport(&wide.query_id, 0, 0, 200, 0, 1).unwrap();
        assert!(view
            .rows
            .iter()
            .all(|row| row[0].truncated && row[0].text.len() <= 1024));
        serde_json::to_vec(&view).unwrap().len()
    };
    assert!(wide_ipc <= 2 * 1024 * 1024);
    let wide_cleanup = release(&manager, &wide.result, baseline);
    if !wide.session.connected {
        manager.close_all().await.unwrap();
    }
    let warmup = execute(&manager, &draft, "SELECT 1").await;
    assert_eq!(warmup.status, QueryStatus::Completed);
    release(&manager, &warmup.result, baseline);
    let cancellation = cancellation(&manager, &draft).await;
    // Keep the previous handle until the frontend adopts the new result, then
    // release it explicitly. Pinned result tabs may still need the old handle.
    let previous = execute(&manager, &draft, "SELECT 1").await;
    assert_eq!(previous.status, QueryStatus::Completed);
    assert!(manager.results.lock().unwrap().total_bytes() > baseline);
    let retained = execute(&manager, &draft, "SELECT 2").await;
    assert_eq!(retained.status, QueryStatus::Completed);
    {
        let store = manager.results.lock().unwrap();
        assert_eq!(
            store.descriptor(&previous.query_id).unwrap().sets[0].row_count,
            1
        );
        assert_eq!(
            store.total_bytes(),
            previous.result.retained_bytes + retained.result.retained_bytes
        );
    }
    release(&manager, &previous.result, retained.result.retained_bytes);
    let retained_before_close = {
        let store = manager.results.lock().unwrap();
        assert!(store.descriptor(&previous.query_id).is_err());
        assert_eq!(store.total_bytes(), retained.result.retained_bytes);
        assert!(store.total_bytes() > baseline);
        store.total_bytes()
    };
    // Close a genuinely retained result, independently of the explicit-release path.
    let close_started = Instant::now();
    manager.close_all().await.unwrap();
    let close_ms = close_started.elapsed().as_secs_f64() * 1000.0;
    assert!(manager
        .results
        .lock()
        .unwrap()
        .descriptor(&retained.query_id)
        .is_err());
    assert!(manager.sessions.lock().unwrap().is_empty());
    assert_eq!(manager.results.lock().unwrap().total_bytes(), baseline);
    let report = json!({
        "schemaVersion":1,
        "accepted":reuse_failures.is_empty(),
        "engine":name,
        "scope":"Rust test process; real DB adapters and SessionManager; excludes Tauri IPC, WebView and app footprint",
        "platform":std::env::consts::OS,
        "architecture":std::env::consts::ARCH,
        "profile":if cfg!(debug_assertions) {"debug"} else {"release"},
        "samples":samples,
        "reuseFailures":reuse_failures,
        "wideFixture":{"candidateRows":256,
        "cellBytes":524288,
        "sessionReusable":wide.session.connected,
        "rowsRetained":wide.result.rows_retained,
        "retainedBytes":wide.result.retained_bytes,
        "encodedViewportBytes":wide_ipc,
        "releaseMs":wide_cleanup},
        "cancellation":cancellation,
        "closeSessionMs":close_ms,
        "retainedBytesBeforeClose":retained_before_close,
        "previousResultRetainedUntilRelease":true,
        "retainedBytesAfterClose":baseline,
        "sessionsAfterClose":0
    });
    if let Ok(directory) = std::env::var("SONICDB_ACCEPTANCE_OUTPUT") {
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            std::path::Path::new(&directory).join(format!("{name}.json")),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
    }
    println!(
        "SONICDB_ACCEPTANCE {}",
        serde_json::to_string(&report).unwrap()
    );
    assert!(
        reuse_failures.is_empty(),
        "sessions were not reusable: {reuse_failures:?}"
    );
}

async fn cancellation(manager: &SessionManager, draft: &ConnectionDraft) -> Value {
    let query_id = uuid::Uuid::new_v4().to_string();
    let marker = format!("sonicdb_acceptance_{}", query_id.replace('-', ""));
    let sql = if draft.engine == Engine::PostgreSql {
        format!("SELECT pg_sleep(30) /* {marker} */")
    } else {
        format!(
            "SELECT sleepEachRow(0.1) FROM numbers(300) SETTINGS max_block_size=1 /* {marker} */"
        )
    };
    let (slot, control, _) = manager
        .reserve(
            "acceptance",
            draft.id.as_deref().unwrap(),
            "",
            &query_id,
            &sql,
        )
        .unwrap();
    let worker_manager = manager.clone();
    let worker_draft = draft.clone();
    let worker_id = query_id.clone();
    let worker = tokio::spawn(async move {
        worker_manager
            .run(slot, control, worker_id, sql, async {
                Ok((worker_draft, "sonicdb-test-only".into(), None))
            })
            .await
    });
    // Observe the actual running statement independently; a sleep alone could
    // cancel before execution and falsely claim server cancellation coverage.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !active(draft, &marker, &query_id).await {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("long query never observed in server activity within 10 seconds");
    let start = Instant::now();
    manager.cancel("acceptance", &query_id).unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(12), worker)
        .await
        .unwrap()
        .unwrap();
    let ready_ms = start.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(outcome.status, QueryStatus::Cancelled);
    assert!(outcome.session.connected);
    assert_eq!(outcome.session.activity, Activity::Idle);
    assert!(
        !active(draft, &marker, &query_id).await,
        "cancelled query remains active server-side"
    );
    release(manager, &outcome.result, 0);
    let reuse = execute(manager, draft, "SELECT 1").await;
    assert_eq!(reuse.status, QueryStatus::Completed);
    assert!(reuse.session.connected);
    release(manager, &reuse.result, 0);
    json!({"observedActiveBeforeCancel":true,"observedInactiveAfterCancel":true,"cancelToReusableSessionMs":ready_ms,"reuseQueryCompleted":true})
}
async fn active(draft: &ConnectionDraft, marker: &str, query_id: &str) -> bool {
    tokio::time::timeout(
        Duration::from_secs(5),
        active_probe(draft, marker, query_id),
    )
    .await
    .expect("server activity observation exceeded 5 seconds")
}
async fn active_probe(draft: &ConnectionDraft, marker: &str, query_id: &str) -> bool {
    if draft.engine == Engine::PostgreSql {
        let (client, connection) = tokio_postgres::Config::new()
            .host("127.0.0.1")
            .port(draft.port)
            .user("sonicdb")
            .password("sonicdb-test-only")
            .dbname("sonicdb")
            .connect(tokio_postgres::NoTls)
            .await
            .unwrap();
        let driver = tokio::spawn(connection);
        let row = client.query_one("SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND position($1 in query) > 0", &[&marker]).await.unwrap();
        let found = row.get::<_, i64>(0) > 0;
        drop(client);
        driver.await.unwrap().unwrap();
        found
    } else {
        let body = reqwest::Client::new()
            .post(format!("http://127.0.0.1:{}/", draft.port))
            .header("X-ClickHouse-User", "sonicdb")
            .header("X-ClickHouse-Key", "sonicdb-test-only")
            .body(format!(
                "SELECT count() FROM system.processes WHERE query_id = '{query_id}' FORMAT TSV"
            ))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        body.trim() == "1"
    }
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL; scripts/test-results-live.sh"]
async fn acceptance_postgres_bounded_results() {
    acceptance(Engine::PostgreSql, "postgres").await;
}
#[tokio::test]
#[ignore = "requires disposable ClickHouse; scripts/test-results-live.sh"]
async fn acceptance_clickhouse_bounded_results() {
    acceptance(Engine::ClickHouse, "clickhouse").await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and ClickHouse SONICDB_TEST_*_PORT"]
async fn acceptance_full_export_formats_roundtrip_exact_values() {
    use super::full_export::{
        formats::{ExportFormat, FormatSink, Target},
        ExportSink,
    };
    for engine in [Engine::PostgreSql, Engine::ClickHouse] {
        let source = draft(engine.clone());
        let sql = if engine == Engine::PostgreSql {
            r#"SELECT 9007199254740993::bigint AS id, 1234567890.123456789::numeric AS amount, E'O''Brien\n\\N'::text AS note, ARRAY['a','b']::text[] AS items, decode('00ff', 'hex') AS bytes, NULL::text AS absent, ''::text AS empty"#
        } else {
            r#"SELECT toInt64(9007199254740993) AS id, toDecimal128('1234567890.123456789', 9) AS amount, 'O''Brien\n\\N' AS note, ['a','O''Brien', 'literal\\n', 'line\nbreak', 'back\\slash'] AS items, tuple('O''Brien\\n', 7) AS pair, CAST(NULL, 'Nullable(String)') AS absent, '' AS empty"#
        };
        let target = format!("export_{}", uuid::Uuid::new_v4().simple());
        let manager = SessionManager::default();
        let create = if engine == Engine::PostgreSql {
            format!("CREATE TABLE {target} AS {sql} WITH NO DATA")
        } else {
            format!("CREATE TABLE {target} ENGINE = Memory AS {sql} WHERE 0")
        };
        let created = execute(&manager, &source, &create).await;
        assert_eq!(
            created.status,
            QueryStatus::Completed,
            "{}",
            created.message
        );
        for format in [
            ExportFormat::Markdown,
            ExportFormat::Sql,
            ExportFormat::Xlsx,
            serde_json::from_value(json!("json")).unwrap(),
            serde_json::from_value(json!("ndjson")).unwrap(),
        ] {
            let file = tempfile::NamedTempFile::new().unwrap();
            let mut sink = FormatSink::new(
                file.reopen().unwrap(),
                format,
                engine.clone(),
                Some(Target {
                    namespace: None,
                    table: target.clone(),
                }),
                Arc::new(super::full_export::Progress::default()),
            )
            .unwrap();
            let rows = if engine == Engine::PostgreSql {
                let session =
                    super::postgres::PostgresSession::connect(&source, "sonicdb-test-only", None)
                        .await
                        .unwrap();
                session
                    .export_csv(
                        postgres::ExportQuery::prepare(sql, &engine).unwrap(),
                        &mut sink,
                    )
                    .await
                    .unwrap()
            } else {
                let session =
                    super::clickhouse::ClickHouseSession::connect(&source, "sonicdb-test-only")
                        .await
                        .unwrap();
                session
                    .export_csv(sql, &uuid::Uuid::new_v4().to_string(), &mut sink)
                    .await
                    .unwrap()
            };
            assert_eq!(rows, 1, "{engine:?}");
            sink.finish().unwrap();
            let bytes = std::fs::read(file.path()).unwrap();
            if format == ExportFormat::Sql {
                let insert = String::from_utf8(bytes).unwrap();
                let result = execute(&manager, &source, &insert).await;
                assert_eq!(
                    result.status,
                    QueryStatus::Completed,
                    "{engine:?}: {}\n{insert}",
                    result.message
                );
                // Compare the exported row to the original using each database's
                // own value equality, including arrays, decimals and NULLs.
                let compare = if engine == Engine::PostgreSql {
                    format!("SELECT * FROM {target} EXCEPT ({sql})")
                } else {
                    format!("SELECT * FROM {target} EXCEPT {sql}")
                };
                let difference = execute(&manager, &source, &compare).await;
                assert_eq!(
                    difference.status,
                    QueryStatus::Completed,
                    "{}",
                    difference.message
                );
                assert_eq!(difference.rows_seen, "0", "roundtrip changed values");
                let count = execute(&manager, &source, &format!("SELECT * FROM {target}")).await;
                assert_eq!(count.rows_seen, "1");
            } else if format == ExportFormat::Markdown {
                let text = String::from_utf8(bytes).unwrap();
                assert!(text.contains("9007199254740993"));
                assert!(text.contains("1234567890.123456789"));
            } else if matches!(format.extension(), "json" | "ndjson") {
                let output: Value = serde_json::from_slice(&bytes).unwrap();
                let row = if format.extension() == "json" {
                    assert_eq!(output.as_array().unwrap().len(), 1);
                    &output[0]
                } else {
                    assert_eq!(String::from_utf8_lossy(&bytes).lines().count(), 1);
                    &output
                };
                assert_eq!(row.get("id"), Some(&json!("9007199254740993")));
                assert_eq!(row.get("amount"), Some(&json!("1234567890.123456789")));
                assert_eq!(row.get("empty"), Some(&json!("")));
                assert_eq!(row.get("absent"), Some(&Value::Null));
                assert_eq!(row.get("note"), Some(&json!("O'Brien\n\\N")));
            } else {
                let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
                let mut xml = String::new();
                std::io::Read::read_to_string(
                    &mut zip.by_name("xl/worksheets/sheet1.xml").unwrap(),
                    &mut xml,
                )
                .unwrap();
                assert!(xml.contains("9007199254740993"));
                assert!(xml.contains("1234567890.123456789"));
            }
        }
        assert_eq!(
            execute(&manager, &source, &format!("DROP TABLE {target}"))
                .await
                .status,
            QueryStatus::Completed
        );
    }
}
