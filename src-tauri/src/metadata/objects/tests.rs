use super::*;
use crate::connections::model::Engine;
use crate::metadata::model::{
    expansion, Expansion, KeyGroup, MetadataKind, NodeId, MAX_NODE_ID_BYTES, SEPARATOR,
};
use crate::metadata::objects::{quote_clickhouse_literal, quote_identifier, quote_literal};

fn object(scope: ObjectScope, kind: MetadataKind, name: &str, signature: Option<&str>) -> NodeId {
    NodeId::Object {
        scope,
        identity: ObjectIdentity {
            kind,
            name: name.into(),
            signature: signature.map(Into::into),
        },
    }
}

#[test]
fn overload_identity_survives_encoding_and_decoding() {
    let make = |signature: &str| NodeId::Object {
        scope: ObjectScope::schema("sonicdb", "public"),
        identity: ObjectIdentity {
            kind: MetadataKind::Function,
            name: "lookup".into(),
            signature: Some(signature.into()),
        },
    };
    let integer = make("\"pg_catalog\".\"int4\"");
    let text = make("\"pg_catalog\".\"text\"");
    assert_ne!(integer.encode(), text.encode());
    assert_eq!(NodeId::parse(&integer.encode()).unwrap(), integer);
    assert_eq!(NodeId::parse(&text.encode()).unwrap(), text);
}

#[test]
fn existing_relation_and_group_encodings_are_unchanged() {
    let relation = NodeId::Relation {
        database: Some("shop".into()),
        namespace: "public".into(),
        relation: "orders".into(),
    };
    assert_eq!(relation.encode(), "t\u{1f}shop\u{1f}public\u{1f}orders");
    let group = NodeId::Group {
        database: None,
        namespace: "public".into(),
        relation: "orders".into(),
        group: KeyGroup::Keys,
    };
    assert_eq!(group.encode(), "g\u{1f}public\u{1f}orders\u{1f}keys");
    assert_eq!(NodeId::parse(&group.encode()).unwrap(), group);
}

#[test]
fn equal_names_in_different_kinds_and_scopes_stay_distinct() {
    let schema = ObjectScope::schema("shop", "public");
    let other = ObjectScope::schema("shop", "audit");
    let ids = [
        object(schema.clone(), MetadataKind::Sequence, "ticket", None),
        object(schema.clone(), MetadataKind::Enum, "ticket", None),
        object(schema.clone(), MetadataKind::Domain, "ticket", None),
        object(other, MetadataKind::Sequence, "ticket", None),
        NodeId::Relation {
            database: Some("shop".into()),
            namespace: "public".into(),
            relation: "ticket".into(),
        },
        NodeId::ObjectGroup {
            scope: schema.clone(),
            group: ObjectGroup::Sequences,
        },
    ];
    let mut encoded: Vec<String> = ids.iter().map(NodeId::encode).collect();
    for (id, text) in ids.iter().zip(&encoded) {
        assert_eq!(&NodeId::parse(text).unwrap(), id);
    }
    encoded.sort();
    encoded.dedup();
    assert_eq!(encoded.len(), ids.len());
}

#[test]
fn server_roles_carry_no_fabricated_database() {
    let role = object(ObjectScope::server(), MetadataKind::Role, "reader", None);
    let encoded = role.encode();
    assert_eq!(NodeId::parse(&encoded).unwrap(), role);
    let NodeId::Object { scope, .. } = NodeId::parse(&encoded).unwrap() else {
        panic!("not an object");
    };
    assert_eq!(scope.database, None);
    assert_eq!(scope.namespace, None);
    assert_eq!(scope.relation, None);
    let group = NodeId::ObjectGroup {
        scope: ObjectScope::server(),
        group: ObjectGroup::Roles,
    };
    assert_eq!(NodeId::parse(&group.encode()).unwrap(), group);
}

#[test]
fn named_variadic_and_array_signatures_round_trip_exactly() {
    for signature in [
        "",
        "\"pg_catalog\".\"int4\", \"pg_catalog\".\"text\"[]",
        "VARIADIC \"pg_catalog\".\"text\"[]",
        "OUT \"pg_catalog\".\"int4\", INOUT \"pg_catalog\".\"text\"",
        "\"my schema\".\"a,b\"",
    ] {
        let id = object(
            ObjectScope::schema("shop", "public"),
            MetadataKind::Function,
            "f",
            Some(signature),
        );
        let NodeId::Object { identity, .. } = NodeId::parse(&id.encode()).unwrap() else {
            panic!("not an object");
        };
        assert_eq!(identity.signature.as_deref(), Some(signature));
    }
    // A routine with no arguments must differ from one with no signature.
    let none = object(ObjectScope::server(), MetadataKind::Function, "udf", None);
    let empty = object(
        ObjectScope::schema("shop", "public"),
        MetadataKind::Function,
        "udf",
        Some(""),
    );
    assert_ne!(none.encode(), empty.encode());
}

#[test]
fn trigger_and_constraint_identity_includes_the_owning_relation() {
    for kind in [MetadataKind::Trigger, MetadataKind::Constraint] {
        let id = object(
            ObjectScope::relation("shop", "public", "tickets"),
            kind,
            "validate",
            None,
        );
        assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
    }
    let group = NodeId::ObjectGroup {
        scope: ObjectScope::relation("shop", "public", "tickets"),
        group: ObjectGroup::Triggers,
    };
    assert_eq!(NodeId::parse(&group.encode()).unwrap(), group);
}

#[test]
fn clickhouse_database_scoped_dictionaries_round_trip() {
    let id = object(
        ObjectScope::database("shop"),
        MetadataKind::Dictionary,
        "lookup",
        None,
    );
    assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
}

#[test]
fn malformed_scope_combinations_are_rejected() {
    let sep = SEPARATOR;
    for raw in [
        // A relation scope without a namespace, or a namespace without a database.
        format!("o{sep}shop{sep}{sep}orders{sep}triggers"),
        format!("o{sep}{sep}public{sep}{sep}sequences"),
        format!("o{sep}{sep}{sep}orders{sep}triggers"),
        // A group in a scope it can never live in.
        format!("o{sep}shop{sep}public{sep}{sep}roles"),
        format!("o{sep}{sep}{sep}{sep}sequences"),
        format!("o{sep}shop{sep}{sep}{sep}triggers"),
        format!("o{sep}shop{sep}public{sep}{sep}extensions"),
        // Unknown group or kind, wrong arity, and a kind in the wrong scope.
        format!("o{sep}{sep}{sep}{sep}bogus"),
        format!("o{sep}{sep}{sep}roles"),
        format!("x{sep}{sep}{sep}{sep}role{sep}reader"),
        format!("x{sep}shop{sep}public{sep}{sep}role{sep}reader{sep}"),
        format!("x{sep}shop{sep}public{sep}{sep}table{sep}orders{sep}"),
        format!("x{sep}shop{sep}public{sep}{sep}bogus{sep}orders{sep}"),
        format!("x{sep}shop{sep}public{sep}{sep}sequence{sep}{sep}"),
        // A signature on a kind that has none, and a schema routine without one.
        format!("x{sep}shop{sep}public{sep}{sep}sequence{sep}s{sep}=int"),
        format!("x{sep}shop{sep}public{sep}{sep}function{sep}f{sep}"),
        // A signature that is not marked as present.
        format!("x{sep}shop{sep}public{sep}{sep}function{sep}f{sep}int4"),
        // Separators cannot hide inside a part.
        format!("x{sep}shop{sep}public{sep}{sep}function{sep}f{sep}={sep}extra"),
        format!("x{sep}shop{sep}public{sep}{sep}sequence{sep}s\0{sep}"),
    ] {
        assert!(NodeId::parse(&raw).is_err(), "accepted {raw:?}");
    }
}

#[test]
fn an_oversized_signature_is_an_error_not_a_truncated_overload() {
    let long = "x".repeat(MAX_NODE_ID_BYTES);
    assert!(ObjectIdentity::new(
        MetadataKind::Function,
        "f",
        Some(long.clone()),
        &ObjectScope::schema("shop", "public"),
    )
    .is_err());
    let id = object(
        ObjectScope::schema("shop", "public"),
        MetadataKind::Function,
        "f",
        Some(&long),
    );
    assert!(id.try_encode().is_err());
    let ok = ObjectIdentity::new(
        MetadataKind::Function,
        "f",
        Some("\"pg_catalog\".\"int4\"".into()),
        &ObjectScope::schema("shop", "public"),
    )
    .unwrap();
    assert_eq!(ok.name, "f");
}

#[test]
fn object_groups_expand_and_objects_are_leaves() {
    let group = NodeId::ObjectGroup {
        scope: ObjectScope::schema("shop", "public"),
        group: ObjectGroup::Functions,
    };
    let expanded = expansion(&Engine::PostgreSql, Some(&group.encode())).unwrap();
    assert_eq!(
        expanded,
        Expansion::ObjectGroup {
            scope: ObjectScope::schema("shop", "public"),
            group: ObjectGroup::Functions,
        }
    );
    assert_eq!(expanded.parent_id(), group.encode());
    let leaf = object(
        ObjectScope::schema("shop", "public"),
        MetadataKind::Sequence,
        "ticket",
        None,
    );
    assert!(expansion(&Engine::PostgreSql, Some(&leaf.encode())).is_err());
}

#[test]
fn capabilities_and_old_nodes_deserialize_compatibly() {
    use crate::metadata::model::MetadataNode;
    let old = r#"{"id":"d\u001fshop","kind":"database","name":"shop","detail":"","expandable":true,"primaryKey":false}"#;
    let node: MetadataNode = serde_json::from_str(old).unwrap();
    assert!(node.capabilities.is_none());
    // An absent value is not serialized, so existing fixtures stay valid.
    assert!(!serde_json::to_string(&node)
        .unwrap()
        .contains("capabilities"));
    let with = MetadataNode {
        capabilities: Some(ObjectCapabilities {
            create_kinds: vec![MetadataKind::Function],
            show_ddl: true,
            edit_sql: true,
            drop_sql: false,
            design_table: false,
        }),
        ..node
    };
    let json = serde_json::to_string(&with).unwrap();
    assert!(json.contains("\"createKinds\":[\"function\"]"));
    assert!(json.contains("\"showDdl\":true"));
    let back: MetadataNode = serde_json::from_str(&json).unwrap();
    assert!(back.capabilities.unwrap().edit_sql);
}

#[test]
fn every_object_kind_has_a_wire_name_that_round_trips() {
    for kind in [
        MetadataKind::Function,
        MetadataKind::Procedure,
        MetadataKind::Sequence,
        MetadataKind::Enum,
        MetadataKind::Domain,
        MetadataKind::CompositeType,
        MetadataKind::RangeType,
        MetadataKind::Trigger,
        MetadataKind::Constraint,
        MetadataKind::Extension,
        MetadataKind::Role,
        MetadataKind::User,
        MetadataKind::Dictionary,
        MetadataKind::MaterializedView,
        MetadataKind::ForeignTable,
    ] {
        let json = serde_json::to_string(&kind).unwrap();
        assert_eq!(serde_json::from_str::<MetadataKind>(&json).unwrap(), kind);
    }
    assert_eq!(
        serde_json::to_string(&MetadataKind::CompositeType).unwrap(),
        "\"compositeType\""
    );
}

mod quoting {
    use super::*;

    #[test]
    fn identifiers_and_literals_are_quoted_for_their_engine() {
        assert_eq!(quote_identifier(&Engine::PostgreSql, "a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_identifier(&Engine::PostgreSql, "plain"), "\"plain\"");
        assert_eq!(
            quote_identifier(&Engine::ClickHouse, "a`b\\c"),
            "`a\\`b\\\\c`"
        );
        assert_eq!(quote_literal("it's"), "'it''s'");
        // A backslash needs an explicit escape string, so correctness never
        // depends on standard_conforming_strings.
        assert_eq!(quote_literal("a\\b"), "E'a\\\\b'");
        assert_eq!(quote_literal("it's\\"), "E'it''s\\\\'");
        assert_eq!(quote_clickhouse_literal("a\\b'c"), "'a\\\\b\\'c'");
    }
}

mod pg_actions {
    use super::*;
    use crate::metadata::model::KeyGroup;
    use crate::metadata::objects::postgres_actions as actions;
    use crate::metadata::objects::postgres_catalog::{PgBase, PgObject};

    fn base(scope: ObjectScope, kind: MetadataKind, name: &str, signature: Option<&str>) -> PgBase {
        PgBase {
            identity: ObjectIdentity {
                kind,
                name: name.into(),
                signature: signature.map(Into::into),
            },
            scope,
            oid: 1,
            version: 160_000,
        }
    }
    fn schema() -> ObjectScope {
        ObjectScope::schema("sonicdb", "object_fixture")
    }
    fn routine(kind: MetadataKind, name: &str, signature: &str) -> PgObject {
        PgObject::Routine(base(schema(), kind, name, Some(signature)))
    }
    fn typed(kind: MetadataKind, name: &str) -> PgObject {
        PgObject::Type(base(schema(), kind, name, None))
    }
    fn sequence(identity_owned: bool) -> PgObject {
        PgObject::Sequence {
            base: base(schema(), MetadataKind::Sequence, "ticket", None),
            identity_owned,
        }
    }
    fn tickets() -> ObjectScope {
        ObjectScope::relation("sonicdb", "object_fixture", "tickets")
    }
    fn trigger(version: u32) -> PgObject {
        let mut base = base(tickets(), MetadataKind::Trigger, "validate_ticket", None);
        base.version = version;
        PgObject::Trigger {
            base,
            relation_oid: 2,
        }
    }
    fn constraint() -> PgObject {
        PgObject::Constraint {
            base: base(
                tickets(),
                MetadataKind::Constraint,
                "tickets_quantity_positive",
                None,
            ),
            relation_oid: 2,
        }
    }
    fn relation(kind: MetadataKind, relkind: &str) -> PgObject {
        PgObject::Relation {
            base: base(schema(), kind, "tickets", None),
            relkind: relkind.into(),
        }
    }
    fn entry(group: KeyGroup, name: &str, constraint: Option<&str>) -> PgObject {
        PgObject::Entry {
            base: base(tickets(), group.entry_kind(), name, None),
            group,
            constraint: constraint.map(Into::into),
        }
    }
    fn server(kind: MetadataKind, name: &str) -> PgObject {
        let base = base(
            if kind == MetadataKind::Extension {
                ObjectScope::database("sonicdb")
            } else {
                ObjectScope::server()
            },
            kind,
            name,
            None,
        );
        if kind == MetadataKind::Extension {
            PgObject::Extension(base)
        } else {
            PgObject::Role(base)
        }
    }

    /// The statements a script would run: comment-only lines are not code.
    fn active(sql: &str) -> Vec<&str> {
        sql.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("--"))
            .collect()
    }

    #[test]
    fn every_drop_targets_the_exact_object_without_cascade() {
        let drops = [
            (
                routine(MetadataKind::Function, "lookup", "\"pg_catalog\".\"int4\""),
                "DROP FUNCTION \"object_fixture\".\"lookup\"(\"pg_catalog\".\"int4\");",
            ),
            (
                routine(MetadataKind::Function, "no_args", ""),
                "DROP FUNCTION \"object_fixture\".\"no_args\"();",
            ),
            (
                routine(
                    MetadataKind::Procedure,
                    "touch",
                    "\"pg_catalog\".\"int8\", \"pg_catalog\".\"text\"",
                ),
                "DROP PROCEDURE \"object_fixture\".\"touch\"(\"pg_catalog\".\"int8\", \"pg_catalog\".\"text\");",
            ),
            (sequence(false), "DROP SEQUENCE \"object_fixture\".\"ticket\";"),
            (typed(MetadataKind::Enum, "state"), "DROP TYPE \"object_fixture\".\"state\";"),
            (typed(MetadataKind::Domain, "positive_id"), "DROP DOMAIN \"object_fixture\".\"positive_id\";"),
            (typed(MetadataKind::CompositeType, "point_pair"), "DROP TYPE \"object_fixture\".\"point_pair\";"),
            (typed(MetadataKind::RangeType, "int_span"), "DROP TYPE \"object_fixture\".\"int_span\";"),
            (
                trigger(160_000),
                "DROP TRIGGER \"validate_ticket\" ON \"object_fixture\".\"tickets\";",
            ),
            (
                constraint(),
                "ALTER TABLE \"object_fixture\".\"tickets\" DROP CONSTRAINT \"tickets_quantity_positive\";",
            ),
            (server(MetadataKind::Extension, "file_fdw"), "DROP EXTENSION \"file_fdw\";"),
            (server(MetadataKind::Role, "object_member"), "DROP ROLE \"object_member\";"),
            (relation(MetadataKind::Table, "r"), "DROP TABLE \"object_fixture\".\"tickets\";"),
            (relation(MetadataKind::View, "v"), "DROP VIEW \"object_fixture\".\"tickets\";"),
            (
                relation(MetadataKind::MaterializedView, "m"),
                "DROP MATERIALIZED VIEW \"object_fixture\".\"tickets\";",
            ),
            (
                relation(MetadataKind::ForeignTable, "f"),
                "DROP FOREIGN TABLE \"object_fixture\".\"tickets\";",
            ),
            (
                entry(KeyGroup::Keys, "tickets_pkey", Some("tickets_pkey")),
                "ALTER TABLE \"object_fixture\".\"tickets\" DROP CONSTRAINT \"tickets_pkey\";",
            ),
            (
                entry(KeyGroup::ForeignKeys, "tickets_owner_fkey", Some("tickets_owner_fkey")),
                "ALTER TABLE \"object_fixture\".\"tickets\" DROP CONSTRAINT \"tickets_owner_fkey\";",
            ),
            (
                entry(KeyGroup::Indexes, "tickets_status_idx", None),
                "DROP INDEX \"object_fixture\".\"tickets_status_idx\";",
            ),
        ];
        for (object, expected) in drops {
            let sql = actions::drop_sql(&object).unwrap();
            assert_eq!(active(&sql), [expected], "{object:?}");
            assert!(!sql.to_lowercase().contains("cascade"), "{sql}");
        }
        // Quoted names stay data.
        let odd = PgObject::Sequence {
            base: base(
                ObjectScope::schema("sonicdb", "we\"ird"),
                MetadataKind::Sequence,
                "a\"b",
                None,
            ),
            identity_owned: false,
        };
        assert_eq!(
            active(&actions::drop_sql(&odd).unwrap()),
            ["DROP SEQUENCE \"we\"\"ird\".\"a\"\"b\";"]
        );
    }

    #[test]
    fn a_constraint_owned_index_and_an_identity_sequence_get_no_independent_drop() {
        let owned = actions::drop_sql(&entry(
            KeyGroup::Indexes,
            "tickets_pkey",
            Some("tickets_pkey"),
        ))
        .unwrap();
        assert_eq!(
            active(&owned),
            ["ALTER TABLE \"object_fixture\".\"tickets\" DROP CONSTRAINT \"tickets_pkey\";"]
        );
        assert!(owned.contains("belongs to constraint"));
        let error = actions::drop_sql(&sequence(true)).unwrap_err();
        assert!(error.contains("identity column"), "{error}");
        assert!(actions::edit(&sequence(true), "CREATE SEQUENCE x;").is_err());
    }

    #[test]
    fn starters_are_documented_scripts_for_the_owning_scope() {
        let starters = [
            (schema(), MetadataKind::Function, "CREATE FUNCTION \"object_fixture\".\"new_function\""),
            (schema(), MetadataKind::Procedure, "CREATE PROCEDURE \"object_fixture\".\"new_procedure\""),
            (schema(), MetadataKind::Sequence, "CREATE SEQUENCE \"object_fixture\".\"new_sequence\""),
            (schema(), MetadataKind::Enum, "CREATE TYPE \"object_fixture\".\"new_enum\" AS ENUM"),
            (schema(), MetadataKind::Domain, "CREATE DOMAIN \"object_fixture\".\"new_domain\""),
            (schema(), MetadataKind::CompositeType, "CREATE TYPE \"object_fixture\".\"new_composite\" AS ("),
            (schema(), MetadataKind::RangeType, "CREATE TYPE \"object_fixture\".\"new_range\" AS RANGE"),
            (schema(), MetadataKind::Table, "CREATE TABLE \"object_fixture\".\"new_table\""),
            (schema(), MetadataKind::View, "CREATE VIEW \"object_fixture\".\"new_view\""),
            (schema(), MetadataKind::MaterializedView, "CREATE MATERIALIZED VIEW \"object_fixture\".\"new_materialized_view\""),
            (schema(), MetadataKind::ForeignTable, "CREATE FOREIGN TABLE \"object_fixture\".\"new_foreign_table\""),
            (tickets(), MetadataKind::Trigger, "CREATE TRIGGER \"new_trigger\""),
            (tickets(), MetadataKind::Constraint, "ALTER TABLE \"object_fixture\".\"tickets\" ADD CONSTRAINT \"new_constraint\""),
            (tickets(), MetadataKind::Key, "ALTER TABLE \"object_fixture\".\"tickets\" ADD CONSTRAINT \"new_key\" UNIQUE"),
            (tickets(), MetadataKind::ForeignKey, "ALTER TABLE \"object_fixture\".\"tickets\" ADD CONSTRAINT \"new_foreign_key\" FOREIGN KEY"),
            (tickets(), MetadataKind::Index, "CREATE INDEX \"new_index\" ON \"object_fixture\".\"tickets\""),
            (ObjectScope::database("sonicdb"), MetadataKind::Extension, "CREATE EXTENSION \"extension_name\""),
            (ObjectScope::server(), MetadataKind::Role, "CREATE ROLE \"new_role\" NOLOGIN"),
        ];
        for (scope, kind, expected) in starters {
            let sql = actions::create(&scope, kind).unwrap();
            assert!(sql.contains(expected), "{kind:?}: {sql}");
            // Every starter explains itself and ends in a complete statement.
            assert!(sql.starts_with("-- "), "{kind:?}: {sql}");
            assert!(
                active(&sql).last().unwrap().ends_with(';'),
                "{kind:?}: {sql}"
            );
            assert!(!sql.to_lowercase().contains("cascade"));
        }
        // A kind the scope cannot hold is an explicit error.
        for (scope, kind) in [
            (ObjectScope::server(), MetadataKind::Function),
            (schema(), MetadataKind::Trigger),
            (tickets(), MetadataKind::Sequence),
            (schema(), MetadataKind::Role),
            (schema(), MetadataKind::Database),
        ] {
            assert!(actions::create(&scope, kind).is_err(), "{kind:?}");
        }
    }

    #[test]
    fn edits_replace_what_can_be_replaced_and_never_drop_and_recreate() {
        let function = "CREATE OR REPLACE FUNCTION object_fixture.lookup(value integer)\n RETURNS integer\n LANGUAGE sql\nAS $function$SELECT value$function$;\n";
        let routine_sql = actions::edit(
            &routine(MetadataKind::Function, "lookup", "\"pg_catalog\".\"int4\""),
            function,
        )
        .unwrap();
        assert!(routine_sql.contains(function));
        let view = actions::edit(
            &relation(MetadataKind::View, "v"),
            "CREATE VIEW \"object_fixture\".\"tickets\" AS\nSELECT 1;",
        )
        .unwrap();
        assert_eq!(
            active(&view)[0],
            "CREATE OR REPLACE VIEW \"object_fixture\".\"tickets\" AS"
        );
        let replaced = actions::edit(
            &trigger(160_000),
            "CREATE TRIGGER validate_ticket BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
        )
        .unwrap();
        assert_eq!(
            active(&replaced)[0],
            "CREATE OR REPLACE TRIGGER validate_ticket BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();"
        );
        assert!(replaced.contains(
            "-- ALTER TABLE \"object_fixture\".\"tickets\" DISABLE TRIGGER \"validate_ticket\";"
        ));
        // Before PostgreSQL 14 a trigger has no replacement form.
        let old = actions::edit(&trigger(130_000), "CREATE TRIGGER x;").unwrap();
        assert!(active(&old).is_empty());
        assert!(old.contains("ENABLE TRIGGER"));

        let alters = [
            actions::edit(
                &typed(MetadataKind::Enum, "state"),
                "CREATE TYPE x AS ENUM ('a');",
            )
            .unwrap(),
            actions::edit(
                &typed(MetadataKind::Domain, "positive_id"),
                "CREATE DOMAIN x AS bigint;",
            )
            .unwrap(),
            actions::edit(
                &typed(MetadataKind::CompositeType, "point_pair"),
                "CREATE TYPE x AS (a int);",
            )
            .unwrap(),
            actions::edit(
                &typed(MetadataKind::RangeType, "int_span"),
                "CREATE TYPE x AS RANGE (SUBTYPE = int);",
            )
            .unwrap(),
            actions::edit(
                &constraint(),
                "ALTER TABLE x ADD CONSTRAINT y CHECK (true);",
            )
            .unwrap(),
            actions::edit(
                &entry(KeyGroup::Indexes, "tickets_status_idx", None),
                "CREATE INDEX i ON t (c);",
            )
            .unwrap(),
            actions::edit(
                &server(MetadataKind::Extension, "file_fdw"),
                "CREATE EXTENSION x;",
            )
            .unwrap(),
            actions::edit(&relation(MetadataKind::Table, "r"), "CREATE TABLE x ();").unwrap(),
            actions::edit(
                &relation(MetadataKind::MaterializedView, "m"),
                "CREATE MATERIALIZED VIEW x AS SELECT 1;",
            )
            .unwrap(),
            actions::edit(
                &relation(MetadataKind::ForeignTable, "f"),
                "CREATE FOREIGN TABLE x ();",
            )
            .unwrap(),
        ];
        for sql in &alters {
            // Alternatives are comments, so running the template runs nothing
            // until one is chosen, and none of them drops the object.
            assert!(active(sql).is_empty(), "{sql}");
            assert!(sql.contains("-- ALTER "), "{sql}");
            assert!(!sql.contains("DROP TYPE") && !sql.contains("DROP TABLE"));
        }
        assert!(alters[0].contains("-- ALTER TYPE \"object_fixture\".\"state\" ADD VALUE"));
        assert!(alters[0].contains("RENAME VALUE"));
        assert!(
            alters[1].contains("-- ALTER DOMAIN \"object_fixture\".\"positive_id\" SET DEFAULT")
        );
        assert!(alters[1].contains("ADD CONSTRAINT"));
        assert!(alters[2].contains("ADD ATTRIBUTE"));
        assert!(alters[4].contains("RENAME CONSTRAINT \"tickets_quantity_positive\""));
        assert!(alters[4].contains("VALIDATE CONSTRAINT"));
        assert!(alters[5]
            .contains("-- ALTER INDEX \"object_fixture\".\"tickets_status_idx\" RENAME TO"));
        assert!(alters[6].contains("-- ALTER EXTENSION \"file_fdw\" UPDATE"));

        // A sequence's template re-asserts its current settings as a no-op the
        // reader edits, converts START WITH to RESTART, and offers ownership.
        let definition = "CREATE SEQUENCE \"object_fixture\".\"ticket\"\n  AS bigint\n  START WITH 17\n  INCREMENT BY 1\n  MINVALUE 1\n  MAXVALUE 9223372036854775807\n  CACHE 3\n  NO CYCLE;\n";
        let sequence_sql = actions::edit(&sequence(false), definition).unwrap();
        assert_eq!(
            active(&sequence_sql),
            [
                "ALTER SEQUENCE \"object_fixture\".\"ticket\"",
                "AS bigint",
                "INCREMENT BY 1",
                "MINVALUE 1",
                "MAXVALUE 9223372036854775807",
                "CACHE 3",
                "NO CYCLE;"
            ]
        );
        assert!(sequence_sql
            .contains("-- ALTER SEQUENCE \"object_fixture\".\"ticket\" RESTART WITH 17;"));
        assert!(sequence_sql.contains("-- ALTER SEQUENCE \"object_fixture\".\"ticket\" OWNED BY"));

        let role_definition = "-- Role.\nCREATE ROLE \"object_member\" WITH\n  NOSUPERUSER\n  LOGIN\n  CONNECTION LIMIT -1;\nGRANT \"object_group\" TO \"object_member\";\n";
        let role = actions::edit_definition(
            &server(MetadataKind::Role, "object_member"),
            &super::postgres_definition::PgDefinition {
                sql: role_definition.into(),
                role_memberships: vec![super::postgres_definition::PgMembership {
                    group: "object_group".into(),
                    admin: false,
                    inherit: true,
                    set: true,
                }],
            },
        )
        .unwrap();
        assert_eq!(
            active(&role),
            [
                "ALTER ROLE \"object_member\" WITH",
                "NOSUPERUSER",
                "LOGIN",
                "CONNECTION LIMIT -1;"
            ]
        );
        assert!(role.contains("-- GRANT \"group_role\" TO \"object_member\";"));
        assert!(role.contains("-- REVOKE \"object_group\" FROM \"object_member\";"));
        assert!(!role.to_lowercase().contains("password '"));

        // No edit ever runs a DROP.
        for sql in alters
            .iter()
            .chain([&routine_sql, &view, &replaced, &sequence_sql, &role])
        {
            assert!(
                active(sql)
                    .iter()
                    .all(|line| !line.to_uppercase().starts_with("DROP ")),
                "{sql}"
            );
        }
    }
}

mod ch_actions {
    use super::*;
    use crate::metadata::objects::clickhouse::{self as ch, ChObject, Origin};

    fn object(scope: ObjectScope, kind: MetadataKind, name: &str, origin: Origin) -> ChObject {
        ChObject {
            identity: ObjectIdentity {
                kind,
                name: name.into(),
                signature: None,
            },
            scope,
            origin,
        }
    }
    fn server(kind: MetadataKind, name: &str) -> ChObject {
        object(ObjectScope::server(), kind, name, Origin::Sql)
    }
    fn in_shop(kind: MetadataKind, name: &str) -> ChObject {
        object(ObjectScope::database("shop"), kind, name, Origin::Sql)
    }
    fn active(sql: &str) -> Vec<&str> {
        sql.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("--"))
            .collect()
    }

    #[test]
    fn drops_name_the_exact_sql_managed_object() {
        let drops = [
            (
                server(MetadataKind::Function, "object_lookup"),
                "DROP FUNCTION `object_lookup`;",
            ),
            (
                server(MetadataKind::User, "object_user"),
                "DROP USER `object_user`;",
            ),
            (
                server(MetadataKind::Role, "object_reader"),
                "DROP ROLE `object_reader`;",
            ),
            (
                in_shop(MetadataKind::Dictionary, "lookup"),
                "DROP DICTIONARY `shop`.`lookup`;",
            ),
            (
                in_shop(MetadataKind::Table, "orders"),
                "DROP TABLE `shop`.`orders`;",
            ),
            (
                in_shop(MetadataKind::View, "recent"),
                "DROP VIEW `shop`.`recent`;",
            ),
            (
                in_shop(MetadataKind::MaterializedView, "totals"),
                "DROP VIEW `shop`.`totals`;",
            ),
            (
                server(MetadataKind::Role, "we`ird\\name"),
                "DROP ROLE `we\\`ird\\\\name`;",
            ),
        ];
        for (object, expected) in drops {
            let sql = ch::drop_sql(&object).unwrap();
            assert_eq!(active(&sql), [expected]);
        }
    }

    #[test]
    fn configuration_managed_objects_have_no_edit_or_drop() {
        for kind in [
            MetadataKind::Function,
            MetadataKind::User,
            MetadataKind::Role,
            MetadataKind::Dictionary,
        ] {
            let scope = if kind == MetadataKind::Dictionary {
                ObjectScope::database("shop")
            } else {
                ObjectScope::server()
            };
            let managed = object(scope, kind, "x", Origin::Configuration("users_xml".into()));
            for error in [
                ch::drop_sql(&managed).unwrap_err(),
                ch::edit(&managed, "CREATE ...").unwrap_err(),
            ] {
                assert!(error.contains("server configuration"), "{error}");
            }
            assert!(!ch::capabilities(&managed).edit_sql);
            assert!(!ch::capabilities(&managed).drop_sql);
            assert!(ch::capabilities(&managed).show_ddl);
        }
        assert!(ch::capabilities(&server(MetadataKind::Function, "f")).drop_sql);
    }

    #[test]
    fn starters_are_documented_scripts_for_the_owning_scope() {
        let starters = [
            (
                ObjectScope::server(),
                MetadataKind::Function,
                "CREATE FUNCTION `new_function` AS (value) -> value + 1;",
            ),
            (
                ObjectScope::server(),
                MetadataKind::User,
                "CREATE USER `new_user` IDENTIFIED WITH sha256_password BY",
            ),
            (
                ObjectScope::server(),
                MetadataKind::Role,
                "CREATE ROLE `new_role`;",
            ),
            (
                ObjectScope::database("shop"),
                MetadataKind::Dictionary,
                "CREATE DICTIONARY `shop`.`new_dictionary`",
            ),
            (
                ObjectScope::database("shop"),
                MetadataKind::Table,
                "CREATE TABLE `shop`.`new_table`",
            ),
            (
                ObjectScope::database("shop"),
                MetadataKind::View,
                "CREATE VIEW `shop`.`new_view`",
            ),
            (
                ObjectScope::database("shop"),
                MetadataKind::MaterializedView,
                "CREATE MATERIALIZED VIEW `shop`.`new_materialized_view`",
            ),
        ];
        for (scope, kind, expected) in starters {
            let sql = ch::create(&scope, kind).unwrap();
            assert!(sql.contains(expected), "{kind:?}: {sql}");
            assert!(sql.starts_with("-- "), "{sql}");
            assert!(active(&sql).last().unwrap().ends_with(';'), "{sql}");
        }
        // The placeholder credential is obviously one, never a hash or a real secret.
        assert!(ch::create(&ObjectScope::server(), MetadataKind::User)
            .unwrap()
            .contains("'replace_with_a_strong_password'"));
        for (scope, kind) in [
            (ObjectScope::database("shop"), MetadataKind::Function),
            (ObjectScope::server(), MetadataKind::Dictionary),
            (ObjectScope::server(), MetadataKind::Sequence),
            (ObjectScope::database("shop"), MetadataKind::User),
        ] {
            assert!(ch::create(&scope, kind).is_err(), "{kind:?}");
        }
    }

    #[test]
    fn edits_replace_what_can_be_replaced_and_template_the_rest() {
        let function = ch::edit(
            &server(MetadataKind::Function, "object_lookup"),
            "CREATE FUNCTION object_lookup AS value -> (value + 1)",
        )
        .unwrap();
        assert_eq!(
            active(&function),
            ["CREATE OR REPLACE FUNCTION object_lookup AS value -> (value + 1);"]
        );
        let view = ch::edit(
            &in_shop(MetadataKind::View, "recent"),
            "CREATE VIEW shop.recent\n(`one` UInt8)\nAS SELECT 1 AS one",
        )
        .unwrap();
        assert_eq!(active(&view)[0], "CREATE OR REPLACE VIEW shop.recent");

        // Hidden secrets are never copied back as if they were real ones.
        let dictionary = ch::edit(
            &in_shop(MetadataKind::Dictionary, "lookup"),
            "CREATE DICTIONARY shop.lookup (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'shop' TABLE 'src' USER 'u' PASSWORD '[HIDDEN]')) LAYOUT(FLAT()) LIFETIME(0)",
        )
        .unwrap();
        let statement = active(&dictionary).join(" ");
        assert!(statement.starts_with("CREATE OR REPLACE DICTIONARY shop.lookup"));
        assert!(!statement.contains("[HIDDEN]"));
        assert!(statement.contains("PASSWORD 'REPLACE_WITH_SECRET'"));
        assert!(dictionary.contains("-- The server hides credentials"));
        let plain = ch::edit(
            &in_shop(MetadataKind::Dictionary, "lookup"),
            "CREATE DICTIONARY shop.lookup (`id` UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'shop' TABLE 'src')) LAYOUT(FLAT()) LIFETIME(0)",
        )
        .unwrap();
        assert!(!plain.contains("hides credentials"));

        for (object, needle) in [
            (
                server(MetadataKind::User, "object_user"),
                "-- ALTER USER `object_user`",
            ),
            (
                server(MetadataKind::Role, "object_reader"),
                "-- ALTER ROLE `object_reader`",
            ),
            (
                in_shop(MetadataKind::MaterializedView, "totals"),
                "-- ALTER TABLE `shop`.`totals` MODIFY QUERY",
            ),
            (
                in_shop(MetadataKind::Table, "orders"),
                "-- ALTER TABLE `shop`.`orders` ADD COLUMN",
            ),
        ] {
            let sql = ch::edit(&object, "CREATE USER x IDENTIFIED WITH sha256_password").unwrap();
            assert!(active(&sql).is_empty(), "{sql}");
            assert!(sql.contains(needle), "{needle}: {sql}");
            assert!(!sql.contains("DROP "), "{sql}");
        }
    }

    #[test]
    fn executable_and_configuration_definitions_are_metadata_only() {
        let text = ch::metadata_comment(
            "Executable function",
            &[("Type", "executable"), ("Return type", "String")],
        );
        assert!(text.lines().all(|line| line.starts_with("--")), "{text}");
        assert!(text.contains("Executable function"));
        assert!(text.contains("Return type: String"));
        assert!(text.contains("not SQL-managed"));
    }

    #[test]
    fn a_dictionary_is_sql_managed_when_its_origin_is_its_uuid() {
        let uuid = "0ec8e04d-c3ce-4f0a-a207-37e925c043c6";
        assert!(matches!(ch::dictionary_origin(uuid, uuid), Origin::Sql));
        assert!(matches!(
            ch::dictionary_origin(uuid, "/etc/clickhouse-server/dicts/x.xml"),
            Origin::Configuration(path) if path.ends_with("x.xml")
        ));
        assert!(matches!(ch::storage_origin("local_directory"), Origin::Sql));
        assert!(matches!(ch::storage_origin("replicated"), Origin::Sql));
        assert!(matches!(
            ch::storage_origin("users_xml"),
            Origin::Configuration(_)
        ));
    }

    #[test]
    fn groups_hang_off_the_server_and_each_database() {
        let root = ch::groups(&Expansion::Databases);
        assert_eq!(
            root.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["functions", "users", "roles", "dictionaries"]
        );
        let database = ch::groups(&Expansion::Relations {
            database: None,
            namespace: "shop".into(),
        });
        assert_eq!(database.len(), 1);
        assert_eq!(database[0].name, "dictionaries");
        let NodeId::ObjectGroup { scope, .. } = NodeId::parse(&database[0].id).unwrap() else {
            panic!("not a group");
        };
        assert_eq!(scope, ObjectScope::database("shop"));
        assert!(ch::groups(&Expansion::Columns {
            database: None,
            namespace: "shop".into(),
            relation: "t".into()
        })
        .is_empty());
    }
}
