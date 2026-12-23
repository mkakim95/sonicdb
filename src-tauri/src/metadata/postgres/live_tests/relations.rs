use super::{fixture_client, live_draft};
use crate::metadata::{
    model::{Expansion, KeyGroup, NodeId},
    postgres::PostgresCatalog,
};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_relation_keys_cover_partitioned_rows_but_not_ordinary_inheritance() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let schema = format!("meta_inherits_{}", uuid::Uuid::new_v4().simple());
    let (fixture, _task) = fixture_client(&live_draft()).await;
    fixture.batch_execute(&format!(
            "CREATE SCHEMA \"{schema}\"; CREATE TABLE \"{schema}\".parent (id integer PRIMARY KEY); \
             CREATE TABLE \"{schema}\".child () INHERITS (\"{schema}\".parent); \
             INSERT INTO \"{schema}\".parent VALUES (1); INSERT INTO \"{schema}\".child VALUES (1), (1); \
             CREATE TABLE \"{schema}\".partitioned (id integer PRIMARY KEY) PARTITION BY RANGE (id); \
             CREATE TABLE \"{schema}\".part PARTITION OF \"{schema}\".partitioned FOR VALUES FROM (0) TO (10); \
             CREATE TABLE \"{schema}\".deferred (id integer PRIMARY KEY DEFERRABLE INITIALLY DEFERRED); \
             CREATE TABLE \"{schema}\".deferred_unique (id integer NOT NULL UNIQUE DEFERRABLE INITIALLY DEFERRED);"
        )).await.unwrap();
    let id = |relation: &str| NodeId::Relation {
        database: None,
        namespace: schema.clone(),
        relation: relation.into(),
    };
    let inherited = catalog.relation(&id("parent")).await.unwrap();
    assert!(!inherited.keys.is_empty());
    assert!(
        inherited.row_key.is_none(),
        "A parent key does not constrain inherited rows"
    );
    assert!(catalog
        .relation(&id("partitioned"))
        .await
        .unwrap()
        .row_key
        .is_some());
    assert!(catalog
        .relation(&id("deferred"))
        .await
        .unwrap()
        .row_key
        .is_none());
    assert!(catalog
        .relation(&id("deferred_unique"))
        .await
        .unwrap()
        .row_key
        .is_none());
    fixture
        .batch_execute(&format!("DROP SCHEMA \"{schema}\" CASCADE"))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_relation_reads_keys_foreign_keys_indexes_and_references() {
    use crate::metadata::relation;
    let draft = live_draft();
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let (fixture, _task) = fixture_client(&draft).await;
    fixture.batch_execute(
            "DROP SCHEMA IF EXISTS meta_keys CASCADE; CREATE SCHEMA meta_keys; \
             CREATE TABLE meta_keys.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
               email text NOT NULL UNIQUE, nick text); \
             CREATE TABLE meta_keys.orders (id bigserial, user_id bigint NOT NULL REFERENCES meta_keys.users(id), \
               total numeric(12,2) DEFAULT 0, doubled numeric GENERATED ALWAYS AS (total * 2) STORED, \
               CONSTRAINT orders_pk PRIMARY KEY (id)); \
             CREATE INDEX orders_user_idx ON meta_keys.orders (user_id) INCLUDE (total); \
             CREATE TABLE meta_keys.no_key (code text NOT NULL, note text); \
             CREATE UNIQUE INDEX no_key_code ON meta_keys.no_key (code); \
             CREATE TABLE meta_keys.nothing (a int, b int); \
             CREATE UNIQUE INDEX nothing_partial ON meta_keys.nothing (a) WHERE a > 0; \
             CREATE VIEW meta_keys.big_orders AS SELECT * FROM meta_keys.orders WHERE total > 100;",
        ).await.unwrap();
    let id = |relation: &str| NodeId::Relation {
        database: None,
        namespace: "meta_keys".into(),
        relation: relation.into(),
    };

    let users = catalog.relation(&id("users")).await.unwrap();
    assert_eq!(users.row_key.as_ref().unwrap().columns, vec!["id"]);
    assert_eq!(
        users.row_key.as_ref().unwrap().kind,
        relation::RowKeyKind::Primary
    );
    assert!(users.columns[0].identity_always && users.columns[0].has_default);
    assert_eq!(
        users
            .keys
            .iter()
            .map(|k| k.name.as_str())
            .collect::<Vec<_>>(),
        ["users_pkey", "users_email_key"]
    );
    assert_eq!(users.referenced_by.len(), 1);
    assert_eq!(users.referenced_by[0].source_relation, "orders");
    assert_eq!(users.referenced_by[0].columns, vec!["user_id"]);
    assert_eq!(users.referenced_by[0].target_columns, vec!["id"]);

    let orders = catalog.relation(&id("orders")).await.unwrap();
    assert_eq!(orders.row_key.as_ref().unwrap().name, "orders_pk");
    assert_eq!(orders.foreign_keys[0].target_relation, "users");
    assert_eq!(orders.foreign_keys[0].target_columns, vec!["id"]);
    let doubled = orders.columns.iter().find(|c| c.name == "doubled").unwrap();
    assert!(doubled.generated);
    let by_user = orders
        .indexes
        .iter()
        .find(|i| i.name == "orders_user_idx")
        .unwrap();
    // INCLUDE columns are not key columns.
    assert_eq!(by_user.columns, vec!["user_id"]);

    let no_key = catalog.relation(&id("no_key")).await.unwrap();
    assert_eq!(
        no_key.row_key.as_ref().unwrap().kind,
        relation::RowKeyKind::Unique
    );
    assert_eq!(no_key.row_key.as_ref().unwrap().columns, vec!["code"]);
    // A partial unique index does not identify rows.
    assert!(catalog
        .relation(&id("nothing"))
        .await
        .unwrap()
        .row_key
        .is_none());
    let view = catalog.relation(&id("big_orders")).await.unwrap();
    assert!(view.view && view.row_key.is_none());
    assert!(catalog.relation(&id("missing")).await.is_err());
    let listing = catalog
        .children(&Expansion::Columns {
            database: None,
            namespace: "meta_keys".into(),
            relation: "orders".into(),
        })
        .await
        .unwrap()
        .0;
    assert_eq!(
        listing
            .iter()
            .take(3)
            .map(|n| n.name.as_str())
            .collect::<Vec<_>>(),
        ["keys", "foreign keys", "indexes"]
    );
    assert!(listing.iter().find(|n| n.name == "id").unwrap().primary_key);
    let fks = catalog
        .children(&Expansion::Group {
            database: None,
            namespace: "meta_keys".into(),
            relation: "orders".into(),
            group: KeyGroup::ForeignKeys,
        })
        .await
        .unwrap()
        .0;
    assert_eq!(fks[0].detail, "(user_id) → meta_keys.users(id)");
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_enum_labels_respect_column_access() {
    let draft = live_draft();
    let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only")
        .await
        .unwrap();
    let schema = format!("enum_{}", uuid::Uuid::new_v4().simple());
    let id = NodeId::Relation {
        database: Some(draft.database.clone()),
        namespace: schema.clone(),
        relation: "shipments".into(),
    };
    let labels = (0..105)
        .map(|i| format!("'label{i}'"))
        .collect::<Vec<_>>()
        .join(",");
    // A rollback also removes the temporary role if an assertion closes this client.
    catalog.client(None).await.unwrap().batch_execute(&format!("BEGIN READ WRITE;
      CREATE ROLE {schema}_reader NOLOGIN;
      CREATE SCHEMA {schema};
      CREATE TYPE {schema}.status AS ENUM ('waiting', 'O''Brien', 'accepted');
      CREATE TYPE {schema}.large AS ENUM ({labels});
      CREATE TABLE {schema}.shipments (status {schema}.status, private_status {schema}.status, states {schema}.status[], note text, former {schema}.status, many {schema}.large);
      ALTER TABLE {schema}.shipments DROP COLUMN former;
      GRANT USAGE ON SCHEMA {schema} TO {schema}_reader;
      GRANT SELECT (status) ON {schema}.shipments TO {schema}_reader;")).await.unwrap();
    let many = catalog.enum_labels(&id, "many").await.unwrap();
    assert_eq!(many.len(), 101);
    assert_eq!(many[100], "label100");
    for column in ["states", "note", "former"] {
        assert!(catalog.enum_labels(&id, column).await.unwrap().is_empty());
    }
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(&format!("SET LOCAL ROLE {schema}_reader"))
        .await
        .unwrap();
    let visible = catalog.enum_labels(&id, "status").await;
    let hidden = catalog.enum_labels(&id, "private_status").await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("RESET ROLE; ROLLBACK")
        .await
        .unwrap();
    assert_eq!(visible.unwrap(), ["waiting", "O'Brien", "accepted"]);
    assert!(hidden.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_authoring_preserves_composite_key_order() {
    let mut catalog = PostgresCatalog::connect(&live_draft(), "sonicdb-test-only")
        .await
        .unwrap();
    let schema = format!("authoring_{}", uuid::Uuid::new_v4().simple());
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(&format!(
            "BEGIN READ WRITE;
         CREATE SCHEMA {schema};
         CREATE TABLE {schema}.users (id int, tenant int, PRIMARY KEY (tenant, id));
         CREATE TABLE {schema}.orders (id int, user_id int, tenant int, PRIMARY KEY (tenant, id),
           FOREIGN KEY (tenant, user_id) REFERENCES {schema}.users (tenant, id));"
        ))
        .await
        .unwrap();
    let orders = catalog
        .relation(&NodeId::Relation {
            database: None,
            namespace: schema,
            relation: "orders".into(),
        })
        .await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("ROLLBACK")
        .await
        .unwrap();
    let orders = orders.unwrap();
    assert_eq!(orders.row_key.unwrap().columns, ["tenant", "id"]);
    assert_eq!(orders.foreign_keys[0].columns, ["tenant", "user_id"]);
    assert_eq!(orders.foreign_keys[0].target_columns, ["tenant", "id"]);
}
