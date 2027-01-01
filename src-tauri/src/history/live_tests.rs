//! Query history and the two export formats against real servers, through the
//! same commands the application calls. The unit tests prove the rules on
//! values this project chose; these prove them on values a database produced.

use crate::connections::model::{ConnectionDraft, Engine, PasswordChange, TlsMode};
use crate::queries::export::{csv_cells, save_csv, save_json, ExportPlan};
use crate::queries::model::QueryStatus;
use crate::queries::SessionManager;
use crate::test_app::{mock_app, MockApp};
use tauri::Manager;

const PASSWORD: &str = "sonicdb-test-only";

fn live_draft(engine: Engine) -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.tls_mode = TlsMode::Disable;
    draft.username = "sonicdb".into();
    draft.id = None;
    match engine {
        Engine::PostgreSql | Engine::Redshift => {
            draft.engine = Engine::PostgreSql;
            draft.database = "sonicdb".into();
            draft.port = std::env::var("SONICDB_TEST_PG_PORT")
                .expect("disposable PostgreSQL port")
                .parse()
                .unwrap();
        }
        Engine::ClickHouse => {
            draft.engine = Engine::ClickHouse;
            draft.database = "default".into();
            draft.port = std::env::var("SONICDB_TEST_CH_PORT")
                .expect("disposable ClickHouse port")
                .parse()
                .unwrap();
        }
    }
    draft
}

async fn connect(mock: &MockApp, engine: Engine) -> String {
    let app = mock.handle();
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(engine),
        PasswordChange::Replace {
            value: PASSWORD.into(),
        },
        None,
    )
    .await
    .unwrap()
    .profile
    .draft
    .id
    .unwrap()
}

async fn run(
    mock: &MockApp,
    profile: &str,
    tab: &str,
    sql: &str,
) -> (String, crate::queries::model::QueryOutcome) {
    let app = mock.handle();
    let query = uuid::Uuid::new_v4().to_string();
    let outcome = crate::queries::execute_query(
        app.clone(),
        app.state(),
        tab.into(),
        profile.into(),
        query.clone(),
        sql.into(),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    (query, outcome)
}

/// Both exports of one real result, read back and compared cell by cell.
fn exported(mock: &MockApp, query: &str) -> (Vec<Vec<Option<String>>>, serde_json::Value, usize) {
    let app = mock.handle();
    let store = app.state::<SessionManager>().result_store();
    let plan = ExportPlan::new(&store, query, 0).unwrap();
    let directory = tempfile::tempdir().unwrap();
    let csv_path = directory.path().join("result.csv");
    let json_path = directory.path().join("result.json");
    save_csv(&store, &plan, &csv_path).unwrap();
    let renamed = save_json(&store, &plan, &json_path).unwrap();
    let csv = csv_cells(&std::fs::read_to_string(&csv_path).unwrap());
    let json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&json_path).unwrap()).expect("valid JSON on disk");
    (csv, json, renamed)
}

fn compare(csv: &[Vec<Option<String>>], json: &serde_json::Value) {
    let keys: Vec<String> = csv[0]
        .iter()
        .map(|header| header.clone().expect("a header is never NULL"))
        .collect();
    assert_eq!(
        json.as_array().map(|rows| rows.len()),
        Some(csv.len() - 1),
        "both formats carry the same rows"
    );
    for (index, row) in csv.iter().skip(1).enumerate() {
        for (column, key) in keys.iter().enumerate() {
            match &row[column] {
                None => assert!(
                    json[index][key].is_null(),
                    "row {index} column {column} is NULL in CSV only"
                ),
                Some(text) => assert_eq!(
                    json[index][key].as_str(),
                    Some(text.as_str()),
                    "row {index} column {column} differs between the formats"
                ),
            }
        }
    }
}

async fn records_and_exports(engine: Engine, tab: &str, sql: &str) {
    let mock = mock_app();
    let app = mock.handle();
    let profile = connect(&mock, engine.clone()).await;
    let (query, outcome) = run(&mock, &profile, tab, sql).await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );

    // Private statements on the same session must neither replace nor append
    // to the ordinary submission, even when EXPLAIN succeeds.
    let private_sql = "SELECT 'synthetic-private-marker'";
    let private = crate::queries::execute_query(
        app.clone(),
        app.state(),
        tab.into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        private_sql.into(),
        None,
        None,
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(
        private.status,
        QueryStatus::Completed,
        "{}",
        private.message
    );
    let plan = crate::queries::explain_query(
        app.clone(),
        app.state(),
        tab.into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        private_sql.into(),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    assert_eq!(plan.status, QueryStatus::Completed, "{}", plan.message);

    // The submission is in history, with the database it ran against.
    let page = super::query_history_page(
        app.clone(),
        app.state(),
        Some(profile.clone()),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let [entry] = &page.entries[..] else {
        panic!("expected one entry, got {}", page.entries.len())
    };
    assert_eq!(entry.sql_preview, sql);
    assert_eq!(entry.status, "completed");
    assert_eq!(entry.rows_seen, "1");
    assert_eq!(
        entry.database,
        if engine == Engine::PostgreSql {
            "sonicdb"
        } else {
            "default"
        }
    );
    assert_eq!(
        super::query_history_sql(app.clone(), app.state(), entry.id)
            .await
            .unwrap(),
        sql
    );

    // The same result, exported both ways.
    let (csv, json, renamed) = exported(&mock, &query);
    assert_eq!(renamed, 0, "this result has no colliding column names");
    compare(&csv, &json);
    assert_eq!(
        json[0]["big"], "18446744073709551615",
        "an exact value the JSON number type could not hold"
    );
    assert!(json[0]["nothing"].is_null(), "NULL is not a string");
    assert_eq!(json[0]["empty"], "", "an empty string is not NULL");
    assert!(
        json[0]["blob"]
            .as_str()
            .is_some_and(|text| text.contains("00ff")),
        "binary keeps the CSV convention: {}",
        json[0]["blob"]
    );

    // Deleting the connection takes its statements with it.
    crate::queries::close_session(app.clone(), app.state(), tab.into())
        .await
        .unwrap();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
    let after = super::query_history_page(app.clone(), app.state(), None, None, None, None)
        .await
        .unwrap();
    assert!(
        after.entries.is_empty(),
        "a deleted profile leaves no SQL behind"
    );
}

#[tokio::test]
#[ignore = "requires the disposable databases from scripts/test-connections-live.sh"]
async fn live_history_records_a_postgres_submission_and_both_exports_agree() {
    records_and_exports(
        Engine::PostgreSql,
        "history-live-pg",
        "SELECT 18446744073709551615::numeric AS big, ''::text AS empty, \
         NULL::text AS nothing, E'a,\"b\\r\\n\\t\\u1F642 \\u00C4'::text AS tricky, \
         '\\x00ff'::bytea AS blob",
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the disposable databases from scripts/test-connections-live.sh"]
async fn live_history_records_a_clickhouse_submission_and_both_exports_agree() {
    records_and_exports(
        Engine::ClickHouse,
        "history-live-ch",
        "SELECT toString(18446744073709551615) AS big, '' AS empty, \
         CAST(NULL AS Nullable(String)) AS nothing, \
         'a,\"b\\r\\n\\t\\U0001F642 \\xC3\\x84' AS tricky, unhex('00FF') AS blob",
    )
    .await;
}

/// The question the plan left for a live server, now answered: both engines
/// hand back two columns of the same name, they just get there differently.
/// PostgreSQL accepts two expressions under one alias; ClickHouse refuses that
/// (code 179, `MULTIPLE_EXPRESSIONS_FOR_ALIAS`) and produces the same shape by
/// selecting one expression twice.
#[tokio::test]
#[ignore = "requires the disposable databases from scripts/test-connections-live.sh"]
async fn live_duplicate_output_column_names_are_renamed_by_the_json_export() {
    for (engine, tab, sql, second) in [
        (
            Engine::PostgreSql,
            "history-dup-pg",
            "SELECT 1 AS dup, 2 AS dup",
            "2",
        ),
        (
            Engine::ClickHouse,
            "history-dup-ch",
            "SELECT 1 AS dup, 1 AS dup",
            "1",
        ),
    ] {
        let mock = mock_app();
        let app = mock.handle();
        let profile = connect(&mock, engine.clone()).await;
        let (query, outcome) = run(&mock, &profile, tab, sql).await;
        assert_eq!(
            outcome.status,
            QueryStatus::Completed,
            "{engine:?}: {}",
            outcome.message
        );
        let names: Vec<String> = outcome.result.sets[0]
            .columns
            .iter()
            .map(|column| column.name.clone())
            .collect();
        println!("SONICDB_DUPLICATE_COLUMNS engine={engine:?} columns={names:?}");
        assert_eq!(names, ["dup", "dup"], "{engine:?} kept both names as given");

        let (csv, json, renamed) = exported(&mock, &query);
        assert_eq!(renamed, 1, "a colliding name is renamed, not dropped");
        assert_eq!(json[0]["dup"], "1");
        assert_eq!(
            json[0]["dup_2"], second,
            "both columns survive a document that cannot hold two of one key"
        );
        // CSV has no keys to collide, so it keeps both names as the server
        // gave them; the values are the same two in the same order.
        assert_eq!(csv[0], [Some("dup".into()), Some("dup".into())]);
        assert_eq!(csv[1], [Some("1".into()), Some(second.into())]);

        crate::queries::close_session(app.clone(), app.state(), tab.into())
            .await
            .unwrap();
        crate::connections::delete_connection(app.clone(), app.state(), profile)
            .await
            .unwrap();
    }
}

/// The single cell of a one-row, one-column result, read back through the same
/// export path the tests above use.
fn only_cell(mock: &MockApp, query: &str, column: &str) -> String {
    let (_, json, _) = exported(mock, query);
    json[0][column]
        .as_str()
        .expect("a one-cell result")
        .to_string()
}

/// A review raised this from the code: history named the database the *profile*
/// pointed at, which an edit can move while a statement is running. Saving a
/// new target closes the sessions opened on the old one, so the entry of the
/// interrupted statement is written when the profile already points elsewhere.
/// It still has to name where the statement ran.
#[tokio::test]
#[ignore = "requires the disposable databases from scripts/test-connections-live.sh"]
async fn live_history_names_the_database_a_statement_ran_in_not_the_edited_profile() {
    use crate::queries::model::Activity;
    let mock = mock_app();
    let app = mock.handle();
    let profile = connect(&mock, Engine::PostgreSql).await;
    let target = || async {
        let profiles = crate::connections::list_connections(app.clone(), app.state())
            .await
            .unwrap();
        serde_json::to_value(profiles).unwrap()[0]["targetKey"]
            .as_str()
            .expect("profiles must expose a non-secret target identity")
            .to_string()
    };
    let original = target().await;
    let tab = "history-moved";
    let database = "SELECT current_database()";

    let (first, outcome) = run(&mock, &profile, tab, database).await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );
    assert_eq!(only_cell(&mock, &first, "current_database"), "sonicdb");

    // Point the saved profile at another database while a statement runs. The
    // password has to be restated because the target changed, exactly as the
    // form requires.
    let mut moved = live_draft(Engine::PostgreSql);
    moved.id = Some(profile.clone());
    moved.database = "postgres".into();
    let sessions = app.state::<SessionManager>();
    let edit = async {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while sessions.snapshot(tab).unwrap().activity != Activity::Running {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the statement must be running when the profile is saved");
        crate::connections::save_connection(
            app.clone(),
            app.state(),
            moved,
            PasswordChange::Replace {
                value: PASSWORD.into(),
            },
            None,
        )
        .await
        .unwrap()
    };
    let ((_, interrupted), saved) =
        tokio::join!(run(&mock, &profile, tab, "SELECT pg_sleep(30)"), edit);
    assert_eq!(
        interrupted.status,
        QueryStatus::Cancelled,
        "{}",
        interrupted.message
    );
    assert_eq!(saved.warning, None);
    assert!(
        sessions.snapshot(tab).is_none(),
        "a session opened on the old target must not outlive it"
    );
    let edited = target().await;
    assert_ne!(edited, original);

    // The tab connects afresh, so it goes where the profile now points.
    let (third, outcome) = run(&mock, &profile, tab, database).await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );
    assert_eq!(only_cell(&mock, &third, "current_database"), "postgres");

    // Newest first, each entry naming where its own statement ran.
    let page = super::query_history_page(
        app.clone(),
        app.state(),
        Some(profile.clone()),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let recorded = serde_json::to_value(&page).unwrap();
    let ran_in: Vec<_> = recorded["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["database"].as_str().unwrap(),
                entry["targetKey"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        ran_in,
        [
            ("postgres", edited.as_str()),
            ("sonicdb", original.as_str()),
            ("sonicdb", original.as_str()),
        ],
        "history records where a statement ran, not where its profile points now"
    );

    crate::queries::close_session(app.clone(), app.state(), tab.into())
        .await
        .unwrap();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
}

/// History has to name the database a statement ran in, and a ClickHouse
/// session can be moved by `USE` long after it was opened. The entry for the
/// statement that followed the move names where it really went, not the
/// database the profile still points at.
#[tokio::test]
#[ignore = "requires the disposable databases from scripts/test-connections-live.sh"]
async fn live_history_follows_a_clickhouse_session_moved_by_use() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = connect(&mock, Engine::ClickHouse).await;
    let tab = "history-live-ch-use";
    for sql in ["USE system", "SELECT count() FROM one"] {
        let (_, outcome) = run(&mock, &profile, tab, sql).await;
        assert_eq!(
            outcome.status,
            QueryStatus::Completed,
            "{}",
            outcome.message
        );
    }
    let page = super::query_history_page(app.clone(), app.state(), Some(profile), None, None, None)
        .await
        .unwrap();
    let databases: Vec<&str> = page
        .entries
        .iter()
        .map(|entry| entry.database.as_str())
        .collect();
    // Newest first: the statement after the move, then the move itself, which
    // ran in the database it was leaving.
    assert_eq!(databases, ["system", "default"]);
    crate::queries::close_session(app.clone(), app.state(), tab.into())
        .await
        .unwrap();
}
