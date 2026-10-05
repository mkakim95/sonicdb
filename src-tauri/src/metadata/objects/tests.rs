use super::*;
use crate::connections::model::Engine;
use crate::metadata::model::{
    expansion, Expansion, KeyGroup, MetadataKind, NodeId, MAX_NODE_ID_BYTES, SEPARATOR,
};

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
