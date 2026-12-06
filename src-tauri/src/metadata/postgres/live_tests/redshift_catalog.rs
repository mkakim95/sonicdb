//! Exercise the Redshift catalog reader with real wire NULLs from temporary SVV fixtures.
use super::live_draft;
use crate::metadata::{
    model::{Expansion, MetadataKind, NodeId},
    postgres::PostgresCatalog,
    redshift,
};

async fn catalog() -> PostgresCatalog {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    catalog.client(None).await.unwrap().batch_execute(
        "BEGIN READ WRITE;
         CREATE TEMP VIEW svv_all_tables AS
         SELECT current_database() AS database_name, 'spectrum'::text AS schema_name, t.*
         FROM (VALUES ('untyped', NULL), ('events', 'EXTERNAL TABLE')) t(table_name, table_type);
         CREATE TEMP VIEW svv_all_columns AS
         SELECT current_database() AS database_name, 'spectrum'::text AS schema_name,
                'untyped'::text AS table_name, 'id'::text AS column_name, 'integer'::text AS data_type,
                'YES'::text AS is_nullable, NULL::int AS character_maximum_length,
                NULL::int AS numeric_precision, NULL::int AS numeric_scale,
                NULL::text AS column_default, 1 AS ordinal_position;
         CREATE TEMP VIEW svv_external_columns AS
         SELECT current_database() AS redshift_database_name, 'spectrum'::text AS schemaname,
                'events'::text AS tablename, c.*
         FROM (VALUES ('id', 'bigint', NULL::int, 1), ('region', NULL, 1, 2))
              c(columnname, external_type, part_key, columnnum);
         CREATE TEMP VIEW svv_external_tables AS
         SELECT current_database() AS redshift_database_name, 'spectrum'::text AS schemaname,
                'events'::text AS tablename, 's3://fixture/events/'::text AS location, 'PARQUET'::text AS input_format;
         COMMIT;"
    ).await.unwrap();
    catalog
}

fn relation(name: &str) -> NodeId {
    NodeId::Relation {
        database: None,
        namespace: "spectrum".into(),
        relation: name.into(),
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_redshift_nullable_table_type_in_explorer() {
    let (nodes, _) = redshift::children(
        &mut catalog().await,
        &Expansion::Relations {
            database: None,
            namespace: "spectrum".into(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        nodes
            .iter()
            .map(|n| (n.name.as_str(), &n.kind))
            .collect::<Vec<_>>(),
        [
            ("events", &MetadataKind::ExternalTable),
            ("untyped", &MetadataKind::Table)
        ]
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_redshift_nullable_table_kind_in_relation_details() {
    let mut catalog = catalog().await;
    let info = redshift::relation(&mut catalog, &relation("untyped"))
        .await
        .unwrap();
    assert!(!info.view);
    assert_eq!(info.columns[0].name, "id");
    assert!(redshift::relation(&mut catalog, &relation("missing"))
        .await
        .is_err());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_redshift_nullable_external_column_type_keeps_partition_metadata() {
    let mut catalog = catalog().await;
    let info = redshift::relation(&mut catalog, &relation("events"))
        .await
        .unwrap();
    assert_eq!(
        info.columns
            .iter()
            .map(|c| (c.name.as_str(), c.data_type.as_str()))
            .collect::<Vec<_>>(),
        [("id", "bigint"), ("region", "unknown")]
    );
    assert_eq!(info.redshift.unwrap().partition_columns, ["region"]);
    let error = redshift::definition(&mut catalog, &relation("events"))
        .await
        .unwrap_err();
    assert!(error.contains("region"), "{error}");
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_redshift_constraints_keep_sparse_composite_keys_and_distinct_targets() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let client = catalog.client(None).await.unwrap();
    client.batch_execute(
        "BEGIN READ WRITE;
         CREATE SCHEMA redshift_keys;
         CREATE SCHEMA redshift_other_keys;
         CREATE TABLE redshift_keys.target (a int, removed int, c int, PRIMARY KEY (c, a));
         ALTER TABLE redshift_keys.target DROP COLUMN removed;
         CREATE TABLE redshift_other_keys.target (first int, second int, UNIQUE (first, second));
         CREATE TABLE redshift_keys.source (x int, removed int, y int, z int,
             CONSTRAINT source_pk PRIMARY KEY (z, x),
             CONSTRAINT a_foreign FOREIGN KEY (y, x) REFERENCES redshift_keys.target (c, a),
             CONSTRAINT b_foreign FOREIGN KEY (x, y) REFERENCES redshift_keys.target (c, a),
             CONSTRAINT c_foreign FOREIGN KEY (x, y) REFERENCES redshift_other_keys.target (second, first));
         ALTER TABLE redshift_keys.source DROP COLUMN removed;",
    ).await.unwrap();
    let (keys, foreign) = redshift::constraints(client, "redshift_keys", "source")
        .await
        .unwrap();
    assert_eq!(keys[0].columns, ["z", "x"]);
    assert_eq!(
        foreign
            .iter()
            .map(|key| key.name.as_str())
            .collect::<Vec<_>>(),
        ["a_foreign", "b_foreign", "c_foreign"]
    );
    assert_eq!(foreign[0].columns, ["y", "x"]);
    assert_eq!(foreign[0].target_columns, ["c", "a"]);
    assert_eq!(foreign[1].target_columns, ["c", "a"]);
    assert_eq!(foreign[2].target_namespace, "redshift_other_keys");
    assert_eq!(foreign[2].target_columns, ["second", "first"]);
    let incoming = redshift::incoming_references(client, "redshift_other_keys", "target")
        .await
        .unwrap();
    assert_eq!(incoming.len(), 1);
    assert_eq!(incoming[0].name, "c_foreign");
    assert_eq!(incoming[0].source_namespace, "redshift_keys");
    assert_eq!(incoming[0].source_relation, "source");
    assert_eq!(incoming[0].columns, ["x", "y"]);
    assert_eq!(incoming[0].target_columns, ["second", "first"]);
    client.batch_execute("ROLLBACK").await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_redshift_monitor_redacts_query_text_and_keeps_metadata() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let client = catalog.client(None).await.unwrap();
    client.batch_execute(
        "BEGIN READ WRITE;
         CREATE TEMP VIEW sys_query_history AS
         SELECT -1 AS session_id, '2026-01-01 01:00:00'::text AS start_time,
                -1 AS user_id, ' analytics  '::text AS database_name,
                123000::bigint AS elapsed_time, 'running'::text AS status,
                $$COPY events FROM 's3://example/events' CREDENTIALS 'fixture-token'$$::text AS query_text;",
    ).await.unwrap();
    let queries = redshift::active_queries(client).await.unwrap();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].id, "-1");
    assert_eq!(queries[0].user, "-1");
    assert_eq!(queries[0].database, "analytics");
    assert_eq!(queries[0].elapsed_ms, 123);
    assert_eq!(
        queries[0].query,
        "COPY events FROM 's3://example/events' CREDENTIALS /* password removed by SonicDB */"
    );
    client.batch_execute("ROLLBACK").await.unwrap();
}
