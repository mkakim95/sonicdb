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
    assert_eq!(names(&types), ["int_span", "labelled", "point_pair"]);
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
        ["labelled", "point_pair"]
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

fn object_id(
    scope: &ObjectScope,
    kind: MetadataKind,
    name: &str,
    signature: Option<&str>,
) -> NodeId {
    NodeId::Object {
        scope: scope.clone(),
        identity: ObjectIdentity {
            kind,
            name: name.into(),
            signature: signature.map(Into::into),
        },
    }
}

async fn sequence_position(catalog: &mut PostgresCatalog) -> (i64, bool) {
    let row = catalog
        .client(None)
        .await
        .unwrap()
        .query_one(
            "SELECT last_value, is_called FROM object_fixture.ticket",
            &[],
        )
        .await
        .unwrap();
    (row.get(0), row.get(1))
}

async fn run(catalog: &mut PostgresCatalog, sql: &str) {
    catalog
        .client(None)
        .await
        .unwrap()
        .batch_execute(sql)
        .await
        .unwrap_or_else(|error| panic!("{sql}\n{error:?}"));
}

/// Statements of a script that are not comments.
fn statements(sql: &str) -> String {
    sql.lines()
        .filter(|line| !line.trim_start().starts_with("--"))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_definitions_replay_into_a_clean_schema_and_read_back_identically() {
    let mut catalog = fixture().await;
    run(&mut catalog, "CREATE SCHEMA object_replay").await;
    let fixture_schema = schema();
    let replay_schema = ObjectScope::schema(DATABASE, "object_replay");
    // Every dependency a definition names is created before it, in order.
    let mut originals: Vec<(NodeId, String)> = Vec::new();
    let mut ids: Vec<NodeId> = Vec::new();
    for group in [
        ObjectGroup::Enums,
        ObjectGroup::Domains,
        ObjectGroup::Types,
        ObjectGroup::Sequences,
    ] {
        for node in list(&mut catalog, &fixture_schema, group).await {
            // The identity sequence is created with its table.
            if node.name != "tickets_id_seq" {
                ids.push(NodeId::parse(&node.id).unwrap());
            }
        }
    }
    ids.push(NodeId::Relation {
        database: Some(DATABASE.into()),
        namespace: "object_fixture".into(),
        relation: "tickets".into(),
    });
    for group in [ObjectGroup::Functions, ObjectGroup::Procedures] {
        for node in list(&mut catalog, &fixture_schema, group).await {
            ids.push(NodeId::parse(&node.id).unwrap());
        }
    }
    for relation in ["ticket_summary", "remote_rows"] {
        ids.push(NodeId::Relation {
            database: Some(DATABASE.into()),
            namespace: "object_fixture".into(),
            relation: relation.into(),
        });
    }
    for id in &ids {
        let definition = catalog.ddl(id).await.unwrap();
        assert!(!definition.trim().is_empty());
        originals.push((id.clone(), definition));
    }
    for (_, definition) in &originals {
        run(
            &mut catalog,
            &definition.replace("object_fixture", "object_replay"),
        )
        .await;
    }
    for (id, original) in &originals {
        let replayed_id = match id {
            NodeId::Object { identity, .. } => NodeId::Object {
                scope: replay_schema.clone(),
                identity: identity.clone(),
            },
            NodeId::Relation {
                database, relation, ..
            } => NodeId::Relation {
                database: database.clone(),
                namespace: "object_replay".into(),
                relation: relation.clone(),
            },
            other => panic!("{other:?}"),
        };
        let replayed = catalog.ddl(&replayed_id).await.unwrap();
        assert_eq!(
            replayed.replace("object_replay", "object_fixture"),
            *original,
            "{id:?} did not read back identically"
        );
    }
    // The native pieces really are in the replayed schema.
    let count: i64 = catalog
        .client(None)
        .await
        .unwrap()
        .query_one(
            "SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n \
             ON n.oid = p.pronamespace WHERE n.nspname = 'object_replay'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert!(count >= 7);
    run(&mut catalog, "DROP SCHEMA object_replay CASCADE").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_dependent_definitions_round_trip_through_their_exact_drops() {
    let mut catalog = fixture().await;
    let tickets = ObjectScope::relation(DATABASE, "object_fixture", "tickets");
    let entry = |group: crate::metadata::model::KeyGroup, name: &str| NodeId::Entry {
        database: Some(DATABASE.into()),
        namespace: "object_fixture".into(),
        relation: "tickets".into(),
        group,
        name: name.into(),
    };
    use crate::metadata::model::KeyGroup;
    let cases = [
        object_id(&tickets, MetadataKind::Trigger, "validate_ticket", None),
        object_id(
            &tickets,
            MetadataKind::Constraint,
            "tickets_quantity_positive",
            None,
        ),
        entry(KeyGroup::Indexes, "tickets_status_idx"),
        // A constraint-owned index drops through its constraint.
        entry(KeyGroup::Indexes, "tickets_pkey"),
        entry(KeyGroup::Keys, "tickets_pkey"),
        object_id(
            &ObjectScope::database(DATABASE),
            MetadataKind::Extension,
            "file_fdw",
            None,
        ),
        object_id(
            &ObjectScope::server(),
            MetadataKind::Role,
            "object_member",
            None,
        ),
    ];
    for id in cases {
        let before = catalog.ddl(&id).await.unwrap();
        let drop = catalog
            .object_sql(&id, ObjectAction::Drop, None)
            .await
            .unwrap();
        assert!(!drop.sql.to_lowercase().contains("cascade"), "{}", drop.sql);
        // Extensions have dependents here, so a plain drop must be refused by
        // the server rather than silently cascading.
        if matches!(&id, NodeId::Object { identity, .. } if identity.kind == MetadataKind::Extension)
        {
            let refused = catalog
                .client(None)
                .await
                .unwrap()
                .batch_execute(&drop.sql)
                .await;
            assert!(refused.is_err(), "the extension drop cascaded");
            assert_eq!(catalog.ddl(&id).await.unwrap(), before);
            continue;
        }
        run(&mut catalog, &drop.sql).await;
        assert!(catalog.ddl(&id).await.is_err(), "{id:?} survived its drop");
        // The definition recreates the object, and reads back the same.
        run(&mut catalog, &statements(&before)).await;
        assert_eq!(catalog.ddl(&id).await.unwrap(), before, "{id:?}");
    }
    // Role membership options survive the round trip.
    let role = catalog
        .ddl(&object_id(
            &ObjectScope::server(),
            MetadataKind::Role,
            "object_member",
            None,
        ))
        .await
        .unwrap();
    assert!(role.contains("GRANT \"object_group\" TO \"object_member\" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;"), "{role}");
    assert!(role.contains("LOGIN") && role.contains("-- Role attributes"));
    assert!(!role.to_lowercase().contains("password '"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_actions_target_exact_overloads_owners_and_names() {
    let mut catalog = fixture().await;
    let functions = list(&mut catalog, &schema(), ObjectGroup::Functions).await;
    let integer = functions
        .iter()
        .find(|node| {
            node.name == "lookup"
                && identity(node).1.signature.as_deref() == Some("\"pg_catalog\".\"int4\"")
        })
        .unwrap();
    let drop = catalog
        .object_sql(
            &NodeId::parse(&integer.id).unwrap(),
            ObjectAction::Drop,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        statements(&drop.sql).trim(),
        "DROP FUNCTION \"object_fixture\".\"lookup\"(\"pg_catalog\".\"int4\");"
    );
    assert_eq!(drop.title, "Drop function lookup");
    assert_eq!(drop.database, DATABASE);
    run(&mut catalog, &drop.sql).await;
    // The other overload is intact.
    let remaining: Vec<_> = list(&mut catalog, &schema(), ObjectGroup::Functions)
        .await
        .into_iter()
        .filter(|node| node.name == "lookup")
        .collect();
    assert_eq!(remaining.len(), 1);
    assert_eq!(
        identity(&remaining[0]).1.signature.as_deref(),
        Some("\"pg_catalog\".\"text\"")
    );

    // A routine with no arguments, and Unicode and quoted names.
    let no_args = object_id(&schema(), MetadataKind::Function, "no_args", Some(""));
    let sql = catalog
        .object_sql(&no_args, ObjectAction::Drop, None)
        .await
        .unwrap()
        .sql;
    assert_eq!(
        statements(&sql).trim(),
        "DROP FUNCTION \"object_fixture\".\"no_args\"();"
    );
    run(&mut catalog, &sql).await;
    let unicode = ObjectScope::schema(DATABASE, "ünï schéma");
    let unicode_functions = list(&mut catalog, &unicode, ObjectGroup::Functions).await;
    assert_eq!(names(&unicode_functions), ["fünc"]);
    let sql = catalog
        .object_sql(
            &NodeId::parse(&unicode_functions[0].id).unwrap(),
            ObjectAction::Drop,
            None,
        )
        .await
        .unwrap()
        .sql;
    run(&mut catalog, &sql).await;
    let odd = ObjectScope::schema(DATABASE, "object \"odd\" fixture");
    let odd_function = list(&mut catalog, &odd, ObjectGroup::Functions).await;
    let sql = catalog
        .object_sql(
            &NodeId::parse(&odd_function[0].id).unwrap(),
            ObjectAction::Drop,
            None,
        )
        .await
        .unwrap()
        .sql;
    assert!(
        sql.contains("\"object \"\"odd\"\" fixture\".\"odd \"\"name\"\"\""),
        "{sql}"
    );
    run(&mut catalog, &sql).await;

    // An identity-owned sequence has no lifecycle of its own.
    let identity_sequence = object_id(&schema(), MetadataKind::Sequence, "tickets_id_seq", None);
    for action in [ObjectAction::Drop, ObjectAction::Edit] {
        let error = catalog
            .object_sql(&identity_sequence, action, None)
            .await
            .unwrap_err();
        assert!(error.contains("identity column"), "{error}");
    }
    // It still has a definition that explains who owns it.
    assert!(catalog
        .ddl(&identity_sequence)
        .await
        .unwrap()
        .contains("identity column"));

    // Creating needs no server round trip and runs nothing.
    let group = NodeId::ObjectGroup {
        scope: schema(),
        group: ObjectGroup::Types,
    };
    let created = catalog
        .object_sql(&group, ObjectAction::Create, Some(MetadataKind::RangeType))
        .await
        .unwrap();
    assert!(created
        .sql
        .contains("CREATE TYPE \"object_fixture\".\"new_range\" AS RANGE"));
    assert_eq!(created.title, "Create range type");
    assert!(catalog
        .object_sql(&group, ObjectAction::Create, None)
        .await
        .is_err());
    run(&mut catalog, &created.sql).await;
    // A stale object is an error rather than a script for something else.
    assert!(catalog
        .object_sql(&no_args, ObjectAction::Edit, None)
        .await
        .is_err());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_reading_a_definition_leaves_a_sequence_where_it_was() {
    let mut catalog = fixture().await;
    run(&mut catalog, "SELECT nextval('object_fixture.ticket')").await;
    let before = sequence_position(&mut catalog).await;
    let id = object_id(&schema(), MetadataKind::Sequence, "ticket", None);
    let definition = catalog.ddl(&id).await.unwrap();
    assert!(definition.contains("START WITH 17") && definition.contains("CACHE 3"));
    let _ = catalog
        .object_sql(&id, ObjectAction::Edit, None)
        .await
        .unwrap();
    assert_eq!(sequence_position(&mut catalog).await, before);
    // The cache reserved 17..19, so the stored position is the last of them.
    assert_eq!(before, (19, true));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_composite_collations_and_domain_attributes_are_kept() {
    let mut catalog = fixture().await;
    let composite = catalog
        .ddl(&object_id(
            &schema(),
            MetadataKind::CompositeType,
            "labelled",
            None,
        ))
        .await
        .unwrap();
    assert!(
        composite.contains("\"name\" text COLLATE \"pg_catalog\".\"C\""),
        "{composite}"
    );
    assert!(
        composite.contains("\"amount\" numeric(10,2)"),
        "{composite}"
    );
    run(&mut catalog, "CREATE DOMAIN object_fixture.tagged AS text COLLATE \"C\" DEFAULT 'x' NOT NULL CHECK (VALUE <> '')").await;
    let domain = catalog
        .ddl(&object_id(&schema(), MetadataKind::Domain, "tagged", None))
        .await
        .unwrap();
    assert!(domain.contains("COLLATE \"pg_catalog\".\"C\""), "{domain}");
    assert!(
        domain.contains("DEFAULT 'x'::text") && domain.contains("NOT NULL"),
        "{domain}"
    );
    assert!(domain.contains("CHECK (VALUE <> ''::text)"), "{domain}");
}

/// Turn one commented alternative of a template into a statement.
fn choose(script: &str, needle: &str) -> String {
    let line = script
        .lines()
        .find(|line| line.starts_with("-- ") && line.contains(needle))
        .unwrap_or_else(|| panic!("no alternative containing {needle}:\n{script}"));
    line.trim_start_matches("-- ").to_string()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_edit_scripts_run_as_generated_or_with_one_chosen_alternative() {
    let mut catalog = fixture().await;
    run(
        &mut catalog,
        "CREATE VIEW object_fixture.recent AS SELECT 1 AS one",
    )
    .await;
    let tickets = ObjectScope::relation(DATABASE, "object_fixture", "tickets");
    let relation = |name: &str| NodeId::Relation {
        database: Some(DATABASE.into()),
        namespace: "object_fixture".into(),
        relation: name.into(),
    };
    async fn edit(catalog: &mut PostgresCatalog, id: &NodeId) -> String {
        catalog
            .object_sql(id, ObjectAction::Edit, None)
            .await
            .unwrap()
            .sql
    }

    // Replaceable objects: native replacement DDL, edited and run.
    let lookup = object_id(
        &schema(),
        MetadataKind::Function,
        "lookup",
        Some("\"pg_catalog\".\"int4\""),
    );
    let sql = edit(&mut catalog, &lookup).await;
    assert!(sql.contains("CREATE OR REPLACE FUNCTION"));
    run(
        &mut catalog,
        &sql.replace("SELECT value", "SELECT value + 1"),
    )
    .await;
    let row = catalog
        .client(None)
        .await
        .unwrap()
        .query_one("SELECT object_fixture.lookup(1)", &[])
        .await
        .unwrap();
    assert_eq!(row.get::<_, i32>(0), 2);
    let sql = edit(&mut catalog, &relation("recent")).await;
    assert!(sql.contains("CREATE OR REPLACE VIEW"));
    run(&mut catalog, &sql.replace("1 AS one", "2 AS one")).await;
    let trigger = object_id(&tickets, MetadataKind::Trigger, "validate_ticket", None);
    let sql = edit(&mut catalog, &trigger).await;
    assert!(statements(&sql).contains("CREATE OR REPLACE TRIGGER"));
    run(&mut catalog, &sql).await;
    run(&mut catalog, &choose(&sql, "DISABLE TRIGGER")).await;
    assert!(catalog
        .ddl(&trigger)
        .await
        .unwrap()
        .contains("currently disabled"));
    run(&mut catalog, &choose(&sql, "ENABLE TRIGGER")).await;

    // Settings templates re-assert the current state and run unchanged.
    for id in [
        object_id(&schema(), MetadataKind::Sequence, "ticket", None),
        object_id(
            &ObjectScope::server(),
            MetadataKind::Role,
            "object_member",
            None,
        ),
    ] {
        let sql = edit(&mut catalog, &id).await;
        assert!(!statements(&sql).trim().is_empty());
        run(&mut catalog, &sql).await;
    }
    let sequence = edit(
        &mut catalog,
        &object_id(&schema(), MetadataKind::Sequence, "ticket", None),
    )
    .await;
    run(&mut catalog, &choose(&sequence, "RESTART WITH")).await;
    run(&mut catalog, &choose(&sequence, "OWNED BY NONE")).await;
    let role = edit(
        &mut catalog,
        &object_id(
            &ObjectScope::server(),
            MetadataKind::Role,
            "object_member",
            None,
        ),
    )
    .await;
    run(&mut catalog, &choose(&role, "REVOKE")).await;
    run(
        &mut catalog,
        &choose(&role, "GRANT \"group_role\"").replace("group_role", "object_group"),
    )
    .await;

    // ALTER-only objects: choose one alternative and fill its placeholder.
    let alternatives = [
        (
            object_id(&schema(), MetadataKind::Enum, "state", None),
            "ADD VALUE 'new_label';",
            "new_label",
            "later",
        ),
        (
            object_id(&schema(), MetadataKind::Domain, "positive_id", None),
            "SET DEFAULT",
            "0",
            "1",
        ),
        (
            object_id(&schema(), MetadataKind::CompositeType, "point_pair", None),
            "ADD ATTRIBUTE",
            "\"new_attribute\"",
            "\"z\"",
        ),
        (
            object_id(&schema(), MetadataKind::RangeType, "int_span", None),
            "RENAME TO",
            "\"new_name\"",
            "\"int_span_renamed\"",
        ),
        (
            object_id(
                &tickets,
                MetadataKind::Constraint,
                "tickets_quantity_positive",
                None,
            ),
            "RENAME CONSTRAINT",
            "\"new_name\"",
            "\"tickets_quantity_ok\"",
        ),
        (
            NodeId::Entry {
                database: Some(DATABASE.into()),
                namespace: "object_fixture".into(),
                relation: "tickets".into(),
                group: crate::metadata::model::KeyGroup::Indexes,
                name: "tickets_status_idx".into(),
            },
            "RENAME TO",
            "\"new_name\"",
            "\"tickets_state_idx\"",
        ),
        (
            object_id(
                &ObjectScope::database(DATABASE),
                MetadataKind::Extension,
                "file_fdw",
                None,
            ),
            "UPDATE;",
            "UPDATE;",
            "UPDATE;",
        ),
        (
            relation("tickets"),
            "ADD COLUMN",
            "\"new_column\"",
            "\"note\"",
        ),
        (
            relation("ticket_summary"),
            "RENAME TO",
            "\"new_name\"",
            "\"ticket_totals\"",
        ),
        (
            relation("remote_rows"),
            "ADD COLUMN",
            "\"new_column\"",
            "\"extra\"",
        ),
    ];
    for (id, needle, placeholder, value) in alternatives {
        let sql = edit(&mut catalog, &id).await;
        assert!(statements(&sql).trim().is_empty(), "{id:?}: {sql}");
        let chosen = choose(&sql, needle).replace(placeholder, value);
        run(&mut catalog, &chosen).await;
    }
    // The renames and additions took effect.
    let labels: Vec<String> = catalog
        .client(None)
        .await
        .unwrap()
        .query(
            "SELECT unnest(enum_range(NULL::object_fixture.state))::text",
            &[],
        )
        .await
        .unwrap()
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert_eq!(labels, ["new", "ready", "done", "later"]);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_every_create_starter_runs_once_its_placeholders_are_named() {
    let mut catalog = fixture().await;
    // A rerun against the same server starts without the extension it installs.
    run(
        &mut catalog,
        "DROP EXTENSION IF EXISTS pg_trgm; DROP ROLE IF EXISTS new_role",
    )
    .await;
    let db = DATABASE.to_string();
    let schema_id = NodeId::Namespace {
        database: Some(db.clone()),
        namespace: "object_fixture".into(),
    };
    let table_id = NodeId::Relation {
        database: Some(db.clone()),
        namespace: "object_fixture".into(),
        relation: "tickets".into(),
    };
    let group = |scope: ObjectScope, group| NodeId::ObjectGroup { scope, group };
    let starters = [
        (group(schema(), ObjectGroup::Functions), None, vec![]),
        (group(schema(), ObjectGroup::Procedures), None, vec![]),
        (group(schema(), ObjectGroup::Sequences), None, vec![]),
        (group(schema(), ObjectGroup::Enums), None, vec![]),
        (group(schema(), ObjectGroup::Domains), None, vec![]),
        (
            group(schema(), ObjectGroup::Types),
            Some(MetadataKind::CompositeType),
            vec![],
        ),
        (
            group(schema(), ObjectGroup::Types),
            Some(MetadataKind::RangeType),
            vec![],
        ),
        (schema_id.clone(), Some(MetadataKind::Table), vec![]),
        (schema_id.clone(), Some(MetadataKind::View), vec![]),
        (
            schema_id.clone(),
            Some(MetadataKind::MaterializedView),
            vec![],
        ),
        (
            schema_id.clone(),
            Some(MetadataKind::ForeignTable),
            vec![
                ("\"server_name\"", "object_files"),
                (";", " OPTIONS (filename '/dev/null', format 'csv');"),
            ],
        ),
        (
            table_id.clone(),
            Some(MetadataKind::Trigger),
            vec![("\"trigger_function_name\"", "validate_ticket")],
        ),
        (
            table_id.clone(),
            Some(MetadataKind::Constraint),
            vec![("column_name", "quantity")],
        ),
        (
            table_id.clone(),
            Some(MetadataKind::Key),
            vec![("column_name", "quantity")],
        ),
        (
            table_id.clone(),
            Some(MetadataKind::ForeignKey),
            vec![("column_name", "id"), ("\"referenced_table\"", "tickets")],
        ),
        (
            table_id.clone(),
            Some(MetadataKind::Index),
            vec![("column_name", "quantity")],
        ),
        (
            group(ObjectScope::database(DATABASE), ObjectGroup::Extensions),
            None,
            vec![("\"extension_name\"", "pg_trgm")],
        ),
        (
            group(ObjectScope::server(), ObjectGroup::Roles),
            None,
            vec![],
        ),
    ];
    for (container, kind, fills) in starters {
        let prepared = catalog
            .object_sql(&container, ObjectAction::Create, kind)
            .await
            .unwrap_or_else(|error| panic!("{container:?} {kind:?}: {error}"));
        assert_eq!(prepared.database, DATABASE);
        let mut sql = prepared.sql;
        for (placeholder, value) in fills {
            sql = sql.replace(placeholder, value);
        }
        run(&mut catalog, &sql).await;
    }
    // Nothing was created by generating a script: only the runs above did.
    let created: i64 = catalog
        .client(None)
        .await
        .unwrap()
        .query_one(
            "SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n \
             ON n.oid = c.relnamespace WHERE n.nspname = 'object_fixture' AND c.relname LIKE 'new\\_%'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert!(created >= 4);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_objects_postgres_search_finds_objects_with_exact_paths_and_searches_roles_once() {
    let mut catalog = fixture().await;
    run(
        &mut catalog,
        "DROP DATABASE IF EXISTS object_other WITH (FORCE)",
    )
    .await;
    run(&mut catalog, "CREATE DATABASE object_other").await;
    catalog
        .client(Some("object_other"))
        .await
        .unwrap()
        .batch_execute(
            "CREATE FUNCTION public.lookup_other() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
        )
        .await
        .unwrap();
    let databases = vec![DATABASE.to_string(), "object_other".to_string()];

    let found = catalog
        .search("lookup", &databases, false, false)
        .await
        .unwrap();
    assert!(found.failures.is_empty(), "{:?}", found.failures);
    assert_eq!(found.scope, databases);
    let lookups: Vec<_> = found
        .hits
        .iter()
        .filter(|hit| hit.kind == MetadataKind::Function)
        .collect();
    // Both overloads in one database and the function in the other.
    assert_eq!(
        lookups
            .iter()
            .filter(|hit| hit.database.as_deref() == Some(DATABASE))
            .count(),
        2
    );
    assert_eq!(
        lookups
            .iter()
            .filter(|hit| hit.database.as_deref() == Some("object_other"))
            .count(),
        1
    );
    let mut ids: Vec<_> = lookups
        .iter()
        .map(|hit| hit.path.last().unwrap().clone())
        .collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 3, "overloads must stay distinct hits");
    let hit = lookups
        .iter()
        .find(|hit| hit.detail == "(value text) → text")
        .unwrap();
    assert_eq!(hit.path.len(), 4);
    assert_eq!(
        hit.path[0],
        NodeId::Database {
            database: DATABASE.into()
        }
        .encode()
    );
    assert_eq!(
        NodeId::parse(&hit.path[2]).unwrap(),
        NodeId::ObjectGroup {
            scope: schema(),
            group: ObjectGroup::Functions
        }
    );
    let NodeId::Object { identity, .. } = NodeId::parse(&hit.path[3]).unwrap() else {
        panic!("not an object")
    };
    assert_eq!(
        identity.signature.as_deref(),
        Some("\"pg_catalog\".\"text\"")
    );

    // Roles belong to the server: found once, however many databases are open.
    let roles = catalog
        .search("object_", &databases, false, false)
        .await
        .unwrap();
    let role_hits: Vec<_> = roles
        .hits
        .iter()
        .filter(|hit| hit.kind == MetadataKind::Role)
        .collect();
    let mut role_names: Vec<_> = role_hits.iter().map(|hit| hit.object.clone()).collect();
    role_names.sort();
    let mut distinct = role_names.clone();
    distinct.dedup();
    assert_eq!(role_names, distinct, "a role was searched more than once");
    assert!(role_names.contains(&"object_member".to_string()));
    let member = role_hits
        .iter()
        .find(|hit| hit.object == "object_member")
        .unwrap();
    assert_eq!(member.database, None);
    assert_eq!(
        member.path,
        vec![
            NodeId::ObjectGroup {
                scope: ObjectScope::server(),
                group: ObjectGroup::Roles
            }
            .encode(),
            NodeId::Object {
                scope: ObjectScope::server(),
                identity: ObjectIdentity {
                    kind: MetadataKind::Role,
                    name: "object_member".into(),
                    signature: None
                }
            }
            .encode(),
        ]
    );

    // Triggers, extensions and checks hang below their own parents.
    let trigger = catalog
        .search("validate", &databases, false, false)
        .await
        .unwrap();
    let trigger_hit = trigger
        .hits
        .iter()
        .find(|hit| hit.kind == MetadataKind::Trigger)
        .unwrap();
    assert_eq!(trigger_hit.path.len(), 5);
    assert_eq!(
        trigger_hit.path[2],
        NodeId::Relation {
            database: Some(DATABASE.into()),
            namespace: "object_fixture".into(),
            relation: "tickets".into()
        }
        .encode()
    );
    let extension = catalog
        .search("file_fdw", &databases, false, false)
        .await
        .unwrap();
    let ext = extension
        .hits
        .iter()
        .find(|hit| hit.kind == MetadataKind::Extension)
        .unwrap();
    assert_eq!(ext.database.as_deref(), Some(DATABASE));
    assert_eq!(ext.path.len(), 3);

    // Go to Table and old callers see relations only: no objects, no columns.
    for (objects_only, relations_only) in [(true, false), (false, true)] {
        let tables = catalog
            .search("ticket", &databases, objects_only, relations_only)
            .await
            .unwrap();
        assert!(!tables.hits.is_empty());
        assert!(
            tables.hits.iter().all(|hit| matches!(
                hit.kind,
                MetadataKind::Table
                    | MetadataKind::View
                    | MetadataKind::MaterializedView
                    | MetadataKind::ForeignTable
            )),
            "{:?}",
            tables.hits.iter().map(|h| h.kind).collect::<Vec<_>>()
        );
    }
    // The general search still finds columns and the table together.
    let general = catalog
        .search("quantity", &databases, false, false)
        .await
        .unwrap();
    assert!(general
        .hits
        .iter()
        .any(|hit| hit.kind == MetadataKind::Column));
    assert!(general
        .hits
        .iter()
        .any(|hit| hit.kind == MetadataKind::Constraint));

    // A limited reader sees only what it may use.
    let mut reader = limited().await;
    let visible = reader
        .search("lookup", &[DATABASE.to_string()], false, false)
        .await
        .unwrap();
    assert_eq!(
        visible
            .hits
            .iter()
            .filter(|hit| hit.kind == MetadataKind::Function)
            .count(),
        1
    );
    run(
        &mut catalog,
        "DROP DATABASE IF EXISTS object_other WITH (FORCE)",
    )
    .await;
}

mod clickhouse_live {
    use super::*;
    use crate::connections::model::Engine;
    use crate::metadata::clickhouse::ClickHouseCatalog;

    const FIXTURE: &str = include_str!("../../../../tests/fixtures/objects/clickhouse.sql");

    fn draft() -> ConnectionDraft {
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

    async fn execute(sql: &str) -> String {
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
        let body = response.text().await.unwrap();
        assert!(status.is_success(), "{sql}: {body}");
        body
    }

    async fn catalog() -> ClickHouseCatalog {
        for statement in FIXTURE.split(";\n") {
            let statement: String = statement
                .lines()
                .filter(|line| !line.trim_start().starts_with("--"))
                .collect::<Vec<_>>()
                .join("\n");
            if !statement.trim().is_empty() {
                execute(&statement).await;
            }
        }
        ClickHouseCatalog::connect(&draft(), PASSWORD)
            .await
            .unwrap()
    }

    async fn group(
        catalog: &ClickHouseCatalog,
        scope: &ObjectScope,
        group: ObjectGroup,
    ) -> Vec<MetadataNode> {
        let (nodes, truncated) = catalog.object_children(scope, group).await.unwrap();
        assert!(!truncated);
        nodes
    }

    fn id(scope: &ObjectScope, kind: MetadataKind, name: &str) -> NodeId {
        NodeId::Object {
            scope: scope.clone(),
            identity: ObjectIdentity {
                kind,
                name: name.into(),
                signature: None,
            },
        }
    }

    fn by_name<'a>(nodes: &'a [MetadataNode], name: &str) -> &'a MetadataNode {
        nodes
            .iter()
            .find(|node| node.name == name)
            .unwrap_or_else(|| panic!("{name} not in {:?}", names(nodes)))
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_objects_clickhouse_lists_sql_and_configuration_objects_with_their_origin() {
        let catalog = catalog().await;
        let server = ObjectScope::server();
        let functions = group(&catalog, &server, ObjectGroup::Functions).await;
        let sql = by_name(&functions, "object_lookup");
        assert_eq!(sql.detail, "SQL");
        assert!(sql.capabilities.as_ref().unwrap().drop_sql);
        let executable = by_name(&functions, "object_executable");
        assert_eq!(executable.detail, "executable");
        let caps = executable.capabilities.as_ref().unwrap();
        assert!(caps.show_ddl && !caps.edit_sql && !caps.drop_sql);

        let users = group(&catalog, &server, ObjectGroup::Users).await;
        assert!(
            by_name(&users, "object_user")
                .capabilities
                .as_ref()
                .unwrap()
                .drop_sql
        );
        for configured in ["object_config_user", "sonicdb"] {
            let node = by_name(&users, configured);
            assert!(node.detail.starts_with("configuration"), "{}", node.detail);
            assert!(!node.capabilities.as_ref().unwrap().drop_sql);
        }
        let roles = group(&catalog, &server, ObjectGroup::Roles).await;
        assert!(names(&roles).contains(&"object_reader".to_string()));

        let default = ObjectScope::database("default");
        let dictionaries = group(&catalog, &default, ObjectGroup::Dictionaries).await;
        assert!(
            by_name(&dictionaries, "object_dictionary")
                .capabilities
                .as_ref()
                .unwrap()
                .edit_sql
        );
        assert!(!names(&dictionaries).contains(&"object_config_dictionary".to_string()));
        let configuration = group(&catalog, &server, ObjectGroup::Dictionaries).await;
        let file = by_name(&configuration, "object_config_dictionary");
        assert!(file.detail.starts_with("configuration"));
        assert!(!file.capabilities.as_ref().unwrap().edit_sql);

        // Dictionaries are not tables: they leave the relation listing, and a
        // materialized view is its own kind.
        let (relations, _) = catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "default".into(),
            })
            .await
            .unwrap();
        assert!(names(&relations).contains(&"object_source".to_string()));
        assert!(!names(&relations).contains(&"object_dictionary".to_string()));
        assert_eq!(
            by_name(&relations, "object_dictionary_table").kind,
            MetadataKind::Table
        );
        let dictionary_table = NodeId::Relation {
            database: None,
            namespace: "default".into(),
            relation: "object_dictionary_table".into(),
        };
        let definition = catalog.ddl(&dictionary_table).await.unwrap();
        assert!(definition.starts_with("CREATE TABLE"), "{definition}");
        let table_hits = catalog
            .search("object_dictionary_table", true, true)
            .await
            .unwrap();
        assert!(table_hits
            .hits
            .iter()
            .any(|hit| hit.object == "object_dictionary_table" && hit.kind == MetadataKind::Table));
        let (probe, _) = catalog
            .children(&Expansion::Relations {
                database: None,
                namespace: "object_probe".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            by_name(&probe, "event_totals").kind,
            MetadataKind::MaterializedView
        );
        assert_eq!(by_name(&probe, "events").kind, MetadataKind::Table);
        // Groups hang off the server and each database, ahead of the rows.
        let (root, _) = catalog
            .children_with_groups(&Expansion::Databases)
            .await
            .unwrap();
        assert_eq!(
            names(&root[..4]),
            ["functions", "users", "roles", "dictionaries"]
        );
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_objects_clickhouse_definitions_hide_secrets_even_when_the_server_would_show_them()
    {
        let catalog = catalog().await;
        // The disposable server may display secrets and this account holds the
        // grant, so a request that asks for them gets the password: the guard
        // is exercised against a real leak, with that same account.
        let leaked = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(format!(
                "http://127.0.0.1:{}/?format_display_secrets_in_show_and_select=1",
                draft().port
            ))
            .header("X-ClickHouse-User", "object_config_user")
            .header("X-ClickHouse-Key", "fixture-only")
            .body("SHOW CREATE DICTIONARY default.object_dictionary")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(leaked.contains("sonicdb-test-only"), "{leaked}");
        let mut permitted = draft();
        permitted.username = "object_config_user".into();
        let permitted = ClickHouseCatalog::connect(&permitted, "fixture-only")
            .await
            .unwrap();

        let default = ObjectScope::database("default");
        let dictionary = permitted
            .ddl(&id(&default, MetadataKind::Dictionary, "object_dictionary"))
            .await
            .unwrap();
        assert!(
            dictionary.starts_with("CREATE DICTIONARY default.object_dictionary"),
            "{dictionary}"
        );
        assert!(dictionary.contains("[HIDDEN]") && !dictionary.contains("sonicdb-test-only"));
        let server = ObjectScope::server();
        let function = catalog
            .ddl(&id(&server, MetadataKind::Function, "object_lookup"))
            .await
            .unwrap();
        assert!(function.starts_with("CREATE FUNCTION object_lookup AS"));
        let user = catalog
            .ddl(&id(&server, MetadataKind::User, "object_user"))
            .await
            .unwrap();
        assert!(user.contains("CREATE USER object_user") && !user.contains("fixture-only"));
        assert!(user.contains("not a complete restore script"));
        let role = catalog
            .ddl(&id(&server, MetadataKind::Role, "object_reader"))
            .await
            .unwrap();
        assert!(role.contains("CREATE ROLE object_reader"));

        // Configuration objects describe themselves in comments only.
        let executable = catalog
            .ddl(&id(&server, MetadataKind::Function, "object_executable"))
            .await
            .unwrap();
        assert!(
            executable.lines().all(|line| line.starts_with("--")),
            "{executable}"
        );
        assert!(executable.contains("Return type: String"));
        assert!(
            !executable.contains("object_executable.sh"),
            "the command is not shown"
        );
        let file = catalog
            .ddl(&id(
                &server,
                MetadataKind::Dictionary,
                "object_config_dictionary",
            ))
            .await
            .unwrap();
        assert!(
            file.contains("object_config_dictionary.xml")
                && file.lines().all(|l| l.starts_with("--"))
        );
        assert!(!file.contains("sonicdb-test-only"));
        let config_user = catalog
            .ddl(&id(&server, MetadataKind::User, "object_config_user"))
            .await
            .unwrap();
        assert!(config_user.lines().all(|line| line.starts_with("--")));

        let view = catalog
            .ddl(&NodeId::Relation {
                database: None,
                namespace: "object_probe".into(),
                relation: "event_totals".into(),
            })
            .await
            .unwrap();
        assert!(
            view.contains("CREATE MATERIALIZED VIEW object_probe.event_totals"),
            "{view}"
        );
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_objects_clickhouse_actions_replace_template_and_drop_exactly_what_they_name() {
        let catalog = catalog().await;
        let server = ObjectScope::server();
        let default = ObjectScope::database("default");
        let probe = ObjectScope::database("object_probe");
        let sql = |action, node: NodeId| {
            let catalog = &catalog;
            async move { catalog.object_sql(&node, action, None).await }
        };

        // Replaceable: the function is replaced in place and the change runs.
        let function = id(&server, MetadataKind::Function, "object_lookup");
        let edit = sql(ObjectAction::Edit, function.clone()).await.unwrap();
        assert_eq!(edit.title, "Edit function object_lookup");
        assert!(edit
            .sql
            .contains("CREATE OR REPLACE FUNCTION object_lookup"));
        execute(&statements(&edit.sql).replace("value + 1", "value + 2")).await;
        assert_eq!(execute("SELECT object_lookup(1)").await.trim(), "3");

        // A dictionary with hidden credentials needs them entered again.
        let dictionary = id(&default, MetadataKind::Dictionary, "object_dictionary");
        let edit = sql(ObjectAction::Edit, dictionary.clone()).await.unwrap();
        assert!(
            edit.sql.contains("CREATE OR REPLACE DICTIONARY")
                && edit.sql.contains("REPLACE_WITH_SECRET")
        );
        assert!(!edit.sql.contains("[HIDDEN]"));
        execute(&statements(&edit.sql).replace("REPLACE_WITH_SECRET", "sonicdb-test-only")).await;
        assert_eq!(
            execute("SELECT count() FROM system.dictionaries WHERE name = 'object_dictionary'")
                .await
                .trim(),
            "1"
        );

        // ALTER-only objects: a template, with one alternative chosen.
        let user = sql(
            ObjectAction::Edit,
            id(&server, MetadataKind::User, "object_user"),
        )
        .await
        .unwrap();
        assert!(statements(&user.sql).trim().is_empty());
        execute(&choose(&user.sql, "HOST ANY")).await;
        let view = NodeId::Relation {
            database: None,
            namespace: "object_probe".into(),
            relation: "event_totals".into(),
        };
        let template = sql(ObjectAction::Edit, view.clone()).await.unwrap();
        execute(&choose(&template.sql, "MODIFY QUERY").replace(
            "SELECT 1 AS value",
            "SELECT id, count() AS total FROM object_probe.events GROUP BY id",
        ))
        .await;

        // Configuration objects offer neither.
        for node in [
            id(&server, MetadataKind::Function, "object_executable"),
            id(&server, MetadataKind::User, "object_config_user"),
            id(
                &server,
                MetadataKind::Dictionary,
                "object_config_dictionary",
            ),
        ] {
            for action in [ObjectAction::Edit, ObjectAction::Drop] {
                let error = sql(action, node.clone()).await.unwrap_err();
                assert!(error.contains("server configuration"), "{error}");
            }
        }

        // The fixture's Dictionary-engine table depends on the dictionary.
        // Remove that fixture dependency before testing the dictionary's drop.
        execute("DROP TABLE default.object_dictionary_table").await;
        // Drops name the exact object, and run.
        for (node, expected) in [
            (view, "DROP VIEW `object_probe`.`event_totals`;"),
            (dictionary, "DROP DICTIONARY `default`.`object_dictionary`;"),
            (
                id(&server, MetadataKind::User, "object_user"),
                "DROP USER `object_user`;",
            ),
            (
                id(&server, MetadataKind::Role, "object_reader"),
                "DROP ROLE `object_reader`;",
            ),
            (function, "DROP FUNCTION `object_lookup`;"),
        ] {
            let drop = sql(ObjectAction::Drop, node).await.unwrap();
            assert_eq!(statements(&drop.sql).trim(), expected);
            execute(&drop.sql).await;
        }
        assert_eq!(
            execute("SELECT count() FROM system.functions WHERE name = 'object_lookup'")
                .await
                .trim(),
            "0"
        );
        // The owning database is the console's database for database objects.
        let table = sql(
            ObjectAction::Drop,
            NodeId::Relation {
                database: None,
                namespace: "object_probe".into(),
                relation: "events".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(table.database, "object_probe");
        assert_eq!(
            statements(&table.sql).trim(),
            "DROP TABLE `object_probe`.`events`;"
        );
        let _ = probe;
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_objects_clickhouse_every_create_starter_runs() {
        let catalog = catalog().await;
        for statement in [
            "DROP FUNCTION IF EXISTS new_function",
            "DROP USER IF EXISTS new_user",
            "DROP ROLE IF EXISTS new_role",
            "DROP DICTIONARY IF EXISTS object_probe.new_dictionary",
            "DROP TABLE IF EXISTS object_probe.new_table",
            "DROP TABLE IF EXISTS object_probe.new_view",
            "DROP TABLE IF EXISTS object_probe.new_materialized_view",
        ] {
            execute(statement).await;
        }
        let group = |scope: ObjectScope, group| NodeId::ObjectGroup { scope, group };
        let database = NodeId::Database {
            database: "object_probe".into(),
        };
        let starters = [
            (
                group(ObjectScope::server(), ObjectGroup::Functions),
                None,
                vec![],
            ),
            (
                group(ObjectScope::server(), ObjectGroup::Users),
                None,
                vec![],
            ),
            (
                group(ObjectScope::server(), ObjectGroup::Roles),
                None,
                vec![],
            ),
            (
                group(
                    ObjectScope::database("object_probe"),
                    ObjectGroup::Dictionaries,
                ),
                None,
                vec![("'source_table'", "'events'")],
            ),
            (database.clone(), Some(MetadataKind::Table), vec![]),
            (database.clone(), Some(MetadataKind::View), vec![]),
            (
                database.clone(),
                Some(MetadataKind::MaterializedView),
                vec![],
            ),
        ];
        for (container, kind, fills) in starters {
            let prepared = catalog
                .object_sql(&container, ObjectAction::Create, kind)
                .await
                .unwrap_or_else(|error| panic!("{container:?}: {error}"));
            let mut text = statements(&prepared.sql);
            for (placeholder, value) in fills {
                text = text.replace(placeholder, value);
            }
            execute(&text).await;
        }
        assert_eq!(
            execute("SELECT count() FROM system.functions WHERE name = 'new_function'")
                .await
                .trim(),
            "1"
        );
        for statement in [
            "DROP FUNCTION new_function",
            "DROP USER new_user",
            "DROP ROLE new_role",
        ] {
            execute(statement).await;
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_objects_clickhouse_search_reports_failed_groups_beside_successful_hits() {
        let catalog = catalog().await;
        let found = catalog.search("object", false, false).await.unwrap();
        assert!(found.failures.is_empty(), "{:?}", found.failures);
        let kinds: Vec<_> = found.hits.iter().map(|hit| hit.kind).collect();
        for kind in [
            MetadataKind::Function,
            MetadataKind::User,
            MetadataKind::Role,
            MetadataKind::Dictionary,
            MetadataKind::Table,
        ] {
            assert!(kinds.contains(&kind), "{kind:?} missing from {kinds:?}");
        }
        let function = found
            .hits
            .iter()
            .find(|hit| hit.object == "object_lookup")
            .unwrap();
        assert_eq!(function.database, None);
        assert_eq!(function.path.len(), 2);
        let dictionary = found
            .hits
            .iter()
            .find(|hit| hit.kind == MetadataKind::Dictionary && hit.object == "object_dictionary")
            .unwrap();
        assert_eq!(
            dictionary.path[0],
            NodeId::Database {
                database: "default".into()
            }
            .encode()
        );
        assert_eq!(dictionary.path.len(), 3);
        // Go to Table asks for relations only.
        let relations = catalog.search("object", false, true).await.unwrap();
        assert!(relations.hits.iter().all(|hit| matches!(
            hit.kind,
            MetadataKind::Table | MetadataKind::View | MetadataKind::MaterializedView
        )));
        assert!(relations.failures.is_empty());

        // An account that may read tables but not users, roles or dictionaries.
        execute("DROP USER IF EXISTS object_search_user").await;
        execute("CREATE USER object_search_user IDENTIFIED WITH sha256_password BY 'fixture-only'")
            .await;
        execute("GRANT SELECT ON system.functions TO object_search_user").await;
        execute("GRANT SELECT ON system.tables TO object_search_user").await;
        execute("GRANT SELECT ON system.columns TO object_search_user").await;
        execute("GRANT SELECT ON object_probe.* TO object_search_user").await;
        let mut limited = draft();
        limited.username = "object_search_user".into();
        let limited = ClickHouseCatalog::connect(&limited, "fixture-only")
            .await
            .unwrap();
        let tables = limited.search("event", false, false).await.unwrap();
        assert!(
            tables
                .hits
                .iter()
                .any(|hit| hit.kind == MetadataKind::Table),
            "tables stay searchable"
        );
        let partial = limited.search("lookup", false, false).await.unwrap();
        assert!(partial
            .hits
            .iter()
            .any(|hit| hit.kind == MetadataKind::Function));
        let failed: Vec<_> = partial.failures.iter().map(|f| f.group.as_str()).collect();
        for group in ["users", "roles", "dictionaries"] {
            assert!(
                failed.contains(&group),
                "{group} not reported in {failed:?}"
            );
        }
        assert!(partial
            .failures
            .iter()
            .all(|f| f.database.is_none() && !f.message.is_empty()));
        execute("DROP USER object_search_user").await;
    }
}
