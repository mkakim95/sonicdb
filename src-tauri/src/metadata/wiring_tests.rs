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
        None,
        None,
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
        None,
        None,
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
        None,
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

async fn run_sql(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    profile: &str,
    sql: &str,
) -> crate::queries::model::QueryStatus {
    crate::queries::execute_query(
        app.clone(),
        app.state(),
        "objects-tab".into(),
        profile.to_string(),
        uuid::Uuid::new_v4().to_string(),
        sql.to_string(),
        None,
        None,
        // A prepared drop is destructive, so Run asks and this confirms it.
        Some(true),
        None,
        None,
    )
    .await
    .unwrap_or_else(|error| panic!("{sql}: {error}"))
    .status
}

async fn group_listing(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    profile: &str,
    group: &str,
    refresh: bool,
) -> super::model::MetadataChildren {
    super::metadata_children(
        app.clone(),
        app.state(),
        profile.to_string(),
        Some(group.to_string()),
        refresh,
    )
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_wiring_prepares_scripts_that_run_only_on_request() {
    use super::model::MetadataKind;
    use super::objects::{ObjectAction, ObjectGroup, ObjectIdentity, ObjectScope};
    let mock = mock_app();
    let app = mock.app.as_ref().unwrap().handle().clone();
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
    run_sql(
        &app,
        &profile,
        "DROP SCHEMA IF EXISTS wiring_objects CASCADE",
    )
    .await;
    run_sql(&app, &profile, "CREATE SCHEMA wiring_objects").await;
    run_sql(
        &app,
        &profile,
        "CREATE FUNCTION wiring_objects.probe(value integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    )
    .await;

    let scope = ObjectScope::schema("sonicdb", "wiring_objects");
    let group = NodeId::ObjectGroup {
        scope: scope.clone(),
        group: ObjectGroup::Functions,
    }
    .encode();
    let names = |listing: &super::model::MetadataChildren| -> Vec<String> {
        listing.nodes.iter().map(|node| node.name.clone()).collect()
    };
    let first = group_listing(&app, &profile, &group, false).await;
    assert_eq!(names(&first), ["probe"]);
    assert_eq!(serde_json::to_value(&first.source).unwrap(), "server");
    let cached = group_listing(&app, &profile, &group, false).await;
    assert_eq!(serde_json::to_value(&cached.source).unwrap(), "cache");

    // Committed DDL in the editor discards the cached group with no help.
    run_sql(
        &app,
        &profile,
        "CREATE FUNCTION wiring_objects.later() RETURNS integer LANGUAGE sql AS 'SELECT 2'",
    )
    .await;
    let reread = group_listing(&app, &profile, &group, false).await;
    assert_eq!(serde_json::to_value(&reread.source).unwrap(), "server");
    assert_eq!(names(&reread), ["later", "probe"]);

    // Preparing a Drop is not running it.
    let probe = reread
        .nodes
        .iter()
        .find(|node| node.name == "probe")
        .unwrap();
    let call = |node: String, action, kind| {
        super::metadata_object_sql(
            app.clone(),
            app.state(),
            profile.clone(),
            node,
            action,
            kind,
        )
    };
    let drop = call(probe.id.clone(), ObjectAction::Drop, None)
        .await
        .unwrap();
    assert!(drop
        .sql
        .contains("DROP FUNCTION \"wiring_objects\".\"probe\"(\"pg_catalog\".\"int4\");"));
    assert_eq!(drop.database, "sonicdb");
    let still = group_listing(&app, &profile, &group, true).await;
    assert_eq!(
        names(&still),
        ["later", "probe"],
        "generating a script changed the server"
    );
    run_sql(&app, &profile, &drop.sql).await;
    assert_eq!(
        names(&group_listing(&app, &profile, &group, false).await),
        ["later"],
        "Run's DDL refreshed the group"
    );

    // The object was recreated under the same name: the action resolves it
    // afresh and reflects the new definition, never a remembered one.
    let edit_before = call(
        NodeId::Object {
            scope: scope.clone(),
            identity: ObjectIdentity {
                kind: MetadataKind::Function,
                name: "later".into(),
                signature: Some(String::new()),
            },
        }
        .encode(),
        ObjectAction::Edit,
        None,
    )
    .await
    .unwrap();
    assert!(edit_before.sql.contains("SELECT 2"));
    run_sql(&app, &profile, "DROP FUNCTION wiring_objects.later()").await;
    run_sql(
        &app,
        &profile,
        "CREATE FUNCTION wiring_objects.later() RETURNS integer LANGUAGE sql AS 'SELECT 3'",
    )
    .await;
    let stale_id = NodeId::Object {
        scope: scope.clone(),
        identity: ObjectIdentity {
            kind: MetadataKind::Function,
            name: "later".into(),
            signature: Some(String::new()),
        },
    }
    .encode();
    let edit_after = call(stale_id.clone(), ObjectAction::Edit, None)
        .await
        .unwrap();
    assert!(edit_after.sql.contains("SELECT 3") && !edit_after.sql.contains("SELECT 2"));
    // A vanished object is an explicit error.
    run_sql(&app, &profile, "DROP FUNCTION wiring_objects.later()").await;
    assert!(call(stale_id, ObjectAction::Edit, None).await.is_err());

    // Roles and memberships live at the server root and change with DDL too.
    let root = super::metadata_children(app.clone(), app.state(), profile.clone(), None, false)
        .await
        .unwrap();
    let roles = root
        .nodes
        .iter()
        .find(|node| node.name == "roles")
        .unwrap()
        .id
        .clone();
    run_sql(&app, &profile, "DROP ROLE IF EXISTS wiring_role").await;
    let before = group_listing(&app, &profile, &roles, false).await;
    assert!(!names(&before).contains(&"wiring_role".to_string()));
    run_sql(&app, &profile, "CREATE ROLE wiring_role NOLOGIN").await;
    let after = group_listing(&app, &profile, &roles, false).await;
    assert!(
        names(&after).contains(&"wiring_role".to_string()),
        "a role change must refresh the server group"
    );
    run_sql(&app, &profile, "DROP ROLE wiring_role").await;
    run_sql(&app, &profile, "DROP SCHEMA wiring_objects CASCADE").await;
    crate::queries::close_all_sessions(app.state(), app.state(), app.state())
        .await
        .ok();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
async fn live_objects_clickhouse_wiring_prepares_scripts_that_run_only_on_request() {
    use super::objects::{ObjectAction, ObjectGroup, ObjectScope};
    let mock = mock_app();
    let app = mock.app.as_ref().unwrap().handle().clone();
    let mut draft = crate::connections::model::example();
    draft.engine = Engine::ClickHouse;
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_CH_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "sonicdb".into();
    draft.database = "default".into();
    draft.tls_mode = TlsMode::Disable;
    draft.id = None;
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
    let profile = saved.profile.draft.id.clone().unwrap();
    run_sql(&app, &profile, "DROP FUNCTION IF EXISTS wiring_function").await;
    run_sql(
        &app,
        &profile,
        "CREATE FUNCTION wiring_function AS (value) -> value * 2",
    )
    .await;
    let group = NodeId::ObjectGroup {
        scope: ObjectScope::server(),
        group: ObjectGroup::Functions,
    }
    .encode();
    let listing = group_listing(&app, &profile, &group, true).await;
    let node = listing
        .nodes
        .iter()
        .find(|node| node.name == "wiring_function")
        .expect("the SQL function is listed");
    assert!(node.capabilities.as_ref().unwrap().drop_sql);
    let prepared = super::metadata_object_sql(
        app.clone(),
        app.state(),
        profile.clone(),
        node.id.clone(),
        ObjectAction::Drop,
        None,
    )
    .await
    .unwrap();
    assert_eq!(prepared.sql.trim(), "DROP FUNCTION `wiring_function`;");
    assert_eq!(prepared.database, "default");
    // Nothing ran yet.
    let still = group_listing(&app, &profile, &group, true).await;
    assert!(still
        .nodes
        .iter()
        .any(|node| node.name == "wiring_function"));
    run_sql(&app, &profile, &prepared.sql).await;
    let gone = group_listing(&app, &profile, &group, false).await;
    assert!(gone.nodes.iter().all(|node| node.name != "wiring_function"));
    crate::queries::close_all_sessions(app.state(), app.state(), app.state())
        .await
        .ok();
    crate::connections::delete_connection(app.clone(), app.state(), profile)
        .await
        .unwrap();
}

#[tokio::test]
async fn table_structure_refuses_a_node_that_is_not_a_table_before_any_network_access() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = saved_profile(&app, offline_draft(Engine::PostgreSql, true)).await;
    let schema = NodeId::Namespace {
        database: Some("shop".into()),
        namespace: "public".into(),
    }
    .encode();
    for node in [schema, "not a node id".to_string()] {
        let error = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            super::metadata_table_structure(app.clone(), app.state(), profile.clone(), node),
        )
        .await
        .expect("a refusal must not wait on the network")
        .unwrap_err();
        assert!(!error.contains("reach"), "{error}");
    }
    // A table on a read-only profile is read like Show DDL: it fails here only
    // because nothing listens on the port.
    let table = NodeId::Relation {
        database: Some("shop".into()),
        namespace: "public".into(),
        relation: "orders".into(),
    }
    .encode();
    let error = super::metadata_table_structure(app.clone(), app.state(), profile, table)
        .await
        .unwrap_err();
    assert!(!error.contains("read-only"), "{error}");
}

const DESIGNER_FIXTURE: &str = include_str!("../../../tests/fixtures/designer/postgres.sql");

/// A designer script as the console would run it: one submission, confirmed.
async fn run_designer_script(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    profile: &str,
    sql: &str,
) -> crate::queries::model::QueryStatus {
    let outcome = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "designer-tab".into(),
        profile.to_string(),
        uuid::Uuid::new_v4().to_string(),
        sql.to_string(),
        None,
        None,
        Some(true),
        None,
        None,
    )
    .await
    .unwrap_or_else(|error| panic!("{sql}: {error}"));
    if outcome.status != crate::queries::model::QueryStatus::Completed {
        eprintln!("Designer script failed: {outcome:?}");
    }
    outcome.status
}

async fn designer_profile(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> String {
    let profile = crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(),
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        None,
    )
    .await
    .unwrap()
    .profile
    .draft
    .id
    .clone()
    .unwrap();
    assert_eq!(
        run_designer_script(app, &profile, DESIGNER_FIXTURE).await,
        crate::queries::model::QueryStatus::Completed,
        "The disposable designer fixture must initialize successfully"
    );
    profile
}

fn designer_table(name: &str) -> String {
    NodeId::Relation {
        database: Some("sonicdb".into()),
        namespace: "designer_fixture".into(),
        relation: name.into(),
    }
    .encode()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_create_script_runs_and_reads_back() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let sql = include_str!("../../../tests/fixtures/designer/postgres-create.sql");
    assert_eq!(
        run_designer_script(&app, &profile, sql).await,
        crate::queries::model::QueryStatus::Completed
    );
    let invoices = super::metadata_table_structure(
        app.clone(),
        app.state(),
        profile,
        designer_table("invoices"),
    )
    .await
    .unwrap();
    assert_eq!(invoices.keys.len(), 2);
    assert_eq!(
        invoices.foreign_keys[0].on_delete,
        super::structure::ForeignKeyAction::SetNull
    );
    super::structure::live_tests::golden("postgres-invoices.json", &invoices);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_alter_script_runs_atomically_and_reads_back() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let sql = include_str!("../../../tests/fixtures/designer/postgres-orders-alter.sql");
    assert_eq!(
        run_designer_script(&app, &profile, sql).await,
        crate::queries::model::QueryStatus::Completed
    );
    let orders = super::metadata_table_structure(
        app.clone(),
        app.state(),
        profile.clone(),
        designer_table("orders"),
    )
    .await
    .unwrap();
    let names: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "id",
            "customer_id",
            "state",
            "total",
            "created_at",
            "total_cents",
            "заметка",
            "shipped_at"
        ]
    );
    assert!(orders
        .indexes
        .iter()
        .any(|i| i.name == "orders_created_at_idx"));
    assert!(
        orders
            .indexes
            .iter()
            .any(|i| i.name == "orders_status_lower_idx"),
        "the rename kept it"
    );
    super::structure::live_tests::golden("postgres-orders-altered.json", &orders);

    // One simple query is one implicit transaction: a failing last statement
    // leaves every earlier one undone. The fixture is reloaded first.
    run_designer_script(&app, &profile, DESIGNER_FIXTURE).await;
    let failing =
        format!("{sql}ALTER TABLE \"designer_fixture\".\"orders\" ADD COLUMN \"state\" text;\n");
    let outcome = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "designer-tab".into(),
        profile.clone(),
        uuid::Uuid::new_v4().to_string(),
        failing,
        None,
        None,
        Some(true),
        None,
        None,
    )
    .await
    .unwrap();
    assert_ne!(
        outcome.status,
        crate::queries::model::QueryStatus::Completed
    );
    let untouched = super::metadata_table_structure(
        app.clone(),
        app.state(),
        profile,
        designer_table("orders"),
    )
    .await
    .unwrap();
    assert!(untouched.columns.iter().any(|c| c.name == "Status"));
    assert!(untouched.columns.iter().any(|c| c.name == "note"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_dropping_a_column_waits_for_confirmation() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let error = crate::queries::execute_query(
        app.clone(),
        app.state(),
        "designer-tab".into(),
        profile,
        uuid::Uuid::new_v4().to_string(),
        "ALTER TABLE \"designer_fixture\".\"orders\" DROP COLUMN \"note\";".into(),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(error.contains("confirm"), "{error}");
}

#[tokio::test]
#[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
async fn live_designer_clickhouse_scripts_run_and_read_back() {
    let mock = mock_app();
    let app = mock.handle();
    let mut draft = super::structure::live_tests::clickhouse_draft();
    draft.id = None;
    let profile = crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Replace {
            value: "sonicdb-test-only".into(),
        },
        None,
    )
    .await
    .unwrap()
    .profile
    .draft
    .id
    .clone()
    .unwrap();
    for statement in include_str!("../../../tests/fixtures/designer/clickhouse.sql")
        .split(";\n")
        .filter(|s| !s.trim().is_empty())
    {
        run_designer_script(&app, &profile, statement).await;
    }
    let node = |name: &str| {
        NodeId::Relation {
            database: None,
            namespace: "designer_fixture".into(),
            relation: name.into(),
        }
        .encode()
    };
    for (script, table, golden) in [
        (
            include_str!("../../../tests/fixtures/designer/clickhouse-create.sql"),
            "sessions",
            "clickhouse-sessions.json",
        ),
        (
            include_str!("../../../tests/fixtures/designer/clickhouse-events-alter.sql"),
            "events",
            "clickhouse-events-altered.json",
        ),
    ] {
        assert_eq!(
            run_designer_script(&app, &profile, script).await,
            crate::queries::model::QueryStatus::Completed
        );
        let read =
            super::metadata_table_structure(app.clone(), app.state(), profile.clone(), node(table))
                .await
                .unwrap();
        super::structure::live_tests::golden(golden, &read);
    }
    let events = super::metadata_table_structure(app.clone(), app.state(), profile, node("events"))
        .await
        .unwrap();
    let kind = events
        .columns
        .iter()
        .find(|c| c.name == "event_kind")
        .unwrap();
    assert_eq!(
        kind.comment.as_deref(),
        Some("Event kind"),
        "MODIFY COLUMN must keep the comment"
    );
    assert_eq!(kind.default_expression.as_deref(), Some("'view'"));
    let names: Vec<_> = events.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        ["id", "at", "event_kind", "payload", "user_agent", "day"]
    );
}

#[tokio::test]
async fn termination_is_refused_on_a_read_only_profile_before_any_network_access() {
    use super::monitor::{terminate_session, SessionIdentity};
    let mock = mock_app();
    let app = mock.handle();
    for (engine, read_only, message) in [
        (Engine::PostgreSql, true, "read-only"),
        (Engine::ClickHouse, false, "PostgreSQL only"),
        (Engine::Redshift, false, "PostgreSQL only"),
    ] {
        let profile = saved_profile(&app, offline_draft(engine, read_only)).await;
        let target = crate::connections::profile_target(app.clone(), &app.state(), profile.clone())
            .await
            .unwrap()
            .target_key();
        let error = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            terminate_session(
                app.clone(),
                profile,
                target,
                SessionIdentity {
                    pid: "741".into(),
                    user: "writer".into(),
                    backend_started_at: "2026-12-01 14:00:00+00".into(),
                    transaction_started_at: None,
                },
            ),
        )
        .await
        .expect("the refusal must not wait for a server")
        .unwrap_err();
        assert!(error.contains(message), "{error}");
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_monitor_ends_a_blocking_tab_which_then_reports_its_lost_session() {
    use super::diagnostics::{database_diagnostics, DiagnosticData, DiagnosticSection};
    use super::monitor::{terminate_session, SessionIdentity, TerminationOutcome};
    use crate::queries::model::QueryStatus;
    const LOCK: &str = "SELECT pg_advisory_xact_lock(847259010634)";
    let mock = mock_app();
    let app = mock.handle();
    let password = || PasswordChange::Replace {
        value: "sonicdb-test-only".into(),
    };
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(),
        password(),
        None,
    )
    .await
    .unwrap();
    let target = saved.profile.target_key.clone();
    let mut draft = saved.profile.draft;
    let profile = draft.id.clone().unwrap();
    let run = |tab: &str, sql: String| {
        let (app, tab, profile) = (app.clone(), tab.to_string(), profile.clone());
        async move {
            crate::queries::execute_query(
                app.clone(),
                app.state(),
                tab,
                profile,
                uuid::Uuid::new_v4().to_string(),
                sql,
                None,
                None,
                None,
                None,
                None,
            )
            .await
        }
    };
    let holding = run("holder", format!("BEGIN; {LOCK}")).await.unwrap();
    assert_eq!(holding.status, QueryStatus::Completed);
    let waiting = tokio::spawn(run("waiter", LOCK.into()));
    let blocker = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let snapshot = database_diagnostics(
                app.clone(),
                profile.clone(),
                target.clone(),
                DiagnosticSection::Blocking,
                None,
            )
            .await
            .unwrap();
            let DiagnosticData::Blocking(rows) = snapshot.data else {
                panic!("expected blockers")
            };
            if let Some(blocker) = rows
                .into_iter()
                .filter(|row| row.query.contains("847259010634"))
                .flat_map(|row| row.blockers)
                .next()
            {
                break blocker;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let identity = || SessionIdentity {
        pid: blocker.pid.clone(),
        user: blocker.user.clone(),
        backend_started_at: blocker.backend_started_at.clone().unwrap(),
        transaction_started_at: blocker.transaction_started_at.clone(),
    };
    let terminate = || terminate_session(app.clone(), profile.clone(), target.clone(), identity());
    assert_eq!(terminate().await.unwrap(), TerminationOutcome::Requested);
    let waited = tokio::time::timeout(std::time::Duration::from_secs(10), waiting)
        .await
        .expect("the blocked tab should continue")
        .unwrap()
        .unwrap();
    assert_eq!(waited.status, QueryStatus::Completed);

    // The tab must not run on in a new session as if its transaction survived.
    if let Ok(outcome) = run("holder", "SELECT 1".into()).await {
        assert_eq!(outcome.status, QueryStatus::Failed);
    }
    let lost = run("holder", "SELECT 1".into()).await.unwrap_err();
    assert!(lost.contains("Session was lost"), "{lost}");

    // The monitor's connection is open and the row is still on screen when
    // the profile becomes read-only.
    draft.read_only = true;
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Keep,
        None,
    )
    .await
    .unwrap();
    let refused = terminate().await.unwrap_err();
    assert!(refused.contains("read-only"), "{refused}");
}

#[tokio::test]
async fn refreshing_and_editing_a_profile_retire_editor_completions() {
    let mock = mock_app();
    let app = mock.handle();
    let invalidated = Arc::new(Mutex::new(Vec::new()));
    let seen = invalidated.clone();
    app.listen("completion-invalidated", move |event| {
        seen.lock().unwrap().push(event.payload().to_string());
    });
    let saved = crate::connections::save_connection(
        app.clone(),
        app.state(),
        crate::connections::model::example(),
        PasswordChange::Forget,
        None,
    )
    .await
    .unwrap();
    let mut draft = saved.profile.draft;
    let id = draft.id.clone().unwrap();
    super::metadata_refresh(app.clone(), app.state(), id.clone())
        .await
        .unwrap();
    draft.name.push_str(" edited");
    crate::connections::save_connection(
        app.clone(),
        app.state(),
        draft,
        PasswordChange::Keep,
        None,
    )
    .await
    .unwrap();
    let payload = serde_json::to_string(&id).unwrap();
    assert_eq!(*invalidated.lock().unwrap(), [payload.clone(), payload]);
}
