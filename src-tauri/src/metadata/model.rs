use super::objects::{
    within_id_budget, ObjectCapabilities, ObjectGroup, ObjectIdentity, ObjectScope,
};
use crate::connections::model::Engine;
use serde::{Deserialize, Serialize};

pub const MAX_CHILDREN: usize = 1_000;
pub const MAX_SEARCH_HITS: usize = 200;
pub const MIN_SEARCH_CHARS: usize = 2;
pub const MAX_SEARCH_CHARS: usize = 128;
pub const MAX_IDENTIFIER_BYTES: usize = 256;
pub const MAX_NODE_ID_BYTES: usize = 1024;
// Identifiers may contain almost anything, so the path separator must be a
// character no real object name uses. A name that still contains it cannot be
// addressed unambiguously and is refused rather than silently hidden.
pub const SEPARATOR: char = '\u{1f}';

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum MetadataKind {
    Database,
    Namespace,
    Table,
    View,
    Column,
    Group,
    Key,
    ForeignKey,
    Index,
    Function,
    Procedure,
    Sequence,
    Enum,
    Domain,
    CompositeType,
    RangeType,
    Trigger,
    Constraint,
    Extension,
    Role,
    User,
    Dictionary,
    MaterializedView,
    ForeignTable,
    ExternalTable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyGroup {
    Keys,
    ForeignKeys,
    Indexes,
}
impl KeyGroup {
    pub const ALL: [Self; 3] = [Self::Keys, Self::ForeignKeys, Self::Indexes];
    pub fn slug(self) -> &'static str {
        match self {
            Self::Keys => "keys",
            Self::ForeignKeys => "foreign-keys",
            Self::Indexes => "indexes",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Keys => "keys",
            Self::ForeignKeys => "foreign keys",
            Self::Indexes => "indexes",
        }
    }
    pub fn from_slug(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|g| g.slug() == raw)
    }
    #[cfg(test)]
    pub fn from_label(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|g| g.label() == raw)
    }
    pub fn entry_kind(self) -> MetadataKind {
        match self {
            Self::Keys => MetadataKind::Key,
            Self::ForeignKeys => MetadataKind::ForeignKey,
            Self::Indexes => MetadataKind::Index,
        }
    }
}

/// Where a node lives. A profile browses a server rather than one database, so
/// every level names the database it belongs to — except on an engine whose
/// whole server is reachable from one connection. ClickHouse is one: its
/// databases are the level PostgreSQL calls a schema, and it needs no database
/// part below them, which is why the part is optional rather than required.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NodeId {
    Database {
        database: String,
    },
    Namespace {
        database: Option<String>,
        namespace: String,
    },
    Relation {
        database: Option<String>,
        namespace: String,
        relation: String,
    },
    Column {
        database: Option<String>,
        namespace: String,
        relation: String,
        column: String,
    },
    Group {
        database: Option<String>,
        namespace: String,
        relation: String,
        group: KeyGroup,
    },
    Entry {
        database: Option<String>,
        namespace: String,
        relation: String,
        group: KeyGroup,
        name: String,
    },
    /// A lazily loaded list of one kind of object inside a scope.
    ObjectGroup {
        scope: ObjectScope,
        group: ObjectGroup,
    },
    /// One object. Its kind and scope are part of its identity.
    Object {
        scope: ObjectScope,
        identity: ObjectIdentity,
    },
}

/// What a caller asked to expand, once the parent id has been checked against
/// the level it must address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Expansion {
    /// The server's databases: what a profile's root shows on both engines.
    Databases,
    Namespaces {
        database: String,
    },
    Relations {
        database: Option<String>,
        namespace: String,
    },
    Columns {
        database: Option<String>,
        namespace: String,
        relation: String,
    },
    Group {
        database: Option<String>,
        namespace: String,
        relation: String,
        group: KeyGroup,
    },
    ObjectGroup {
        scope: ObjectScope,
        group: ObjectGroup,
    },
}

impl Expansion {
    /// The database this listing must be read from, or None for the one the
    /// profile itself connects to.
    pub fn database(&self) -> Option<&str> {
        match self {
            Self::Databases => None,
            Self::Namespaces { database } => Some(database),
            Self::Relations { database, .. }
            | Self::Columns { database, .. }
            | Self::Group { database, .. } => database.as_deref(),
            Self::ObjectGroup { scope, .. } => scope.database.as_deref(),
        }
    }
    /// The id of the node whose children this listing is, empty at the root.
    /// It is the cache's scope key, so it must name the parent exactly.
    pub fn parent_id(&self) -> String {
        match self {
            Self::Databases => String::new(),
            Self::Namespaces { database } => NodeId::Database {
                database: database.clone(),
            }
            .encode(),
            // Without a database the parent is the database node itself: on
            // ClickHouse a database holds relations with no schema between.
            Self::Relations {
                database: None,
                namespace,
            } => NodeId::Database {
                database: namespace.clone(),
            }
            .encode(),
            Self::Relations {
                database,
                namespace,
            } => NodeId::Namespace {
                database: database.clone(),
                namespace: namespace.clone(),
            }
            .encode(),
            Self::Columns {
                database,
                namespace,
                relation,
            } => NodeId::Relation {
                database: database.clone(),
                namespace: namespace.clone(),
                relation: relation.clone(),
            }
            .encode(),
            Self::Group {
                database,
                namespace,
                relation,
                group,
            } => NodeId::Group {
                database: database.clone(),
                namespace: namespace.clone(),
                relation: relation.clone(),
                group: *group,
            }
            .encode(),
            Self::ObjectGroup { scope, group } => NodeId::ObjectGroup {
                scope: scope.clone(),
                group: *group,
            }
            .encode(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MetadataNode {
    pub id: String,
    pub kind: MetadataKind,
    pub name: String,
    pub detail: String,
    pub expandable: bool,
    pub primary_key: bool,
    /// What an object's menu may offer. Absent for tables, columns and keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub capabilities: Option<ObjectCapabilities>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MetadataChildren {
    pub nodes: Vec<MetadataNode>,
    pub truncated: bool,
    pub source: MetadataSource,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub loaded_at_ms: u64,
    /// Set when the cache could not be used and the tree fell back to the
    /// server. The tree still works; the reader should know it is slower.
    pub warning: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum MetadataSource {
    Cache,
    Server,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MetadataSearchHit {
    /// The database the hit was found in, or None on an engine whose databases
    /// are themselves the `namespace` below.
    pub database: Option<String>,
    pub namespace: String,
    pub object: String,
    pub column: Option<String>,
    pub kind: MetadataKind,
    /// The hit's ancestors, outermost first, ending at the hit itself. Built
    /// here so revealing a hit never requires the tree to know the shape of
    /// the engine it is browsing.
    pub path: Vec<String>,
    /// What the tree row would show beside the name, such as a routine's
    /// signature. Empty for tables and columns.
    pub detail: String,
}

impl MetadataSearchHit {
    pub fn new(
        database: Option<String>,
        namespace: String,
        object: String,
        column: Option<String>,
        kind: MetadataKind,
    ) -> Self {
        let mut path = Vec::with_capacity(4);
        match &database {
            Some(database) => {
                path.push(
                    NodeId::Database {
                        database: database.clone(),
                    }
                    .encode(),
                );
                path.push(
                    NodeId::Namespace {
                        database: Some(database.clone()),
                        namespace: namespace.clone(),
                    }
                    .encode(),
                );
            }
            None => path.push(
                NodeId::Database {
                    database: namespace.clone(),
                }
                .encode(),
            ),
        }
        path.push(
            NodeId::Relation {
                database: database.clone(),
                namespace: namespace.clone(),
                relation: object.clone(),
            }
            .encode(),
        );
        if let Some(column) = &column {
            path.push(
                NodeId::Column {
                    database: database.clone(),
                    namespace: namespace.clone(),
                    relation: object.clone(),
                    column: column.clone(),
                }
                .encode(),
            );
        }
        Self {
            database,
            namespace,
            object,
            column,
            kind,
            path,
            detail: String::new(),
        }
    }

    /// A hit on an object other than a table or column. The caller supplies
    /// the exact ancestor path, which includes the object's group.
    pub fn object(
        database: Option<String>,
        namespace: String,
        object: String,
        kind: MetadataKind,
        detail: String,
        path: Vec<String>,
    ) -> Self {
        Self {
            database,
            namespace,
            object,
            column: None,
            kind,
            path,
            detail,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MetadataSearchResult {
    pub hits: Vec<MetadataSearchHit>,
    pub truncated: bool,
    /// The databases the search actually covered, so a tree showing more of
    /// them never lets an empty result be read as an empty server.
    pub scope: Vec<String>,
    /// Groups that could not be searched. A failed group is reported here
    /// rather than treated as an empty, successful search of that group.
    pub failures: Vec<MetadataSearchFailure>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MetadataSearchFailure {
    /// The database whose catalog failed, or None for a server-wide group.
    pub database: Option<String>,
    pub group: String,
    pub message: String,
}

const UNADDRESSABLE: &str =
    "The server reported an object name SonicDB cannot address. Use search to reach it.";
const MALFORMED: &str = "Invalid metadata node identifier.";

impl NodeId {
    pub fn encode(&self) -> String {
        match self {
            Self::Database { database } => format!("d{SEPARATOR}{database}"),
            Self::Namespace {
                database: None,
                namespace,
            } => format!("n{SEPARATOR}{namespace}"),
            Self::Namespace {
                database: Some(database),
                namespace,
            } => format!("n{SEPARATOR}{database}{SEPARATOR}{namespace}"),
            Self::Relation {
                database: None,
                namespace,
                relation,
            } => format!("t{SEPARATOR}{namespace}{SEPARATOR}{relation}"),
            Self::Relation {
                database: Some(database),
                namespace,
                relation,
            } => format!("t{SEPARATOR}{database}{SEPARATOR}{namespace}{SEPARATOR}{relation}"),
            Self::Column {
                database: None,
                namespace,
                relation,
                column,
            } => format!("c{SEPARATOR}{namespace}{SEPARATOR}{relation}{SEPARATOR}{column}"),
            Self::Column {
                database: Some(database),
                namespace,
                relation,
                column,
            } => format!(
                "c{SEPARATOR}{database}{SEPARATOR}{namespace}{SEPARATOR}{relation}{SEPARATOR}{column}"
            ),
            Self::Group { database, namespace, relation, group } => {
                let mut parts = vec!["g"];
                if let Some(database) = database { parts.push(database) }
                parts.extend([namespace.as_str(), relation.as_str(), group.slug()]);
                parts.join(&SEPARATOR.to_string())
            }
            Self::Entry { database, namespace, relation, group, name } => {
                let mut parts = vec!["e"];
                if let Some(database) = database { parts.push(database) }
                parts.extend([namespace.as_str(), relation.as_str(), group.slug(), name.as_str()]);
                parts.join(&SEPARATOR.to_string())
            }
            Self::ObjectGroup { scope, group } => {
                let [database, namespace, relation] = scope.id_parts();
                ["o", database, namespace, relation, group.slug()].join(&SEPARATOR.to_string())
            }
            Self::Object { scope, identity } => {
                let [database, namespace, relation] = scope.id_parts();
                let signature = identity.id_signature();
                [
                    "x",
                    database,
                    namespace,
                    relation,
                    crate::metadata::objects::kind_slug(identity.kind).unwrap_or("invalid"),
                    identity.name.as_str(),
                    signature.as_str(),
                ]
                .join(&SEPARATOR.to_string())
            }
        }
    }

    /// Encode an id after checking that it is valid and fits the id budget.
    /// Object ids use this so an over-long signature is an error rather than
    /// an id that parses as a different object.
    pub fn try_encode(&self) -> Result<String, String> {
        match self {
            Self::ObjectGroup { scope, group } => group.validate(scope)?,
            Self::Object { scope, identity } => identity.validate(scope)?,
            _ => {}
        }
        within_id_budget(self.encode())
    }
    pub fn parse(raw: &str) -> Result<Self, String> {
        if raw.is_empty() || raw.len() > MAX_NODE_ID_BYTES {
            return Err(MALFORMED.into());
        }
        let mut parts = raw.split(SEPARATOR);
        let tag = parts.next().unwrap_or_default();
        let rest: Vec<&str> = parts.collect();
        // Object ids hold scope parts and a signature that may be empty, so
        // they validate their own parts instead of using the generic check.
        match (tag, rest.as_slice()) {
            ("o", [database, namespace, relation, slug]) => {
                let scope = ObjectScope::from_id_parts(database, namespace, relation)
                    .map_err(|_| MALFORMED.to_string())?;
                let group = ObjectGroup::from_slug(slug).ok_or(MALFORMED)?;
                group.validate(&scope).map_err(|_| MALFORMED.to_string())?;
                return Ok(Self::ObjectGroup { scope, group });
            }
            ("x", [database, namespace, relation, kind, name, signature]) => {
                let scope = ObjectScope::from_id_parts(database, namespace, relation)
                    .map_err(|_| MALFORMED.to_string())?;
                let identity = ObjectIdentity::from_id_parts(&scope, kind, name, signature)?;
                return Ok(Self::Object { scope, identity });
            }
            ("o" | "x", _) => return Err(MALFORMED.into()),
            _ => {}
        }
        for part in &rest {
            identifier(part).map_err(|_| MALFORMED.to_string())?;
        }
        // The tag carries the level and the count says whether a database is
        // named, so neither is ever inferred from the other.
        Ok(match (tag, rest.as_slice()) {
            ("d", [database]) => Self::Database {
                database: (*database).into(),
            },
            ("n", [namespace]) => Self::Namespace {
                database: None,
                namespace: (*namespace).into(),
            },
            ("n", [database, namespace]) => Self::Namespace {
                database: Some((*database).into()),
                namespace: (*namespace).into(),
            },
            ("t", [namespace, relation]) => Self::Relation {
                database: None,
                namespace: (*namespace).into(),
                relation: (*relation).into(),
            },
            ("t", [database, namespace, relation]) => Self::Relation {
                database: Some((*database).into()),
                namespace: (*namespace).into(),
                relation: (*relation).into(),
            },
            ("c", [namespace, relation, column]) => Self::Column {
                database: None,
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                column: (*column).into(),
            },
            ("c", [database, namespace, relation, column]) => Self::Column {
                database: Some((*database).into()),
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                column: (*column).into(),
            },
            ("g", [namespace, relation, slug]) => Self::Group {
                database: None,
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
            },
            ("g", [database, namespace, relation, slug]) => Self::Group {
                database: Some((*database).into()),
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
            },
            ("e", [namespace, relation, slug, name]) => Self::Entry {
                database: None,
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
                name: (*name).into(),
            },
            ("e", [database, namespace, relation, slug, name]) => Self::Entry {
                database: Some((*database).into()),
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
                name: (*name).into(),
            },
            _ => return Err(MALFORMED.into()),
        })
    }
}

/// Accept an identifier the server reported, or refuse the whole response.
/// Skipping the offending row instead would hide an object that exists, which
/// is a worse failure in a schema browser than an explicit error.
pub fn identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || value.contains(SEPARATOR)
        || value.contains('\0')
    {
        return Err(UNADDRESSABLE.into());
    }
    Ok(())
}

/// Resolve the parent a caller sent into the level it is allowed to expand.
/// The engine decides what a database contains: PostgreSQL puts schemas there
/// and cannot cross a database on one connection, ClickHouse puts tables there.
pub fn expansion(engine: &Engine, parent: Option<&str>) -> Result<Expansion, String> {
    let Some(raw) = parent else {
        return Ok(Expansion::Databases);
    };
    Ok(match NodeId::parse(raw)? {
        NodeId::Database { database } => match engine {
            Engine::PostgreSql | Engine::Redshift => Expansion::Namespaces { database },
            Engine::ClickHouse => Expansion::Relations {
                database: None,
                namespace: database,
            },
        },
        NodeId::Namespace {
            database,
            namespace,
        } => Expansion::Relations {
            database,
            namespace,
        },
        NodeId::Relation {
            database,
            namespace,
            relation,
        } => Expansion::Columns {
            database,
            namespace,
            relation,
        },
        NodeId::Column { .. } => return Err("A column has no children.".into()),
        NodeId::Group {
            database,
            namespace,
            relation,
            group,
        } => Expansion::Group {
            database,
            namespace,
            relation,
            group,
        },
        NodeId::Entry { .. } => return Err("A key or an index has no children.".into()),
        NodeId::ObjectGroup { scope, group } => Expansion::ObjectGroup { scope, group },
        NodeId::Object { .. } => return Err("This object has no children.".into()),
    })
}

pub fn search_term(raw: &str) -> Result<String, String> {
    let term = raw.trim();
    let length = term.chars().count();
    if !(MIN_SEARCH_CHARS..=MAX_SEARCH_CHARS).contains(&length)
        || term.chars().any(char::is_control)
    {
        return Err(format!(
            "Search for between {MIN_SEARCH_CHARS} and {MAX_SEARCH_CHARS} characters without control characters."
        ));
    }
    Ok(term.into())
}

/// Wrap a search term as a PostgreSQL LIKE pattern. The term is bound as a
/// parameter, so this is not about injection: unescaped wildcards would
/// silently change which objects match.
pub fn like_pattern(term: &str) -> String {
    let mut pattern = String::with_capacity(term.len() + 2);
    pattern.push('%');
    for character in term.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

#[cfg(test)]
mod tests {
    #[test]
    fn ipc_wire_metadata_source_retains_cache_and_server_strings() {
        assert_eq!(
            serde_json::to_value(super::MetadataSource::Cache).unwrap(),
            "cache"
        );
        assert_eq!(
            serde_json::to_value(super::MetadataSource::Server).unwrap(),
            "server"
        );
    }
    use super::*;

    #[test]
    fn groups_and_entries_round_trip_and_only_groups_expand() {
        for database in [None, Some("shop".to_string())] {
            for group in KeyGroup::ALL {
                let id = NodeId::Group {
                    database: database.clone(),
                    namespace: "public".into(),
                    relation: "orders".into(),
                    group,
                };
                assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
                let entry = NodeId::Entry {
                    database: database.clone(),
                    namespace: "public".into(),
                    relation: "orders".into(),
                    group,
                    name: "some key".into(),
                };
                assert_eq!(NodeId::parse(&entry.encode()).unwrap(), entry);
                assert!(expansion(&Engine::PostgreSql, Some(&entry.encode())).is_err());
                assert_eq!(
                    expansion(&Engine::PostgreSql, Some(&id.encode()))
                        .unwrap()
                        .parent_id(),
                    id.encode()
                );
            }
        }
        assert!(NodeId::parse(&format!(
            "g{SEPARATOR}public{SEPARATOR}orders{SEPARATOR}bogus"
        ))
        .is_err());
    }

    fn ids() -> Vec<NodeId> {
        vec![
            NodeId::Database {
                database: "postgres".into(),
            },
            NodeId::Namespace {
                database: None,
                namespace: "public".into(),
            },
            NodeId::Namespace {
                database: Some("kcell-zoo".into()),
                namespace: "public".into(),
            },
            NodeId::Relation {
                database: None,
                namespace: "public".into(),
                relation: "orders".into(),
            },
            NodeId::Relation {
                database: Some("demo gen".into()),
                namespace: "public".into(),
                relation: "orders".into(),
            },
            NodeId::Column {
                database: None,
                namespace: "wei rd.name".into(),
                relation: "tab\tle".into(),
                column: "id".into(),
            },
            NodeId::Column {
                database: Some("demo gen".into()),
                namespace: "wei rd.name".into(),
                relation: "tab\tle".into(),
                column: "id".into(),
            },
        ]
    }

    #[test]
    fn ids_round_trip_through_names_that_contain_punctuation() {
        for id in ids() {
            assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
        }
    }

    #[test]
    fn a_database_part_is_told_from_a_missing_one_by_how_many_parts_follow() {
        assert_eq!(
            NodeId::parse("n\u{1f}sales").unwrap(),
            NodeId::Namespace {
                database: None,
                namespace: "sales".into()
            }
        );
        assert_eq!(
            NodeId::parse("n\u{1f}shop\u{1f}sales").unwrap(),
            NodeId::Namespace {
                database: Some("shop".into()),
                namespace: "sales".into()
            }
        );
    }

    #[test]
    fn parsing_rejects_unknown_levels_and_malformed_paths() {
        let long = format!("n\u{1f}{}", "x".repeat(MAX_NODE_ID_BYTES));
        for raw in [
            "",
            "n",
            "d",
            "d\u{1f}shop\u{1f}public",
            "x\u{1f}public",
            "n\u{1f}a\u{1f}b\u{1f}c",
            "t\u{1f}public",
            "t\u{1f}a\u{1f}b\u{1f}c\u{1f}d",
            "c\u{1f}public\u{1f}orders",
            "c\u{1f}a\u{1f}b\u{1f}c\u{1f}d\u{1f}e",
            "n\u{1f}",
            "n\u{1f}pub\0lic",
            &long,
        ] {
            assert!(NodeId::parse(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn server_identifiers_that_cannot_be_addressed_are_refused() {
        for value in [
            "",
            "a\u{1f}b",
            "a\0b",
            &"x".repeat(MAX_IDENTIFIER_BYTES + 1),
        ] {
            assert!(identifier(value).is_err(), "accepted {value:?}");
        }
        for value in [
            "public",
            "Ordres",
            "таблица",
            &"x".repeat(MAX_IDENTIFIER_BYTES),
        ] {
            assert!(identifier(value).is_ok(), "rejected {value:?}");
        }
    }

    #[test]
    fn both_engines_start_at_the_servers_databases() {
        for engine in [Engine::PostgreSql, Engine::ClickHouse] {
            assert_eq!(expansion(&engine, None).unwrap(), Expansion::Databases);
        }
    }

    #[test]
    fn expanding_a_database_asks_the_engine_what_it_holds() {
        // PostgreSQL cannot see another database's objects on the connection
        // it is on, so its databases hold schemas and are read one at a time.
        assert_eq!(
            expansion(&Engine::PostgreSql, Some("d\u{1f}shop")).unwrap(),
            Expansion::Namespaces {
                database: "shop".into()
            }
        );
        // ClickHouse's databases are the same level, and hold tables directly.
        assert_eq!(
            expansion(&Engine::ClickHouse, Some("d\u{1f}shop")).unwrap(),
            Expansion::Relations {
                database: None,
                namespace: "shop".into()
            }
        );
    }

    #[test]
    fn expansion_matches_the_level_the_parent_addresses() {
        assert_eq!(
            expansion(&Engine::PostgreSql, Some("n\u{1f}shop\u{1f}public")).unwrap(),
            Expansion::Relations {
                database: Some("shop".into()),
                namespace: "public".into()
            }
        );
        assert_eq!(
            expansion(
                &Engine::PostgreSql,
                Some("t\u{1f}shop\u{1f}public\u{1f}orders")
            )
            .unwrap(),
            Expansion::Columns {
                database: Some("shop".into()),
                namespace: "public".into(),
                relation: "orders".into()
            }
        );
        assert_eq!(
            expansion(&Engine::ClickHouse, Some("t\u{1f}public\u{1f}orders")).unwrap(),
            Expansion::Columns {
                database: None,
                namespace: "public".into(),
                relation: "orders".into()
            }
        );
        // A column is a leaf: asking for its children is a caller error, not an
        // empty list, because it means the frontend lost track of the level.
        assert!(expansion(
            &Engine::PostgreSql,
            Some("c\u{1f}shop\u{1f}public\u{1f}orders\u{1f}id")
        )
        .is_err());
    }

    #[test]
    fn a_listing_names_the_node_it_hangs_under() {
        assert_eq!(Expansion::Databases.parent_id(), "");
        assert_eq!(
            Expansion::Namespaces {
                database: "shop".into()
            }
            .parent_id(),
            "d\u{1f}shop"
        );
        assert_eq!(
            Expansion::Relations {
                database: Some("shop".into()),
                namespace: "public".into()
            }
            .parent_id(),
            "n\u{1f}shop\u{1f}public"
        );
        // ClickHouse hangs its tables straight off the database node.
        assert_eq!(
            Expansion::Relations {
                database: None,
                namespace: "shop".into()
            }
            .parent_id(),
            "d\u{1f}shop"
        );
        assert_eq!(
            Expansion::Columns {
                database: Some("shop".into()),
                namespace: "public".into(),
                relation: "orders".into()
            }
            .parent_id(),
            "t\u{1f}shop\u{1f}public\u{1f}orders"
        );
    }

    #[test]
    fn a_hit_carries_the_path_that_reveals_it() {
        let postgres = MetadataSearchHit::new(
            Some("shop".into()),
            "public".into(),
            "orders".into(),
            Some("id".into()),
            MetadataKind::Column,
        );
        assert_eq!(
            postgres.path,
            vec![
                "d\u{1f}shop",
                "n\u{1f}shop\u{1f}public",
                "t\u{1f}shop\u{1f}public\u{1f}orders",
                "c\u{1f}shop\u{1f}public\u{1f}orders\u{1f}id",
            ]
        );
        // Without a database the namespace is one: ClickHouse's own level.
        let clickhouse = MetadataSearchHit::new(
            None,
            "shop".into(),
            "orders".into(),
            None,
            MetadataKind::Table,
        );
        assert_eq!(
            clickhouse.path,
            vec!["d\u{1f}shop", "t\u{1f}shop\u{1f}orders"]
        );
    }

    #[test]
    fn search_terms_are_bounded_and_trimmed() {
        assert_eq!(search_term("  ord  ").unwrap(), "ord");
        assert_eq!(search_term("ор").unwrap(), "ор");
        for raw in [
            "",
            " ",
            "o",
            " o ",
            &"x".repeat(MAX_SEARCH_CHARS + 1),
            "a\0b",
            "a\nb",
        ] {
            assert!(search_term(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn like_patterns_escape_wildcards_so_matching_stays_literal() {
        assert_eq!(like_pattern("ord"), "%ord%");
        assert_eq!(like_pattern("100%"), "%100\\%%");
        assert_eq!(like_pattern("a_b"), "%a\\_b%");
        assert_eq!(like_pattern("back\\slash"), "%back\\\\slash%");
    }
}
