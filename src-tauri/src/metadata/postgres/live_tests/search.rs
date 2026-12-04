use super::{fixture_client, live_draft};
use crate::{
    connections::model::ConnectionDraft,
    metadata::{
        model::{MetadataKind, NodeId},
        postgres::{PostgresCatalog, MAX_OPEN_DATABASES},
    },
};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_search_matches_objects_and_columns_and_keeps_wildcards_literal() {
    let draft = live_draft();
    let (fixture, _task) = fixture_client(&draft).await;
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    fixture
        .batch_execute(
            "DROP SCHEMA IF EXISTS meta_search CASCADE; \
                 CREATE SCHEMA meta_search; \
                 CREATE TABLE meta_search.orders (order_ref text); \
                 CREATE TABLE meta_search.\"100%_rate\" (value int);",
        )
        .await
        .unwrap();

    let result = catalog.search("order", &[], false, false).await.unwrap();
    assert!(!result.truncated);
    assert!(result.hits.iter().any(|hit| hit.object == "orders"
        && hit.column.is_none()
        && hit.kind == MetadataKind::Table));
    assert!(result
        .hits
        .iter()
        .any(|hit| hit.column.as_deref() == Some("order_ref") && hit.kind == MetadataKind::Column));

    // Escaped wildcards match the literal name, not everything.
    let literal = catalog
        .search("100%_rate", &[], false, false)
        .await
        .unwrap();
    assert_eq!(literal.hits.len(), 1);
    assert_eq!(literal.hits[0].object, "100%_rate");
    // The same characters unescaped would match far more than one object.
    assert!(!catalog
        .search("100", &[], false, false)
        .await
        .unwrap()
        .hits
        .is_empty());

    fixture
        .batch_execute("DROP SCHEMA meta_search CASCADE;")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_wide_search_reuses_pooled_connections_and_preserves_scope_order() {
    let draft = live_draft();
    let (fixture, _task) = fixture_client(&draft).await;
    let databases: Vec<_> = (0..MAX_OPEN_DATABASES + 2)
        .map(|index| format!("search_pool_{index}"))
        .collect();
    for database in &databases {
        fixture
            .batch_execute(&format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)"))
            .await
            .unwrap();
        fixture
            .batch_execute(&format!("CREATE DATABASE {database}"))
            .await
            .unwrap();
        let (client, _task) = fixture_client(&ConnectionDraft {
            database: database.clone(),
            ..draft.clone()
        })
        .await;
        client
            .batch_execute("CREATE TABLE public.wide_search_hit(id int)")
            .await
            .unwrap();
    }

    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    for database in &databases[..MAX_OPEN_DATABASES] {
        catalog.client(Some(database)).await.unwrap();
    }
    let pids = || async {
        fixture.query("SELECT pid FROM pg_stat_activity WHERE application_name = 'SonicDB metadata' AND datname LIKE 'search_pool_%'", &[]).await.unwrap().into_iter().map(|row| row.get::<_, i32>(0)).collect::<std::collections::HashSet<_>>()
    };
    let warmed = pids().await;
    for _ in 0..2 {
        let found = catalog
            .search("wide_search_hit", &databases, true, false)
            .await
            .unwrap();
        assert_eq!(found.scope, databases);
        assert_eq!(
            found
                .hits
                .iter()
                .filter_map(|hit| hit.database.clone())
                .collect::<Vec<_>>(),
            databases
        );
        assert!(found.failures.is_empty());
    }
    assert_eq!(
        warmed.intersection(&pids().await).count(),
        MAX_OPEN_DATABASES - 1,
        "wide searches reconnected browsing databases"
    );
    drop(catalog);
    let mut cold = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    cold.client(Some("postgres")).await.unwrap();
    cold.client(Some("template1")).await.unwrap();
    cold.search("wide_search_hit", &databases, true, false)
        .await
        .unwrap();
    assert_eq!(cold.open.len(), MAX_OPEN_DATABASES - 1);
    assert!(cold
        .open
        .iter()
        .all(|open| databases.contains(&open.database)));
    drop(cold);
    for database in &databases {
        fixture
            .batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)"))
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_search_covers_every_database_it_is_given_and_ddl_reads_back() {
    let draft = live_draft();
    let (fixture, _task) = fixture_client(&draft).await;
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    for statement in [
        "DROP DATABASE IF EXISTS meta_goto WITH (FORCE)",
        "CREATE DATABASE meta_goto",
        "DROP SCHEMA IF EXISTS meta_ddl CASCADE",
    ] {
        fixture.batch_execute(statement).await.unwrap();
    }
    fixture
        .batch_execute(
            "CREATE SCHEMA meta_ddl; \
                 CREATE TABLE meta_ddl.accounts (id bigint PRIMARY KEY); \
                 CREATE TABLE meta_ddl.\"Invoice Lines\" (\
                   id bigint GENERATED ALWAYS AS IDENTITY, \
                   account_id bigint NOT NULL REFERENCES meta_ddl.accounts(id), \
                   amount numeric(12,2) DEFAULT 0 CHECK (amount >= 0), \
                   doubled numeric GENERATED ALWAYS AS (amount * 2) STORED, \
                   note text, \
                   CONSTRAINT invoice_lines_pk PRIMARY KEY (id)); \
                 CREATE INDEX invoice_lines_note ON meta_ddl.\"Invoice Lines\" (note); \
                 CREATE VIEW meta_ddl.big_lines AS \
                   SELECT id, amount FROM meta_ddl.\"Invoice Lines\" WHERE amount > 100;",
        )
        .await
        .unwrap();
    let (other, _other_task) = fixture_client(&ConnectionDraft {
        database: "meta_goto".into(),
        ..draft.clone()
    })
    .await;
    other
        .batch_execute("CREATE TABLE public.invoice_archive (invoice_id bigint);")
        .await
        .unwrap();

    // Given nothing, search stays in the profile's own database.
    let own = catalog.search("invoice", &[], true, false).await.unwrap();
    assert_eq!(own.scope, vec!["sonicdb".to_string()]);
    assert!(own.hits.iter().all(|hit| hit.object != "invoice_archive"));
    // Given the databases open in the tree, it covers each of them, and a
    // database that cannot be opened is left out rather than failing all.
    let databases = vec![
        "sonicdb".to_string(),
        "meta_goto".to_string(),
        "meta_missing".to_string(),
    ];
    let both = catalog
        .search("invoice", &databases, true, false)
        .await
        .unwrap();
    assert_eq!(
        both.scope,
        vec!["sonicdb".to_string(), "meta_goto".to_string()]
    );
    let found: Vec<(Option<&str>, &str)> = both
        .hits
        .iter()
        .map(|hit| (hit.database.as_deref(), hit.object.as_str()))
        .collect();
    assert!(
        found.contains(&(Some("sonicdb"), "Invoice Lines")),
        "{found:?}"
    );
    assert!(
        found.contains(&(Some("meta_goto"), "invoice_archive")),
        "{found:?}"
    );
    // Objects only: the `invoice_id` column is not a hit of its own.
    assert!(both.hits.iter().all(|hit| hit.column.is_none()));
    assert!(both
        .failures
        .iter()
        .any(
            |failure| failure.database.as_deref() == Some("meta_missing")
                && failure.group == "database"
        ));
    assert!(catalog
        .search("invoice", &["meta_missing".to_string()], true, false)
        .await
        .is_err());

    let table = catalog
        .ddl(&NodeId::Relation {
            database: Some("sonicdb".into()),
            namespace: "meta_ddl".into(),
            relation: "Invoice Lines".into(),
        })
        .await
        .unwrap();
    for part in [
        "CREATE TABLE meta_ddl.\"Invoice Lines\" (",
        "    id bigint GENERATED ALWAYS AS IDENTITY NOT NULL",
        "    account_id bigint NOT NULL",
        "    amount numeric(12,2) DEFAULT 0",
        "    doubled numeric GENERATED ALWAYS AS ((amount * (2)::numeric)) STORED",
        "    CONSTRAINT invoice_lines_pk PRIMARY KEY (id)",
        "REFERENCES meta_ddl.accounts(id)",
        "CHECK (amount >= 0::numeric)",
        "CREATE INDEX invoice_lines_note ON meta_ddl.\"Invoice Lines\" USING btree (note);",
    ] {
        assert!(table.contains(part), "missing {part:?} in\n{table}");
    }
    // The primary key's own index is the constraint, not a second entry.
    assert!(!table.contains("CREATE UNIQUE INDEX"), "{table}");
    let view = catalog
        .ddl(&NodeId::Relation {
            database: Some("sonicdb".into()),
            namespace: "meta_ddl".into(),
            relation: "big_lines".into(),
        })
        .await
        .unwrap();
    assert!(
        view.starts_with("CREATE VIEW meta_ddl.big_lines AS\n"),
        "{view}"
    );
    assert!(view.contains("amount > 100"), "{view}");
    assert!(catalog
        .ddl(&NodeId::Relation {
            database: Some("sonicdb".into()),
            namespace: "meta_ddl".into(),
            relation: "absent".into(),
        })
        .await
        .is_err());

    drop(other);
    drop(catalog);
    fixture
        .batch_execute("DROP SCHEMA meta_ddl CASCADE;")
        .await
        .unwrap();
    fixture
        .batch_execute("DROP DATABASE meta_goto WITH (FORCE)")
        .await
        .unwrap();
}
