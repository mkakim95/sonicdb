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
