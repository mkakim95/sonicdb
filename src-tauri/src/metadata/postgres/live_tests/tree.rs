use super::{fixture_client, live_draft};
use crate::{
    connections::model::ConnectionDraft,
    metadata::{
        model::{Expansion, MetadataKind, NodeId, MAX_CHILDREN},
        objects::{ObjectGroup, ObjectScope},
        postgres::{PostgresCatalog, MAX_OPEN_DATABASES},
    },
};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_root_lists_the_servers_databases_and_each_one_is_browsed_on_its_own_connection() {
    let draft = live_draft();
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    // CREATE/DROP DATABASE cannot run inside a transaction block, and the
    // simple protocol wraps a multi-statement batch in one, so each
    // statement is sent on its own.
    let mut ddl = vec![
        "DROP DATABASE IF EXISTS meta_other WITH (FORCE)".to_string(),
        "DROP ROLE IF EXISTS sonicdb_db_reader".to_string(),
        "CREATE DATABASE meta_other".to_string(),
        // A role that is not a superuser: every privilege test passes for
        // one, so only a plain role can show what CONNECT filters out.
        "CREATE ROLE sonicdb_db_reader LOGIN PASSWORD 'sonicdb-test-only'".to_string(),
        "REVOKE CONNECT ON DATABASE meta_other FROM PUBLIC".to_string(),
    ];
    // More databases than one profile keeps connections to.
    for index in 1..=MAX_OPEN_DATABASES {
        ddl.push(format!(
            "DROP DATABASE IF EXISTS meta_pool_{index} WITH (FORCE)"
        ));
        ddl.push(format!("CREATE DATABASE meta_pool_{index}"));
    }
    for statement in &ddl {
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(statement)
            .await
            .unwrap();
    }

    let (databases, truncated) = catalog.children(&Expansion::Databases).await.unwrap();
    assert!(!truncated);
    assert!(databases
        .iter()
        .all(|node| node.kind == MetadataKind::Database && node.expandable));
    let names: Vec<&str> = databases.iter().map(|node| node.name.as_str()).collect();
    assert!(names.contains(&"sonicdb") && names.contains(&"meta_other"));
    // A template is not a database to browse, and one that refuses
    // connections cannot be read at all.
    assert!(
        !names.contains(&"template0") && !names.contains(&"template1"),
        "listed a template database: {names:?}"
    );
    // The one the session is in is named, because browsing another does
    // not move where statements run.
    assert_eq!(
        databases
            .iter()
            .filter(|node| !node.detail.is_empty())
            .map(|node| (node.name.as_str(), node.detail.as_str()))
            .collect::<Vec<_>>(),
        vec![("sonicdb", "queries run here")]
    );

    // A role without CONNECT does not get a node it could never open.
    let mut reader_draft = draft.clone();
    reader_draft.username = "sonicdb_db_reader".into();
    let mut reader = PostgresCatalog::connect(&reader_draft, "sonicdb-test-only")
        .await
        .unwrap();
    let (visible, _) = reader.children(&Expansion::Databases).await.unwrap();
    let visible: Vec<&str> = visible.iter().map(|node| node.name.as_str()).collect();
    assert!(
        visible.contains(&"sonicdb") && !visible.contains(&"meta_other"),
        "a database this role cannot open was listed: {visible:?}"
    );
    drop(reader);

    // Objects in another database are only reachable on a connection to
    // it, which the catalog opens for the expansion that asks.
    let (fixture, _task) = fixture_client(&ConnectionDraft {
        database: "meta_other".into(),
        ..draft.clone()
    })
    .await;
    fixture
        .batch_execute("CREATE SCHEMA elsewhere; CREATE TABLE elsewhere.parcels (id bigint);")
        .await
        .unwrap();

    let (schemas, _) = catalog
        .children(&Expansion::Namespaces {
            database: "meta_other".into(),
        })
        .await
        .unwrap();
    assert!(schemas
        .iter()
        .any(|node| node.name == "elsewhere" && node.kind == MetadataKind::Namespace));
    let (relations, _) = catalog
        .children(&Expansion::Relations {
            database: Some("meta_other".into()),
            namespace: "elsewhere".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        relations
            .iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        vec!["parcels"]
    );
    assert_eq!(
        relations[0].id,
        NodeId::Relation {
            database: Some("meta_other".into()),
            namespace: "elsewhere".into(),
            relation: "parcels".into(),
        }
        .encode()
    );
    // The same schema name in the profile's own database is a different
    // listing, and the tree must not answer one with the other.
    let (own, _) = catalog
        .children(&Expansion::Namespaces {
            database: "sonicdb".into(),
        })
        .await
        .unwrap();
    assert!(own.iter().all(|node| node.name != "elsewhere"));

    // Browsing past the bound drops the least recently used connection
    // rather than holding one per database on a server full of them.
    for index in 1..=MAX_OPEN_DATABASES {
        catalog
            .children(&Expansion::Namespaces {
                database: format!("meta_pool_{index}"),
            })
            .await
            .unwrap();
    }
    assert_eq!(catalog.open.len(), MAX_OPEN_DATABASES);
    assert_eq!(
        catalog
            .open
            .iter()
            .map(|open| open.database.as_str())
            .collect::<Vec<_>>(),
        (1..=MAX_OPEN_DATABASES)
            .map(|index| format!("meta_pool_{index}"))
            .collect::<Vec<_>>(),
        "the oldest connections must be the ones that were dropped"
    );
    // The profile's own database was dropped with them and simply opens
    // again when it is asked for.
    let (own, _) = catalog
        .children(&Expansion::Namespaces {
            database: "sonicdb".into(),
        })
        .await
        .unwrap();
    assert!(own.iter().any(|node| node.name == "public"));

    // A profile that chose its databases sees those and nothing else, and
    // a name that is no longer on the server is simply not a row.
    let mut narrowed = draft.clone();
    narrowed.databases = vec![
        "meta_other".into(),
        "meta_pool_1".into(),
        "meta_gone".into(),
    ];
    let mut picker = PostgresCatalog::connect(&narrowed, "sonicdb-test-only")
        .await
        .unwrap();
    let (chosen, truncated) = picker.children(&Expansion::Databases).await.unwrap();
    assert!(!truncated);
    assert_eq!(
        chosen
            .iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        vec!["meta_other", "meta_pool_1"],
        "the tree must show the chosen databases, and only those that exist"
    );
    // The picker itself asks the same connection for everything, because a
    // choice cannot be made from a list narrowed by the previous choice.
    picker.list_every_database();
    let (offered, _) = picker.children(&Expansion::Databases).await.unwrap();
    assert!(offered.len() > chosen.len());
    assert!(offered.iter().any(|node| node.name == "sonicdb"));
    drop(picker);

    drop(fixture);
    let mut cleanup = vec![
        "DROP DATABASE meta_other WITH (FORCE)".to_string(),
        "DROP ROLE sonicdb_db_reader".to_string(),
    ];
    for index in 1..=MAX_OPEN_DATABASES {
        cleanup.push(format!("DROP DATABASE meta_pool_{index} WITH (FORCE)"));
    }
    for statement in &cleanup {
        catalog
            .client(None)
            .await
            .unwrap()
            .batch_execute(statement)
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_tree_is_lazy_exact_and_bound() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "DROP SCHEMA IF EXISTS meta_probe CASCADE; \
                 CREATE SCHEMA meta_probe; \
                 CREATE TABLE meta_probe.\"or ders\" (id bigint, total numeric(20,4)); \
                 CREATE VIEW meta_probe.recent AS SELECT 1 AS one;",
        )
        .await
        .unwrap();

    let (namespaces, truncated) = catalog
        .children(&Expansion::Namespaces {
            database: "sonicdb".into(),
        })
        .await
        .unwrap();
    assert!(!truncated);
    assert!(namespaces.iter().all(|node| !node.name.starts_with("pg_")
        && node.name != "information_schema"
        && node.kind == MetadataKind::Namespace));
    assert!(namespaces.iter().any(|node| node.name == "meta_probe"));

    let (relations, _) = catalog
        .children(&Expansion::Relations {
            database: Some("sonicdb".into()),
            namespace: "meta_probe".into(),
        })
        .await
        .unwrap();
    let kinds: Vec<_> = relations
        .iter()
        .map(|node| (node.name.as_str(), node.kind))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("or ders", MetadataKind::Table),
            ("recent", MetadataKind::View)
        ]
    );

    let (columns, _) = catalog
        .children(&Expansion::Columns {
            database: Some("sonicdb".into()),
            namespace: "meta_probe".into(),
            relation: "or ders".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        columns
            .iter()
            .map(|node| (node.name.as_str(), node.detail.as_str()))
            .collect::<Vec<_>>(),
        vec![("id", "bigint"), ("total", "numeric(20,4)")]
    );
    assert!(columns.iter().all(|node| !node.expandable));

    // A hostile name is data, so it simply matches nothing.
    let (none, _) = catalog
        .children(&Expansion::Relations {
            database: Some("sonicdb".into()),
            namespace: "meta_probe'; DROP SCHEMA meta_probe CASCADE; --".into(),
        })
        .await
        .unwrap();
    assert!(none.is_empty());
    assert!(!catalog
        .children(&Expansion::Relations {
            database: Some("sonicdb".into()),
            namespace: "meta_probe".into()
        })
        .await
        .unwrap()
        .0
        .is_empty());

    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("DROP SCHEMA meta_probe CASCADE;")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_column_grants_keep_their_table_and_only_granted_columns_visible() {
    let mut admin = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    admin
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "DROP SCHEMA IF EXISTS grant_probe CASCADE; \
                 DROP ROLE IF EXISTS sonicdb_column_reader; \
                 CREATE SCHEMA grant_probe; \
                 CREATE TABLE grant_probe.payroll (id bigint, salary numeric, note text); \
                 CREATE TABLE grant_probe.ungranted (id bigint); \
                 CREATE ROLE sonicdb_column_reader LOGIN PASSWORD 'sonicdb-test-only'; \
                 GRANT USAGE ON SCHEMA grant_probe TO sonicdb_column_reader; \
                 GRANT SELECT (id, salary) ON grant_probe.payroll TO sonicdb_column_reader;",
        )
        .await
        .unwrap();

    let mut draft = live_draft();
    draft.username = "sonicdb_column_reader".into();
    let mut reader = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();

    // A column grant makes the table readable, so hiding it would hide an
    // object this role can query.
    let (relations, _) = reader
        .children(&Expansion::Relations {
            database: Some("sonicdb".into()),
            namespace: "grant_probe".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        relations
            .iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        vec!["payroll"],
        "a table granted by column must be listed, and one granted nothing must not"
    );

    // The columns it cannot read stay hidden.
    let (columns, _) = reader
        .children(&Expansion::Columns {
            database: Some("sonicdb".into()),
            namespace: "grant_probe".into(),
            relation: "payroll".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        columns
            .iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        vec!["id", "salary"]
    );

    let found = reader.search("payroll", &[], false, false).await.unwrap();
    assert!(found.hits.iter().any(|hit| hit.object == "payroll"));
    let hidden = reader.search("ungranted", &[], false, false).await.unwrap();
    assert!(hidden.hits.is_empty());
    let note = reader.search("note", &[], false, false).await.unwrap();
    assert!(note
        .hits
        .iter()
        .all(|hit| hit.column.as_deref() != Some("note")));

    drop(reader);
    admin
        .client(None)
        .await
        .unwrap()
        .batch_execute("DROP SCHEMA grant_probe CASCADE; DROP ROLE sonicdb_column_reader;")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_trigger_catalog_denial_preserves_columns_and_keys() {
    let draft = live_draft();
    let mut admin = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    admin
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "CREATE SCHEMA catalog_isolation_regression; \
             CREATE TABLE catalog_isolation_regression.tickets (id integer PRIMARY KEY); \
             CREATE ROLE catalog_isolation_reader LOGIN PASSWORD 'sonicdb-test-only'; \
             GRANT USAGE ON SCHEMA catalog_isolation_regression TO catalog_isolation_reader; \
             GRANT SELECT ON catalog_isolation_regression.tickets TO catalog_isolation_reader; \
             REVOKE SELECT ON pg_catalog.pg_trigger FROM PUBLIC;",
        )
        .await
        .unwrap();
    let mut reader = PostgresCatalog::connect(
        &ConnectionDraft {
            username: "catalog_isolation_reader".into(),
            ..draft
        },
        "sonicdb-test-only",
    )
    .await
    .unwrap();
    let listing = reader
        .children_with_groups(&Expansion::Columns {
            database: Some("sonicdb".into()),
            namespace: "catalog_isolation_regression".into(),
            relation: "tickets".into(),
        })
        .await;
    let trigger_error = reader
        .object_children(
            &ObjectScope::relation("sonicdb", "catalog_isolation_regression", "tickets"),
            ObjectGroup::Triggers,
        )
        .await;
    // Restore global catalog permissions before asserting, including when
    // the behavior under test is broken, so later fixture tests stay isolated.
    admin
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "GRANT SELECT ON pg_catalog.pg_trigger TO PUBLIC; \
             DROP SCHEMA catalog_isolation_regression CASCADE; \
             DROP OWNED BY catalog_isolation_reader; DROP ROLE catalog_isolation_reader;",
        )
        .await
        .unwrap();
    let (nodes, _) = listing.expect("columns and key groups remain available");
    assert!(nodes
        .iter()
        .any(|node| node.name == "id" && node.kind == MetadataKind::Column));
    assert!(nodes
        .iter()
        .any(|node| node.name == "keys" && node.detail == "1"));
    assert!(nodes
        .iter()
        .any(|node| node.name == "triggers" && node.detail == "Unavailable"));
    assert!(trigger_error.is_err());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_listing_is_capped_and_reports_truncation() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let mut ddl = String::from(
        "DROP SCHEMA IF EXISTS meta_wide CASCADE; CREATE SCHEMA meta_wide; \
             CREATE TABLE meta_wide.base ();",
    );
    for index in 0..=MAX_CHILDREN {
        ddl.push_str(&format!(
            "CREATE VIEW meta_wide.v{index} AS SELECT {index} AS n;"
        ));
    }
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(&ddl)
        .await
        .unwrap();

    let (nodes, truncated) = catalog
        .children(&Expansion::Relations {
            database: Some("sonicdb".into()),
            namespace: "meta_wide".into(),
        })
        .await
        .unwrap();
    assert!(truncated);
    assert_eq!(nodes.len(), MAX_CHILDREN);

    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("DROP SCHEMA meta_wide CASCADE;")
        .await
        .unwrap();
}
