//! The join between the metadata manager and the rest of the application,
//! against a real database. Unit tests cannot reach these paths because they
//! need a `tauri::AppHandle`, and the UI tests mock the boundary away: that
//! the cache is consulted before the server, that a refresh bypasses it, that
//! an unusable cache degrades to server reads with a warning, and that a
//! schema change made in the editor leaves the tree correct with no help.

use super::model::NodeId;
use crate::connections::model::{ConnectionDraft, Engine, PasswordChange, TlsMode};
use crate::test_app::{mock_app, mock_app_with_ssh};
use std::sync::{Arc, Mutex};
use tauri::{Listener, Manager};

fn live_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = Engine::PostgreSql;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "sonicdb".into();
    draft.database = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    draft.id = None;
    draft
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_metadata_wiring_serves_cache_refresh_and_an_unaided_tree_after_ddl() {
    let mock = mock_app();
    let app = mock.app.as_ref().unwrap().handle().clone();

    let invalidated: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen = invalidated.clone();
    app.listen("metadata-invalidated", move |event| {
        seen.lock().unwrap().push(event.payload().to_string());
    });

    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(),
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.clone().unwrap();
    // The root lists the server's databases now, so the schema level is
    // reached through the database the profile itself connects to.
    let database = NodeId::Database {
        database: "sonicdb".into(),
    }
    .encode();
    let public = NodeId::Namespace {
        database: Some("sonicdb".into()),
        namespace: "public".into(),
    }
    .encode();

    // The connection form's picker asks the same server the tree does, with
    // the profile's stored password and no tunnel to borrow.
    let offered = crate::connections::list_databases(
        app.clone(),
        app.state(),
        saved.profile.draft.clone(),
        PasswordChange::Keep,
        None,
    )
    .await
    .unwrap();
    assert!(
        offered.contains(&"sonicdb".to_string())
            && !offered.iter().any(|name| name.starts_with("template")),
        "the picker offers what the tree would show: {offered:?}"
    );

    // An unusable cache must slow the tree down and say so, never break it.
    let cache_file = mock.directory.join("metadata").join("metadata.sqlite3");
    std::fs::create_dir_all(&cache_file).unwrap();
    let degraded = super::metadata_children(app.clone(), app.state(), profile.clone(), None, false)
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(degraded.source).unwrap(), "server");
    assert!(
        degraded.warning.is_some(),
        "a fallback to the server must be visible to the reader"
    );
    assert!(
        degraded
            .nodes
            .iter()
            .any(|node| node.name == "sonicdb" && node.detail == "queries run here"),
        "the root lists the server's databases and says which one queries reach"
    );
    // The schemas of one of them are a level further in, and are the listing
    // the rest of this test follows through the cache.
    let schemas = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(database.clone()),
        false,
    )
    .await
    .unwrap();
    assert!(schemas.nodes.iter().any(|node| node.name == "public"));
    std::fs::remove_dir_all(&cache_file).unwrap();

    // The first read reaches the server; the second answers from the cache,
    // with the load time of the read that filled it.
    let first = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(database.clone()),
        false,
    )
    .await
    .unwrap();
    assert_eq!(serde_json::to_value(first.source).unwrap(), "server");
    assert!(first.warning.is_none());
    let second = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(database.clone()),
        false,
    )
    .await
    .unwrap();
    assert_eq!(serde_json::to_value(second.source).unwrap(), "cache");
    assert_eq!(second.loaded_at_ms, first.loaded_at_ms);
    assert_eq!(
        second.nodes.len(),
        first.nodes.len(),
        "the cached listing must be the one that was read"
    );

    // A refresh goes past the cache for that node.
    let refreshed = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(database.clone()),
        true,
    )
    .await
    .unwrap();
    assert_eq!(serde_json::to_value(refreshed.source).unwrap(), "server");

    // Prime the level the new table will appear in.
    crate::queries::execute_query(
        app.clone(),
        app.state(),
        "wiring-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "DROP TABLE IF EXISTS wiring_probe".into(),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    let before = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(public.clone()),
        false,
    )
    .await
    .unwrap();
    assert!(before.nodes.iter().all(|node| node.name != "wiring_probe"));
    let cached = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(public.clone()),
        false,
    )
    .await
    .unwrap();
    assert_eq!(serde_json::to_value(cached.source).unwrap(), "cache");
    invalidated.lock().unwrap().clear();

    // The editor changes the schema. Nothing else is asked of the tree.
    let outcome = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "wiring-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "CREATE TABLE wiring_probe (id integer)".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        outcome.status,
        crate::queries::model::QueryStatus::Completed
    );
    assert!(
        invalidated
            .lock()
            .unwrap()
            .iter()
            .any(|payload| payload.contains(&profile)),
        "the sidebar is told which profile to reload"
    );

    let after = super::metadata_children(
        app.clone(),
        app.state(),
        profile.clone(),
        Some(public.clone()),
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        serde_json::to_value(after.source).unwrap(),
        "server",
        "the discarded tree must be read again rather than served stale"
    );
    assert!(
        after.nodes.iter().any(|node| node.name == "wiring_probe"),
        "the tree shows the new table with no refresh asked of the user"
    );

    crate::queries::execute_query(
        app.clone(),
        app.state(),
        "wiring-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "DROP TABLE wiring_probe".into(),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap();
    crate::queries::close_all_sessions(app.state(), app.state(), app.state())
        .await
        .ok();
    // Deleting the profile takes its stored password with it.
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
}

async fn ssh_wiring(engine: Engine) {
    let manager = crate::ssh::SshManager::with_known_hosts(
        std::env::var("SONICDB_TEST_SSH_KNOWN_HOSTS")
            .unwrap()
            .into(),
    );
    let mock = mock_app_with_ssh(manager);
    let app = mock.app.as_ref().unwrap().handle().clone();
    let mut draft = live_draft();
    draft.engine = engine.clone();
    draft.host = if engine == Engine::PostgreSql {
        "pg"
    } else {
        "ch"
    }
    .into();
    draft.port = if engine == Engine::PostgreSql {
        5432
    } else {
        8443
    };
    draft.tls_mode = TlsMode::VerifyFull;
    draft.ca_certificate_pem =
        Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
    draft.database = if engine == Engine::PostgreSql {
        "sonicdb"
    } else {
        "default"
    }
    .into();
    let mut ssh = crate::ssh::live_tests::settings();
    ssh.private_key_path = std::env::var("SONICDB_TEST_SSH_KEY_ENCRYPTED").unwrap();
    draft.ssh = Some(ssh);
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        Some(PasswordChange::Replace {
            value: std::env::var("SONICDB_TEST_SSH_PASSPHRASE").unwrap(),
        }),
    )
    .await
    .unwrap()
    .profile;
    assert!(saved.has_ssh_passphrase);
    let profile = saved.draft.id.clone().unwrap();
    let tested = crate::connections::test_connection(
        app.clone(),
        app.state(),
        saved.draft.clone(),
        PasswordChange::Keep,
        None,
    )
    .await
    .unwrap();
    assert!(tested.message.contains("successful"));
    let listed = super::metadata_children(app.clone(), app.state(), profile.clone(), None, true)
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(listed.source).unwrap(), "server");
    assert!(!listed.nodes.is_empty());
    // A replaced passphrase must not be bypassed by the SSH login already
    // cached by Test or metadata. The persisted passphrase stays untouched.
    let rejected = crate::connections::test_connection(
        app.clone(),
        app.state(),
        saved.draft,
        PasswordChange::Keep,
        Some(PasswordChange::Replace {
            value: "wrong-passphrase".into(),
        }),
    )
    .await
    .unwrap_err();
    assert!(rejected.contains("passphrase"), "{rejected}");
    let outcome = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "ssh-wiring".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "SELECT 1".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        outcome.status,
        crate::queries::model::QueryStatus::Completed,
        "{}",
        outcome.message
    );
    crate::queries::close_all_sessions(app.state(), app.state(), app.state())
        .await
        .unwrap();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable bastion"]
async fn live_ssh_postgres_test_and_metadata_use_saved_profile() {
    ssh_wiring(Engine::PostgreSql).await;
}
#[tokio::test]
#[ignore = "requires disposable bastion"]
async fn live_ssh_clickhouse_test_and_metadata_use_saved_profile() {
    ssh_wiring(Engine::ClickHouse).await;
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_review_disconnect_releases_metadata_connection() {
    let mock = mock_app();
    let app = mock.handle();
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(),
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        None,
    )
    .await
    .unwrap();
    let profile = saved.profile.draft.id.unwrap();
    super::metadata_children(app.clone(), app.state(), profile.clone(), None, true)
        .await
        .unwrap();
    let out = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "audit-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "SELECT 1".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(out.status, crate::queries::model::QueryStatus::Completed);
    let second = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "other-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        "SELECT 2".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(second.status, crate::queries::model::QueryStatus::Completed);
    crate::queries::close_session(app.clone(), app.state(), "audit-tab".into())
        .await
        .unwrap();
    assert!(
        app.state::<super::MetadataManager>()
            .slots
            .lock()
            .unwrap()
            .contains_key(&profile),
        "another editor still owns this profile"
    );
    assert!(
        app.state::<crate::queries::SessionManager>()
            .snapshot("other-tab")
            .unwrap()
            .connected
    );
    crate::queries::close_session(app.clone(), app.state(), "other-tab".into())
        .await
        .unwrap();
    let manager = app.state::<super::MetadataManager>();
    let retained = manager.slots.lock().unwrap().contains_key(&profile);
    eprintln!("AUDIT metadata connection retained after disconnect={retained}");
    manager.close_all();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
    assert!(!retained, "Disconnect left the metadata connection open");
}

fn offline_draft(engine: Engine, read_only: bool) -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.engine = engine;
    draft.host = "127.0.0.1".into();
    // Nothing listens here, so any attempt to reach the server fails.
    draft.port = 1;
    draft.username = "nobody".into();
    draft.database = "shop".into();
    draft.tls_mode = TlsMode::Disable;
    draft.read_only = read_only;
    draft.id = None;
    draft
}

async fn saved_profile(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    draft: ConnectionDraft,
) -> String {
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Replace {
            value: "fixture-only".into(),
        },
        None,
    )
    .await
    .unwrap()
    .profile
    .draft
    .id
    .clone()
    .unwrap()
}

#[tokio::test]
async fn object_scripts_are_refused_on_a_read_only_profile_before_any_network_access() {
    use super::objects::{ObjectAction, ObjectGroup, ObjectScope};
    let mock = mock_app();
    let app = mock.handle();
    let profile = saved_profile(&app, offline_draft(Engine::PostgreSql, true)).await;
    let group = NodeId::ObjectGroup {
        scope: ObjectScope::schema("shop", "public"),
        group: ObjectGroup::Functions,
    }
    .encode();
    for action in [ObjectAction::Create, ObjectAction::Edit, ObjectAction::Drop] {
        let error = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            super::metadata_object_sql(
                app.clone(),
                app.state(),
                profile.clone(),
                group.clone(),
                action,
                None,
            ),
        )
        .await
        .expect("a refusal must not wait on the network")
        .unwrap_err();
        assert!(error.contains("read-only"), "{error}");
    }
    // Reading a definition is still allowed: it fails here only because the
    // server is unreachable, not because the profile is read-only.
    let error = super::metadata_object_definition(app.clone(), app.state(), profile, group)
        .await
        .unwrap_err();
    assert!(!error.contains("read-only"), "{error}");
}

#[tokio::test]
async fn a_create_script_needs_no_connection_and_a_wrong_request_is_rejected_first() {
    use super::model::MetadataKind;
    use super::objects::{ObjectAction, ObjectGroup, ObjectScope};
    let mock = mock_app();
    let app = mock.handle();
    let postgres = saved_profile(&app, offline_draft(Engine::PostgreSql, false)).await;
    let types = NodeId::ObjectGroup {
        scope: ObjectScope::schema("shop", "public"),
        group: ObjectGroup::Types,
    }
    .encode();
    let call = |profile: &str, node: &str, action, kind| {
        super::metadata_object_sql(
            app.clone(),
            app.state(),
            profile.to_string(),
            node.to_string(),
            action,
            kind,
        )
    };
    let created = call(
        &postgres,
        &types,
        ObjectAction::Create,
        Some(MetadataKind::RangeType),
    )
    .await
    .unwrap();
    assert!(created
        .sql
        .contains("CREATE TYPE \"public\".\"new_range\" AS RANGE"));
    assert_eq!(created.database, "shop");
    assert_eq!(created.title, "Create range type");
    // A group that holds two kinds needs the choice made; a kind it cannot
    // hold, a kind on Edit, and a malformed id are all refused.
    for (node, action, kind) in [
        (types.as_str(), ObjectAction::Create, None),
        (
            types.as_str(),
            ObjectAction::Create,
            Some(MetadataKind::Role),
        ),
        (
            types.as_str(),
            ObjectAction::Edit,
            Some(MetadataKind::RangeType),
        ),
        (
            types.as_str(),
            ObjectAction::Drop,
            Some(MetadataKind::RangeType),
        ),
        ("not an id", ObjectAction::Create, None),
    ] {
        assert!(
            call(&postgres, node, action, kind).await.is_err(),
            "{node} {kind:?}"
        );
    }
    // ClickHouse starters are just as connectionless.
    let clickhouse = saved_profile(&app, offline_draft(Engine::ClickHouse, false)).await;
    let functions = NodeId::ObjectGroup {
        scope: ObjectScope::server(),
        group: ObjectGroup::Functions,
    }
    .encode();
    let created = call(&clickhouse, &functions, ObjectAction::Create, None)
        .await
        .unwrap();
    assert!(created.sql.contains("CREATE FUNCTION `new_function`"));
    assert_eq!(created.database, "shop");
}
