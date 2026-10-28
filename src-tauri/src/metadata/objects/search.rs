//! Object search with explicit paths. Every hit carries the ancestors that
//! reveal it, including its object group, so the tree never has to know how
//! deep an engine nests its objects. Each group is searched with its own
//! statement: one that fails is reported as a failure and never turned into a
//! successful empty result, and never hides the hits of the others.

use super::postgres_catalog as catalog;
use super::{ObjectGroup, ObjectIdentity, ObjectScope, ScopeShape};
use crate::metadata::clickhouse::{text, ClickHouseCatalog};
use crate::metadata::model::{
    identifier, MetadataKind, MetadataSearchFailure, MetadataSearchHit, NodeId,
};
use tokio_postgres::Client;

/// What one engine's object search produced.
#[derive(Default)]
pub struct Found {
    pub hits: Vec<MetadataSearchHit>,
    pub failures: Vec<MetadataSearchFailure>,
    /// More matched than the room that was left.
    pub truncated: bool,
}

/// The group a kind of object is listed under.
pub fn group_for(kind: MetadataKind) -> Option<ObjectGroup> {
    Some(match kind {
        MetadataKind::Function => ObjectGroup::Functions,
        MetadataKind::Procedure => ObjectGroup::Procedures,
        MetadataKind::Sequence => ObjectGroup::Sequences,
        MetadataKind::Enum => ObjectGroup::Enums,
        MetadataKind::Domain => ObjectGroup::Domains,
        MetadataKind::CompositeType | MetadataKind::RangeType => ObjectGroup::Types,
        MetadataKind::Trigger => ObjectGroup::Triggers,
        MetadataKind::Constraint => ObjectGroup::Constraints,
        MetadataKind::Extension => ObjectGroup::Extensions,
        MetadataKind::Role => ObjectGroup::Roles,
        MetadataKind::User => ObjectGroup::Users,
        MetadataKind::Dictionary => ObjectGroup::Dictionaries,
        _ => return None,
    })
}

/// The ancestors of an object, outermost first, ending at the object itself.
pub fn path_for(scope: &ObjectScope, identity: &ObjectIdentity) -> Result<Vec<String>, String> {
    let group = group_for(identity.kind).ok_or("This kind of object has no group.")?;
    let mut path = Vec::with_capacity(5);
    let database = scope.database.clone();
    if let Some(database) = &database {
        path.push(
            NodeId::Database {
                database: database.clone(),
            }
            .encode(),
        );
    }
    if let (Some(database), Some(namespace)) = (&database, &scope.namespace) {
        path.push(
            NodeId::Namespace {
                database: Some(database.clone()),
                namespace: namespace.clone(),
            }
            .encode(),
        );
        if let Some(relation) = &scope.relation {
            path.push(
                NodeId::Relation {
                    database: Some(database.clone()),
                    namespace: namespace.clone(),
                    relation: relation.clone(),
                }
                .encode(),
            );
        }
    }
    path.push(
        NodeId::ObjectGroup {
            scope: scope.clone(),
            group,
        }
        .try_encode()?,
    );
    path.push(
        NodeId::Object {
            scope: scope.clone(),
            identity: identity.clone(),
        }
        .try_encode()?,
    );
    Ok(path)
}

/// A hit for one object. A table-level object shows the table it belongs to.
pub fn object_hit(
    scope: &ObjectScope,
    identity: ObjectIdentity,
    detail: String,
) -> Result<MetadataSearchHit, String> {
    identity.validate(scope)?;
    let path = path_for(scope, &identity)?;
    // On PostgreSQL the namespace is the schema; on ClickHouse a dictionary's
    // database is the level that holds it, and server objects have neither.
    let namespace = match scope.shape() {
        Some(ScopeShape::Database) => scope.database.clone().unwrap_or_default(),
        _ => scope.namespace.clone().unwrap_or_default(),
    };
    // A PostgreSQL extension belongs to its database, which stays named;
    // ClickHouse's databases are the namespace level instead.
    let (database, namespace) = match (scope.shape(), identity.kind) {
        (Some(ScopeShape::Database), MetadataKind::Extension) => {
            (scope.database.clone(), String::new())
        }
        (Some(ScopeShape::Database), _) => (None, namespace),
        _ => (scope.database.clone(), namespace),
    };
    Ok(MetadataSearchHit::object(
        database,
        namespace,
        identity.name.clone(),
        identity.kind,
        detail,
        path,
    ))
}

fn failure(database: Option<&str>, group: ObjectGroup, message: String) -> MetadataSearchFailure {
    MetadataSearchFailure {
        database: database.map(str::to_string),
        group: group.label().to_string(),
        message,
    }
}

async fn rows(
    client: &Client,
    sql: &'static str,
    pattern: &str,
    limit: i64,
) -> Result<Vec<tokio_postgres::Row>, String> {
    crate::metadata::postgres::query_for_pipeline(client, sql, &[&pattern, &limit]).await
}

fn get<T: for<'a> tokio_postgres::types::FromSql<'a>>(
    row: &tokio_postgres::Row,
    index: usize,
) -> Result<T, String> {
    row.try_get(index)
        .map_err(crate::metadata::postgres::catalog_error)
}

/// Search one database's object groups. `server_wide` adds the server's own
/// groups (roles), which are searched once per profile rather than per
/// database. `room` is how many hits may still be added.
pub async fn postgres_objects(
    client: &Client,
    database: &str,
    pattern: &str,
    room: usize,
    server_wide: bool,
) -> Found {
    postgres_groups(
        database,
        room,
        server_wide,
        |group, limit| {
            let sql = match group {
                ObjectGroup::Functions => catalog::ROUTINE_SEARCH_SQL,
                ObjectGroup::Sequences => catalog::SEQUENCE_SEARCH_SQL,
                ObjectGroup::Types => catalog::TYPE_SEARCH_SQL,
                ObjectGroup::Triggers => catalog::TRIGGER_SEARCH_SQL,
                ObjectGroup::Constraints => catalog::CONSTRAINT_SEARCH_SQL,
                ObjectGroup::Extensions => catalog::EXTENSION_SEARCH_SQL,
                _ => catalog::ROLE_SEARCH_SQL,
            };
            rows(client, sql, pattern, limit)
        },
        |group, row| hit_from_row(group, database, &row),
    )
    .await
}

async fn postgres_groups<R, F, Q, D>(
    database: &str,
    room: usize,
    server_wide: bool,
    mut query_group: F,
    mut decode: D,
) -> Found
where
    F: FnMut(ObjectGroup, i64) -> Q,
    Q: std::future::Future<Output = Result<Vec<R>, String>>,
    D: FnMut(ObjectGroup, R) -> Result<MetadataSearchHit, String>,
{
    let mut found = Found::default();
    if room == 0 {
        found.truncated = true;
        return found;
    }
    let groups = [
        ObjectGroup::Functions,
        ObjectGroup::Sequences,
        ObjectGroup::Types,
        ObjectGroup::Triggers,
        ObjectGroup::Constraints,
        ObjectGroup::Extensions,
        ObjectGroup::Roles,
    ];
    // Each group can fill the available room independently. Bound every query
    // to room + 1, then merge in group order rather than reply order.
    let limit = room as i64 + 1;
    let requests = groups.map(|group| {
        let request = if group == ObjectGroup::Roles && !server_wide {
            None
        } else {
            Some(query_group(group, limit))
        };
        async move {
            match request {
                Some(request) => request.await,
                None => Ok(Vec::new()),
            }
        }
    });
    let results =
        crate::metadata::postgres::pipeline(requests, "Searching PostgreSQL metadata timed out.")
            .await;
    for (group, result) in groups.into_iter().zip(results) {
        if group == ObjectGroup::Roles && !server_wide {
            continue;
        }
        let rows = match result {
            Ok(rows) => rows,
            Err(message) => {
                found.failures.push(failure(Some(database), group, message));
                continue;
            }
        };
        let left = room.saturating_sub(found.hits.len());
        if rows.len() > left {
            found.truncated = true;
        }
        for row in rows.into_iter().take(left) {
            match decode(group, row) {
                Ok(hit) => found.hits.push(hit),
                Err(message) => {
                    found.failures.push(failure(Some(database), group, message));
                    break;
                }
            }
        }
    }
    found
}

fn hit_from_row(
    group: ObjectGroup,
    database: &str,
    row: &tokio_postgres::Row,
) -> Result<MetadataSearchHit, String> {
    let schema = |index: usize| -> Result<String, String> {
        let value: String = get(row, index)?;
        identifier(&value)?;
        Ok(value)
    };
    match group {
        ObjectGroup::Functions => {
            let namespace = schema(0)?;
            let name = schema(1)?;
            let prokind: String = get(row, 2)?;
            let arguments: String = get(row, 3)?;
            let result: String = get(row, 4)?;
            let signature: String = get(row, 5)?;
            let scope = ObjectScope::schema(database, &namespace);
            let (kind, detail) = if prokind == "p" {
                (MetadataKind::Procedure, format!("({arguments})"))
            } else {
                (MetadataKind::Function, format!("({arguments}) → {result}"))
            };
            let identity = ObjectIdentity::new(kind, &name, Some(signature), &scope)?;
            object_hit(&scope, identity, detail)
        }
        ObjectGroup::Sequences => {
            let namespace = schema(0)?;
            let scope = ObjectScope::schema(database, &namespace);
            let identity = ObjectIdentity::new(MetadataKind::Sequence, &schema(1)?, None, &scope)?;
            object_hit(&scope, identity, get(row, 2)?)
        }
        ObjectGroup::Types => {
            let namespace = schema(0)?;
            let scope = ObjectScope::schema(database, &namespace);
            let typtype: String = get(row, 2)?;
            let kind = match typtype.as_str() {
                "e" => MetadataKind::Enum,
                "d" => MetadataKind::Domain,
                "r" => MetadataKind::RangeType,
                _ => MetadataKind::CompositeType,
            };
            let identity = ObjectIdentity::new(kind, &schema(1)?, None, &scope)?;
            object_hit(&scope, identity, String::new())
        }
        ObjectGroup::Triggers | ObjectGroup::Constraints => {
            let namespace = schema(0)?;
            let relation = schema(1)?;
            let scope = ObjectScope::relation(database, &namespace, &relation);
            let kind = if group == ObjectGroup::Triggers {
                MetadataKind::Trigger
            } else {
                MetadataKind::Constraint
            };
            let identity = ObjectIdentity::new(kind, &schema(2)?, None, &scope)?;
            object_hit(&scope, identity, format!("on {relation}"))
        }
        ObjectGroup::Extensions => {
            let scope = ObjectScope::database(database);
            let identity = ObjectIdentity::new(MetadataKind::Extension, &schema(0)?, None, &scope)?;
            object_hit(&scope, identity, get(row, 1)?)
        }
        _ => {
            let scope = ObjectScope::server();
            let identity = ObjectIdentity::new(MetadataKind::Role, &schema(0)?, None, &scope)?;
            let login: bool = get(row, 1)?;
            object_hit(
                &scope,
                identity,
                if login {
                    "can log in".into()
                } else {
                    String::new()
                },
            )
        }
    }
}

pub const CH_FUNCTION_SEARCH_SQL: &str = "SELECT name, toString(origin) FROM system.functions \
WHERE origin IN ('SQLUserDefined','ExecutableUserDefined') \
AND positionCaseInsensitive(name, {term:String}) > 0 \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const CH_USER_SEARCH_SQL: &str = "SELECT name FROM system.users \
WHERE positionCaseInsensitive(name, {term:String}) > 0 \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const CH_ROLE_SEARCH_SQL: &str = "SELECT name FROM system.roles \
WHERE positionCaseInsensitive(name, {term:String}) > 0 \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const CH_DICTIONARY_SEARCH_SQL: &str = "SELECT database, name FROM system.dictionaries \
WHERE positionCaseInsensitive(name, {term:String}) > 0 \
ORDER BY database, name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

/// Search ClickHouse's server-wide object groups and every database's
/// dictionaries on the one connection that reaches them all.
pub async fn clickhouse_objects(catalog: &ClickHouseCatalog, term: &str, room: usize) -> Found {
    let mut found = Found::default();
    for group in [
        ObjectGroup::Functions,
        ObjectGroup::Users,
        ObjectGroup::Roles,
        ObjectGroup::Dictionaries,
    ] {
        let left = room.saturating_sub(found.hits.len());
        if left == 0 {
            found.truncated = true;
            break;
        }
        let sql = match group {
            ObjectGroup::Functions => CH_FUNCTION_SEARCH_SQL,
            ObjectGroup::Users => CH_USER_SEARCH_SQL,
            ObjectGroup::Roles => CH_ROLE_SEARCH_SQL,
            _ => CH_DICTIONARY_SEARCH_SQL,
        };
        let rows = match catalog.rows(sql, &[("term", term)], left + 1).await {
            Ok(rows) => rows,
            Err(message) => {
                found.failures.push(failure(None, group, message));
                continue;
            }
        };
        if rows.len() > left {
            found.truncated = true;
        }
        for row in rows.iter().take(left) {
            let built = (|| -> Result<MetadataSearchHit, String> {
                match group {
                    ObjectGroup::Dictionaries => {
                        let database = text(row, 0)?;
                        let name = text(row, 1)?;
                        let scope = if database.is_empty() {
                            ObjectScope::server()
                        } else {
                            ObjectScope::database(&database)
                        };
                        let identity =
                            ObjectIdentity::new(MetadataKind::Dictionary, &name, None, &scope)?;
                        object_hit(&scope, identity, String::new())
                    }
                    _ => {
                        let name = text(row, 0)?;
                        let (kind, detail) = match group {
                            ObjectGroup::Functions => (
                                MetadataKind::Function,
                                if text(row, 1)? == "ExecutableUserDefined" {
                                    "executable"
                                } else {
                                    "SQL"
                                }
                                .to_string(),
                            ),
                            ObjectGroup::Users => (MetadataKind::User, String::new()),
                            _ => (MetadataKind::Role, String::new()),
                        };
                        let scope = ObjectScope::server();
                        let identity = ObjectIdentity::new(kind, &name, None, &scope)?;
                        object_hit(&scope, identity, detail)
                    }
                }
            })();
            match built {
                Ok(hit) => found.hits.push(hit),
                Err(message) => {
                    found.failures.push(failure(None, group, message));
                    break;
                }
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_hit(name: &str) -> MetadataSearchHit {
        MetadataSearchHit::object(
            Some("shop".into()),
            "public".into(),
            name.into(),
            MetadataKind::Sequence,
            String::new(),
            Vec::new(),
        )
    }

    #[tokio::test]
    async fn postgres_group_pipeline_preserves_order_caps_hits_and_retains_late_errors() {
        let requests = std::cell::RefCell::new(Vec::new());
        let search = postgres_groups(
            "shop",
            2,
            false,
            |group, limit| {
                let (send, receive) = tokio::sync::oneshot::channel();
                requests.borrow_mut().push((group, limit, send));
                async move { receive.await.unwrap() }
            },
            |_, name| Ok(fixture_hit(name)),
        );
        tokio::pin!(search);
        assert!(futures_util::poll!(&mut search).is_pending());
        let requests = std::mem::take(&mut *requests.borrow_mut());
        assert_eq!(
            requests
                .iter()
                .map(|(group, limit, _)| (*group, *limit))
                .collect::<Vec<_>>(),
            vec![
                (ObjectGroup::Functions, 3),
                (ObjectGroup::Sequences, 3),
                (ObjectGroup::Types, 3),
                (ObjectGroup::Triggers, 3),
                (ObjectGroup::Constraints, 3),
                (ObjectGroup::Extensions, 3),
            ]
        );
        for (group, _, reply) in requests.into_iter().rev() {
            let rows = match group {
                ObjectGroup::Functions => Ok(vec!["first"]),
                ObjectGroup::Sequences => Ok(vec!["second", "overflow"]),
                ObjectGroup::Types => Err("Catalog access denied".into()),
                _ => Ok(vec![]),
            };
            reply.send(rows).unwrap();
        }
        let found = search.await;
        assert_eq!(
            found
                .hits
                .iter()
                .map(|hit| hit.object.as_str())
                .collect::<Vec<_>>(),
            ["first", "second"]
        );
        assert!(found.truncated);
        assert_eq!(found.failures.len(), 1);
        assert_eq!(found.failures[0].group, "types");
        assert_eq!(found.failures[0].database.as_deref(), Some("shop"));
        assert_eq!(found.failures[0].message, "Catalog access denied");
    }

    #[tokio::test]
    async fn postgres_group_decode_failure_keeps_earlier_hits_and_other_groups() {
        let found = postgres_groups(
            "shop",
            10,
            true,
            |group, limit| {
                assert_eq!(limit, 11);
                std::future::ready(Ok(match group {
                    ObjectGroup::Functions => vec!["first", "invalid", "unread"],
                    ObjectGroup::Sequences => vec!["second"],
                    ObjectGroup::Roles => vec!["role"],
                    _ => vec![],
                }))
            },
            |_, name| {
                if name == "invalid" {
                    Err("Invalid metadata".into())
                } else {
                    Ok(fixture_hit(name))
                }
            },
        )
        .await;
        assert_eq!(
            found
                .hits
                .iter()
                .map(|hit| hit.object.as_str())
                .collect::<Vec<_>>(),
            ["first", "second", "role"]
        );
        assert!(!found.truncated);
        assert_eq!(found.failures.len(), 1);
        assert_eq!(found.failures[0].group, "functions");
    }

    #[tokio::test]
    async fn postgres_group_search_with_no_room_does_not_issue_queries() {
        let queries = std::cell::Cell::new(0);
        let found = postgres_groups::<&str, _, _, _>(
            "shop",
            0,
            true,
            |_, _| {
                queries.set(queries.get() + 1);
                std::future::ready(Ok(vec![]))
            },
            |_, name| Ok(fixture_hit(name)),
        )
        .await;
        assert_eq!(queries.get(), 0);
        assert!(found.hits.is_empty());
        assert!(found.failures.is_empty());
        assert!(found.truncated);
    }

    #[test]
    fn a_hit_carries_every_ancestor_including_its_group() {
        let schema = ObjectScope::schema("shop", "public");
        let identity = ObjectIdentity::new(
            MetadataKind::Function,
            "lookup",
            Some("\"pg_catalog\".\"int4\"".into()),
            &schema,
        )
        .unwrap();
        let hit = object_hit(&schema, identity.clone(), "(integer)".into()).unwrap();
        assert_eq!(hit.database.as_deref(), Some("shop"));
        assert_eq!(hit.namespace, "public");
        assert_eq!(hit.path.len(), 4);
        assert_eq!(hit.path[0], "d\u{1f}shop");
        assert_eq!(hit.path[1], "n\u{1f}shop\u{1f}public");
        let NodeId::ObjectGroup { group, .. } = NodeId::parse(&hit.path[2]).unwrap() else {
            panic!("not a group");
        };
        assert_eq!(group, ObjectGroup::Functions);
        assert_eq!(
            NodeId::parse(&hit.path[3]).unwrap(),
            NodeId::Object {
                scope: schema,
                identity
            }
        );

        let table = ObjectScope::relation("shop", "public", "tickets");
        let trigger = ObjectIdentity::new(MetadataKind::Trigger, "t", None, &table).unwrap();
        let hit = object_hit(&table, trigger, String::new()).unwrap();
        assert_eq!(hit.path.len(), 5);
        assert_eq!(hit.path[2], "t\u{1f}shop\u{1f}public\u{1f}tickets");

        // Server objects name no database, and the group is their only parent.
        let server = ObjectScope::server();
        let role = ObjectIdentity::new(MetadataKind::Role, "reader", None, &server).unwrap();
        let hit = object_hit(&server, role, String::new()).unwrap();
        assert_eq!(hit.database, None);
        assert_eq!(hit.namespace, "");
        assert_eq!(hit.path.len(), 2);

        // A dictionary hangs off its database node on ClickHouse.
        let database = ObjectScope::database("shop");
        let dictionary =
            ObjectIdentity::new(MetadataKind::Dictionary, "lookup", None, &database).unwrap();
        let hit = object_hit(&database, dictionary, String::new()).unwrap();
        assert_eq!(hit.namespace, "shop");
        assert_eq!(hit.path.len(), 3);
        assert_eq!(hit.path[0], "d\u{1f}shop");
    }

    #[test]
    fn search_statements_bind_the_pattern_and_never_read_a_credential() {
        for sql in [
            catalog::ROUTINE_SEARCH_SQL,
            catalog::SEQUENCE_SEARCH_SQL,
            catalog::TYPE_SEARCH_SQL,
            catalog::TRIGGER_SEARCH_SQL,
            catalog::CONSTRAINT_SEARCH_SQL,
            catalog::EXTENSION_SEARCH_SQL,
            catalog::ROLE_SEARCH_SQL,
        ] {
            assert!(sql.contains("ILIKE $1 ESCAPE"), "{sql}");
            assert!(sql.contains("LIMIT $2"), "{sql}");
            assert!(
                !sql.contains("pg_authid") && !sql.contains("rolpassword"),
                "{sql}"
            );
        }
        for sql in [
            CH_FUNCTION_SEARCH_SQL,
            CH_USER_SEARCH_SQL,
            CH_ROLE_SEARCH_SQL,
            CH_DICTIONARY_SEARCH_SQL,
        ] {
            assert!(
                sql.contains("{term:String}") && sql.contains("{limit:UInt32}"),
                "{sql}"
            );
        }
    }
}
