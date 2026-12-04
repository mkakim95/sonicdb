//! The designer's reading of real tables on disposable servers. Run with
//! `bash scripts/test-connections-live.sh --server live_designer_`. Set
//! SONICDB_UPDATE_DESIGNER_FIXTURES=1 to rewrite a golden file, then review
//! its diff by hand before committing it.

use super::{IdentityKind, IndexPart, TableStructure};
use crate::connections::model::{ConnectionDraft, TlsMode};
use crate::metadata::model::NodeId;
use crate::metadata::postgres::PostgresCatalog;

const POSTGRES_FIXTURE: &str = include_str!("../../../../tests/fixtures/designer/postgres.sql");
const PASSWORD: &str = "sonicdb-test-only";
pub(crate) const DATABASE: &str = "sonicdb";

pub(crate) fn postgres_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "sonicdb".into();
    draft.database = DATABASE.into();
    draft.tls_mode = TlsMode::Disable;
    draft
}

pub(crate) async fn postgres_fixture() -> PostgresCatalog {
    let mut catalog = PostgresCatalog::connect(&postgres_draft(), PASSWORD)
        .await
        .unwrap();
    let fixture = catalog.client(None).await.unwrap();
    // Fixture setup needs DDL on this connection. Designer reads still open
    // their own read-only snapshot.
    fixture
        .batch_execute("SET default_transaction_read_only TO off")
        .await
        .unwrap();
    fixture.batch_execute(POSTGRES_FIXTURE).await.unwrap();
    catalog
}

pub(crate) fn relation(name: &str) -> NodeId {
    NodeId::Relation {
        database: Some(DATABASE.into()),
        namespace: "designer_fixture".into(),
        relation: name.into(),
    }
}

/// Compare with a committed golden file, or rewrite it when asked to.
pub(crate) fn golden(name: &str, structure: &TableStructure) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/designer")
        .join(name);
    let actual = serde_json::to_string_pretty(structure).unwrap() + "\n";
    if std::env::var_os("SONICDB_UPDATE_DESIGNER_FIXTURES").is_some() {
        std::fs::write(&path, &actual).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(
        actual, expected,
        "{name} differs; rewrite it with SONICDB_UPDATE_DESIGNER_FIXTURES=1 and review the diff"
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_reads_columns_keys_and_indexes_exactly() {
    let mut catalog = postgres_fixture().await;
    let orders = catalog.table_structure(&relation("orders")).await.unwrap();
    let names: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "id",
            "customer_id",
            "Status",
            "total",
            "note",
            "created_at",
            "total_cents",
            "заметка"
        ]
    );
    let column = |name: &str| orders.columns.iter().find(|c| c.name == name).unwrap();
    assert_eq!(column("id").identity, Some(IdentityKind::ByDefault));
    assert_eq!(column("id").default_expression, None);
    assert_eq!(
        column("Status").default_expression.as_deref(),
        Some("'new'::text")
    );
    assert_eq!(
        column("note").collation.as_deref(),
        Some("pg_catalog.\"C\"")
    );
    assert!(column("total_cents").generated.is_some());
    assert_eq!(column("total_cents").default_expression, None);
    assert_eq!(
        column("total").comment.as_deref(),
        Some("Gross, it's in EUR")
    );
    assert_eq!(column("заметка").data_type, "character varying(40)");
    assert_eq!(orders.comment.as_deref(), Some("Customer orders"));
    assert!(orders.owned);

    let key = |name: &str| orders.keys.iter().find(|k| k.name == name).unwrap();
    assert!(key("orders_pkey").primary && key("orders_pkey").editable);
    assert!(key("orders_pkey").referenced, "order_lines references it");
    assert!(
        !key("orders_note_unique").editable,
        "DEFERRABLE is not expressible"
    );
    assert_eq!(
        orders.foreign_keys[0].on_delete,
        super::ForeignKeyAction::Cascade
    );
    assert!(orders.foreign_keys[0].editable);
    assert_eq!(orders.checks[0].name, "orders_total_check");

    let index = |name: &str| orders.indexes.iter().find(|i| i.name == name).unwrap();
    assert_eq!(
        index("orders_created_idx").parts,
        [IndexPart::Column("created_at".into())]
    );
    assert!(index("orders_created_idx").editable);
    assert!(matches!(
        &index("orders_status_lower_idx").parts[..],
        [IndexPart::Expression(_)]
    ));
    assert!(index("orders_status_lower_idx").predicate.is_some());
    assert!(index("orders_status_lower_idx").editable);
    assert!(
        index("orders_note_pattern_idx").editable,
        "operator classes are editable and preserved"
    );
    assert!(
        orders.indexes.iter().all(|i| i.name != "orders_pkey"),
        "constraint indexes are keys"
    );
    golden("postgres-orders.json", &orders);

    let bookings = catalog
        .table_structure(&relation("bookings"))
        .await
        .unwrap();
    assert_eq!(bookings.constraints.len(), 1);
    let events = catalog.table_structure(&relation("events")).await.unwrap();
    assert_eq!(events.partition_key.as_deref(), Some("RANGE (at)"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_refuses_partitions_views_and_missing_tables() {
    let mut catalog = postgres_fixture().await;
    for (name, expected) in [
        ("events_2026", "partition"),
        ("order_view", "ordinary and partitioned tables"),
        ("no_such_table", "no longer exists"),
    ] {
        let error = catalog.table_structure(&relation(name)).await.unwrap_err();
        assert!(error.contains(expected), "{name}: {error}");
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_keeps_unique_indexes_referenced_by_self_foreign_keys() {
    let mut catalog = postgres_fixture().await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "CREATE TABLE designer_fixture.self_reference (id integer, parent_id integer); \
         CREATE UNIQUE INDEX self_reference_id_idx ON designer_fixture.self_reference (id); \
         ALTER TABLE designer_fixture.self_reference ADD CONSTRAINT self_reference_fk \
         FOREIGN KEY (parent_id) REFERENCES designer_fixture.self_reference (id)",
        )
        .await
        .unwrap();
    let structure = catalog
        .table_structure(&relation("self_reference"))
        .await
        .unwrap();
    assert_eq!(structure.foreign_keys.len(), 1);
    assert_eq!(structure.indexes.len(), 1);
    assert_eq!(structure.indexes[0].name, "self_reference_id_idx");
    assert!(structure.indexes[0].unique && structure.indexes[0].editable);
    assert_eq!(structure.indexes[0].parts, [IndexPart::Column("id".into())]);
}

pub(crate) use clickhouse_live::draft as clickhouse_draft;
pub(crate) mod clickhouse_live {
    use super::golden;
    use crate::connections::model::{ConnectionDraft, Engine, TlsMode};
    use crate::metadata::clickhouse::ClickHouseCatalog;
    use crate::metadata::model::NodeId;

    const FIXTURE: &str = include_str!("../../../../tests/fixtures/designer/clickhouse.sql");
    const PASSWORD: &str = "sonicdb-test-only";

    pub(crate) fn draft() -> ConnectionDraft {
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
        draft
    }

    async fn execute(sql: &str) {
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(format!("http://127.0.0.1:{}/", draft().port))
            .header("X-ClickHouse-User", "sonicdb")
            .header("X-ClickHouse-Key", PASSWORD)
            .body(sql.to_string())
            .send()
            .await
            .unwrap();
        let status = response.status();
        assert!(
            status.is_success(),
            "{sql}: {}",
            response.text().await.unwrap()
        );
    }

    pub(crate) async fn fixture() -> ClickHouseCatalog {
        for statement in FIXTURE.split(";\n").filter(|s| !s.trim().is_empty()) {
            execute(statement).await;
        }
        ClickHouseCatalog::connect(&draft(), PASSWORD)
            .await
            .unwrap()
    }

    fn table(name: &str) -> NodeId {
        NodeId::Relation {
            database: None,
            namespace: "designer_fixture".into(),
            relation: name.into(),
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_designer_clickhouse_reads_columns_keys_and_skipping_indexes() {
        let catalog = fixture().await;
        let events = catalog.table_structure(&table("events")).await.unwrap();
        let column = |name: &str| events.columns.iter().find(|c| c.name == name).unwrap();
        assert!(column("id").locked.is_some() && column("at").locked.is_some());
        assert!(column("kind").locked.is_none());
        assert_eq!(column("kind").default_kind.as_deref(), Some("DEFAULT"));
        assert_eq!(
            column("kind").default_expression.as_deref(),
            Some("'click'")
        );
        assert_eq!(column("kind").comment.as_deref(), Some("Event kind"));
        assert_eq!(column("payload").codec.as_deref(), Some("ZSTD(3)"));
        assert_eq!(column("day").default_kind.as_deref(), Some("MATERIALIZED"));
        assert_eq!(events.indexes[0].granularity, Some(4));
        assert_eq!(events.comment.as_deref(), Some("Click stream"));
        assert_eq!(events.clickhouse.as_ref().unwrap().sorting_key, "id, at");
        golden("clickhouse-events.json", &events);

        let error = catalog
            .table_structure(&table("log_only"))
            .await
            .unwrap_err();
        assert!(error.contains("MergeTree"), "{error}");
        assert!(catalog
            .column_types()
            .await
            .unwrap()
            .iter()
            .any(|name| name == "LowCardinality"));
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_column_drop_dependencies() {
    let mut catalog = postgres_fixture().await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "CREATE VIEW designer_fixture.orders_view AS SELECT total FROM designer_fixture.orders",
        )
        .await
        .unwrap();
    let structure = catalog.table_structure(&relation("orders")).await.unwrap();
    let deps = structure.column_dependencies.unwrap();
    let has = |column: &str, kind: &str, name: &str, automatic| {
        deps.iter().any(|d| {
            d.column == column && d.kind == kind && d.name == name && d.automatic == automatic
        })
    };
    assert!(has("total", "checks", "orders_total_check", true));
    assert!(has("total", "indexes", "orders_status_lower_idx", true));
    assert!(has("total", "columns", "total_cents", false));
    assert!(has("total", "external", "orders_view", false));
    assert!(has("id", "external", "order_lines_order_id_fkey", false));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_reads_advanced_index_options_and_schema_names() {
    let mut catalog = postgres_fixture().await;
    catalog.client(None).await.unwrap().batch_execute("CREATE INDEX CONCURRENTLY orders_advanced_idx ON designer_fixture.orders (lower(\"Status\") text_pattern_ops DESC NULLS LAST) INCLUDE (created_at)").await.unwrap();
    let structure = catalog.table_structure(&relation("orders")).await.unwrap();
    let index = structure
        .indexes
        .iter()
        .find(|i| i.name == "orders_advanced_idx")
        .unwrap();
    assert!(index.editable);
    assert_eq!(
        index.parts,
        [IndexPart::Expression("lower(\"Status\")".into())]
    );
    let options = &index.options.as_ref().unwrap()[0];
    assert_eq!(options.order.as_deref(), Some("DESC"));
    assert_eq!(options.nulls.as_deref(), Some("LAST"));
    assert_eq!(options.operator_class.as_deref(), Some("text_pattern_ops"));
    assert_eq!(index.include.as_ref().unwrap(), &["created_at"]);
    let names = structure.relation_names.as_ref().unwrap();
    assert!(
        names.contains(&"orders".into())
            && names.contains(&"orders_advanced_idx".into())
            && names.contains(&"customers_pkey".into())
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_limits_schema_names_and_keeps_the_table_and_foreign_key_target() {
    let mut catalog = postgres_fixture().await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "DO $fixture$ BEGIN
          FOR i IN 1..1010 LOOP
            EXECUTE 'CREATE SEQUENCE designer_fixture.aa_designer_name_' || i;
          END LOOP;
        END $fixture$;",
        )
        .await
        .unwrap();
    let structure = catalog.table_structure(&relation("orders")).await.unwrap();
    let names = structure.relation_names.unwrap();
    assert_eq!(names.len(), 1000);
    assert!(names.iter().any(|name| name == "orders"));
    assert!(names.iter().any(|name| name == "customers"));
}
