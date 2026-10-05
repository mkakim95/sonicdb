//! Acceptance against a disposable PostgreSQL server: real catalogs, real
//! overloads and real grants. Run through `scripts/test-connections-live.sh`.

use super::*;
use crate::connections::model::{ConnectionDraft, TlsMode};
use crate::metadata::model::{Expansion, MetadataKind, MetadataNode, NodeId};
use crate::metadata::postgres::PostgresCatalog;

const FIXTURE: &str = include_str!("../../../../tests/fixtures/objects/postgres.sql");
const PASSWORD: &str = "sonicdb-test-only";
const DATABASE: &str = "sonicdb";

fn live_draft() -> ConnectionDraft {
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

/// An administrator's catalog with the fixture installed.
async fn fixture() -> PostgresCatalog {
    let mut catalog = PostgresCatalog::connect(&live_draft(), PASSWORD)
        .await
        .unwrap();
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(FIXTURE)
        .await
        .unwrap();
    catalog
}

async fn limited() -> PostgresCatalog {
    let mut draft = live_draft();
    draft.username = "object_limited".into();
    PostgresCatalog::connect(&draft, PASSWORD).await.unwrap()
}

fn schema() -> ObjectScope {
    ObjectScope::schema(DATABASE, "object_fixture")
}

fn identity(node: &MetadataNode) -> (ObjectScope, ObjectIdentity) {
    match NodeId::parse(&node.id).unwrap() {
        NodeId::Object { scope, identity } => (scope, identity),
        other => panic!("not an object: {other:?}"),
    }
}

async fn list(
    catalog: &mut PostgresCatalog,
    scope: &ObjectScope,
    group: ObjectGroup,
) -> Vec<MetadataNode> {
    let (nodes, truncated) = catalog.object_children(scope, group).await.unwrap();
    assert!(!truncated, "{group:?} was truncated");
    nodes
}

fn names(nodes: &[MetadataNode]) -> Vec<String> {
    nodes.iter().map(|node| node.name.clone()).collect()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_lists_every_approved_kind_and_distinguishes_overloads() {
    let mut catalog = fixture().await;

    let functions = list(&mut catalog, &schema(), ObjectGroup::Functions).await;
    assert_eq!(
        names(&functions),
        [
            "joined",
            "lookup",
            "lookup",
            "no_args",
            "validate_ticket",
            "variadic_sum",
            "with_out"
        ]
    );
    let signature = |node: &MetadataNode| identity(node).1.signature.unwrap();
    let lookups: Vec<_> = functions
        .iter()
        .filter(|node| node.name == "lookup")
        .collect();
    let mut overloads: Vec<String> = lookups.iter().map(|node| signature(node)).collect();
    overloads.sort();
    assert_eq!(
        overloads,
        ["\"pg_catalog\".\"int4\"", "\"pg_catalog\".\"text\""]
    );
    assert_ne!(lookups[0].id, lookups[1].id);
    assert!(lookups
        .iter()
        .any(|node| node.detail == "(value integer) → integer"));
    let by_name = |name: &str| functions.iter().find(|node| node.name == name).unwrap();
    // Arrays, named defaults, OUT arguments and no arguments at all.
    assert_eq!(
        signature(by_name("variadic_sum")),
        "\"pg_catalog\".\"_int4\""
    );
    assert_eq!(
        signature(by_name("joined")),
        "\"pg_catalog\".\"_text\", \"pg_catalog\".\"text\""
    );
    assert_eq!(signature(by_name("with_out")), "\"pg_catalog\".\"int4\"");
    assert_eq!(signature(by_name("no_args")), "");
    assert!(functions
        .iter()
        .all(|node| node.kind == MetadataKind::Function
            && !node.expandable
            && node.capabilities.as_ref().is_some_and(|c| c.show_ddl)));

    let procedures = list(&mut catalog, &schema(), ObjectGroup::Procedures).await;
    assert_eq!(names(&procedures), ["touch"]);
    assert_eq!(
        identity(&procedures[0]).1.signature.unwrap(),
        "\"pg_catalog\".\"int8\", \"pg_catalog\".\"text\""
    );

    // A sequence an identity column owns cannot be dropped on its own.
    let sequences = list(&mut catalog, &schema(), ObjectGroup::Sequences).await;
    assert_eq!(names(&sequences), ["ticket", "tickets_id_seq"]);
    assert_eq!(sequences[0].detail, "bigint");
    let capabilities = |node: &MetadataNode| node.capabilities.clone().unwrap();
    assert!(capabilities(&sequences[0]).drop_sql && capabilities(&sequences[0]).edit_sql);
    assert!(!capabilities(&sequences[1]).drop_sql && capabilities(&sequences[1]).show_ddl);

    let enums = list(&mut catalog, &schema(), ObjectGroup::Enums).await;
    assert_eq!(names(&enums), ["state"]);
    assert_eq!(enums[0].detail, "3 labels");
    let domains = list(&mut catalog, &schema(), ObjectGroup::Domains).await;
    assert_eq!(names(&domains), ["positive_id"]);
    assert_eq!(domains[0].detail, "bigint");

    // Row types, array types and the multirange type are generated helpers.
    let types = list(&mut catalog, &schema(), ObjectGroup::Types).await;
    assert_eq!(names(&types), ["int_span", "point_pair"]);
    assert_eq!(types[0].kind, MetadataKind::RangeType);
    assert_eq!(types[1].kind, MetadataKind::CompositeType);

    let relation = ObjectScope::relation(DATABASE, "object_fixture", "tickets");
    let triggers = list(&mut catalog, &relation, ObjectGroup::Triggers).await;
    assert_eq!(names(&triggers), ["validate_ticket"]);
    assert!(triggers[0].detail.starts_with("BEFORE INSERT OR UPDATE"));
    // Key constraints stay in their own groups; only checks belong here.
    let constraints = list(&mut catalog, &relation, ObjectGroup::Constraints).await;
    assert_eq!(names(&constraints), ["tickets_quantity_positive"]);

    let extensions = list(
        &mut catalog,
        &ObjectScope::database(DATABASE),
        ObjectGroup::Extensions,
    )
    .await;
    assert!(names(&extensions).contains(&"file_fdw".to_string()));
    assert!(names(&extensions).contains(&"plpgsql".to_string()));

    let roles = list(&mut catalog, &ObjectScope::server(), ObjectGroup::Roles).await;
    let role = |name: &str| roles.iter().find(|node| node.name == name).unwrap();
    assert!(role("object_member").detail.contains("can log in"));
    assert!(!role("object_group").detail.contains("can log in"));
    assert!(roles.iter().all(|node| node.kind == MetadataKind::Role));

    // Relations keep their id and gain distinct kinds.
    let (relations, _) = catalog
        .children(&Expansion::Relations {
            database: Some(DATABASE.into()),
            namespace: "object_fixture".into(),
        })
        .await
        .unwrap();
    let kind = |name: &str| {
        relations
            .iter()
            .find(|node| node.name == name)
            .unwrap()
            .kind
    };
    assert_eq!(kind("tickets"), MetadataKind::Table);
    assert_eq!(kind("ticket_summary"), MetadataKind::MaterializedView);
    assert_eq!(kind("remote_rows"), MetadataKind::ForeignTable);

    // Quoted names survive the identity round trip.
    let odd = ObjectScope::schema(DATABASE, "object \"odd\" fixture");
    let oddities = list(&mut catalog, &odd, ObjectGroup::Functions).await;
    assert_eq!(names(&oddities), ["odd \"name\""]);
    let (scope, wanted) = identity(&oddities[0]);
    assert!(catalog.object(&scope, &wanted).await.is_ok());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_groups_are_fixed_rows_that_survive_a_full_listing() {
    let mut catalog = fixture().await;
    let (relations, truncated) = catalog
        .children_with_groups(&Expansion::Relations {
            database: Some(DATABASE.into()),
            namespace: "object_fixture".into(),
        })
        .await
        .unwrap();
    assert!(!truncated);
    let groups: Vec<_> = relations
        .iter()
        .filter(|node| node.kind == MetadataKind::Group)
        .collect();
    assert_eq!(
        names(
            &groups
                .iter()
                .map(|node| (*node).clone())
                .collect::<Vec<_>>()
        ),
        [
            "functions",
            "procedures",
            "sequences",
            "enums",
            "domains",
            "types"
        ]
    );
    assert!(groups
        .iter()
        .all(|node| node.expandable && node.detail.is_empty()));
    // Groups come first, so a long object listing can never push them away.
    assert!(relations[..6]
        .iter()
        .all(|node| node.kind == MetadataKind::Group));

    let (namespaces, _) = catalog
        .children_with_groups(&Expansion::Namespaces {
            database: DATABASE.into(),
        })
        .await
        .unwrap();
    assert_eq!(namespaces[0].name, "extensions");
    let (roots, _) = catalog
        .children_with_groups(&Expansion::Databases)
        .await
        .unwrap();
    assert_eq!(roots[0].name, "roles");
    assert!(roots[1..]
        .iter()
        .all(|node| node.kind == MetadataKind::Database));

    // A table lists its trigger and check groups beside the key groups.
    let (columns, _) = catalog
        .children_with_groups(&Expansion::Columns {
            database: Some(DATABASE.into()),
            namespace: "object_fixture".into(),
            relation: "tickets".into(),
        })
        .await
        .unwrap();
    let group_names: Vec<_> = columns
        .iter()
        .filter(|node| node.kind == MetadataKind::Group)
        .map(|node| node.name.as_str())
        .collect();
    assert_eq!(group_names, ["keys", "indexes", "triggers", "constraints"]);

    // A parent already at its cap reports its objects as truncated and still
    // shows every group.
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(
            "DROP SCHEMA IF EXISTS object_cap CASCADE; CREATE SCHEMA object_cap; \
             DO $$ BEGIN FOR i IN 1..1001 LOOP \
             EXECUTE format('CREATE TABLE object_cap.t%s (id int)', i); END LOOP; END $$;",
        )
        .await
        .unwrap();
    let (capped, truncated) = catalog
        .children_with_groups(&Expansion::Relations {
            database: Some(DATABASE.into()),
            namespace: "object_cap".into(),
        })
        .await
        .unwrap();
    assert!(truncated);
    assert_eq!(capped.len(), 6 + crate::metadata::model::MAX_CHILDREN);
    assert!(capped[..6]
        .iter()
        .all(|node| node.kind == MetadataKind::Group));
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("DROP SCHEMA object_cap CASCADE")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_resolve_selects_the_exact_overload_independent_of_search_path() {
    let mut catalog = fixture().await;
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("SET search_path = pg_catalog")
        .await
        .unwrap();
    let functions = list(&mut catalog, &schema(), ObjectGroup::Functions).await;
    let mut seen = Vec::new();
    for node in functions.iter().filter(|node| node.name == "lookup") {
        let (scope, wanted) = identity(node);
        let object = catalog.object(&scope, &wanted).await.unwrap();
        let expected: u32 = catalog
            .client(None)
            .await
            .unwrap()
            .query_one(
                "SELECT ($1::text)::regprocedure::oid",
                &[&format!(
                    "object_fixture.lookup({})",
                    wanted
                        .signature
                        .as_deref()
                        .unwrap()
                        .replace("\"pg_catalog\".", "")
                        .replace('"', "")
                )],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(object.oid(), expected);
        seen.push(object.oid());
    }
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), 2);

    // Named, variadic and array routines resolve by their input types alone.
    for name in ["joined", "variadic_sum", "with_out", "no_args"] {
        let node = functions.iter().find(|node| node.name == name).unwrap();
        let (scope, wanted) = identity(node);
        assert_eq!(
            catalog.object(&scope, &wanted).await.unwrap().identity(),
            &wanted
        );
    }

    // A vanished or renamed object, and a signature that names no overload,
    // are errors rather than a different object.
    let (scope, mut wanted) = identity(
        functions
            .iter()
            .find(|node| node.name == "no_args")
            .unwrap(),
    );
    wanted.signature = Some("\"pg_catalog\".\"int4\"".into());
    assert!(catalog.object(&scope, &wanted).await.is_err());
    wanted.signature = Some(String::new());
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("ALTER FUNCTION object_fixture.no_args() RENAME TO no_args_renamed")
        .await
        .unwrap();
    assert!(catalog.object(&scope, &wanted).await.is_err());
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute("DROP FUNCTION object_fixture.no_args_renamed()")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_a_limited_reader_sees_only_what_it_may_use() {
    drop(fixture().await);
    let mut reader = limited().await;
    let functions = list(&mut reader, &schema(), ObjectGroup::Functions).await;
    assert_eq!(names(&functions), ["lookup"]);
    assert_eq!(functions[0].detail, "(value integer) → integer");
    assert_eq!(
        list(&mut reader, &schema(), ObjectGroup::Enums).await.len(),
        1
    );
    assert!(list(&mut reader, &schema(), ObjectGroup::Domains)
        .await
        .is_empty());
    assert_eq!(
        names(&list(&mut reader, &schema(), ObjectGroup::Types).await),
        ["point_pair"]
    );
    assert_eq!(
        names(&list(&mut reader, &schema(), ObjectGroup::Sequences).await),
        ["ticket"]
    );

    // A column grant makes the relation readable, so its checks are listed.
    let relation = ObjectScope::relation(DATABASE, "object_fixture", "tickets");
    let constraints = list(&mut reader, &relation, ObjectGroup::Constraints).await;
    assert_eq!(names(&constraints), ["tickets_quantity_positive"]);

    // What it cannot see it cannot resolve either.
    let mut admin = fixture().await;
    let all = list(&mut admin, &schema(), ObjectGroup::Functions).await;
    let hidden = all
        .iter()
        .find(|node| {
            identity(node).1.signature.as_deref() == Some("\"pg_catalog\".\"text\"")
                && node.name == "lookup"
        })
        .unwrap();
    let (scope, wanted) = identity(hidden);
    assert!(reader.object(&scope, &wanted).await.is_err());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_the_database_picker_offers_only_real_databases() {
    drop(fixture().await);
    let offered = crate::metadata::list_databases(&live_draft(), PASSWORD, None)
        .await
        .unwrap();
    let mut catalog = PostgresCatalog::connect(&live_draft(), PASSWORD)
        .await
        .unwrap();
    let rows = catalog
        .client(None)
        .await
        .unwrap()
        .query(
            "SELECT datname FROM pg_catalog.pg_database \
             WHERE datallowconn AND NOT datistemplate \
             AND pg_catalog.has_database_privilege(oid, 'CONNECT') ORDER BY datname",
            &[],
        )
        .await
        .unwrap();
    let real: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
    let mut offered = offered;
    offered.sort();
    assert_eq!(offered, real);
    assert!(!offered.contains(&"roles".to_string()));
}
