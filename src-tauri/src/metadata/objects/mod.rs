//! Scoped identities, capabilities and action types shared by every object
//! the explorer can show beyond tables and columns. Engine-specific catalog
//! reads, definitions and scripts live in sibling modules.

use super::model::{identifier, MetadataKind, MAX_NODE_ID_BYTES, SEPARATOR};
use crate::connections::model::Engine;
use serde::{Deserialize, Serialize};

pub(crate) mod clickhouse;
#[cfg(test)]
mod live_tests;
pub(crate) mod postgres_actions;
pub(crate) mod postgres_catalog;
pub(crate) mod postgres_definition;
pub(crate) mod search;
#[cfg(test)]
mod tests;

/// A signature is longer than a name because it lists every argument type, but
/// it stays well inside the node id budget so an overload is never truncated
/// into another one.
pub const MAX_SIGNATURE_BYTES: usize = 512;

/// The owner of an object. Which parts are present is its level: nothing for
/// the server, a database, a schema in a database, or a relation inside one.
/// Absent parts are never fabricated, so a role has no database.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ObjectScope {
    pub database: Option<String>,
    pub namespace: Option<String>,
    pub relation: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScopeShape {
    Server,
    Database,
    Schema,
    Relation,
}

impl ObjectScope {
    pub fn server() -> Self {
        Self::default()
    }
    pub fn database(database: &str) -> Self {
        Self {
            database: Some(database.into()),
            ..Self::default()
        }
    }
    pub fn schema(database: &str, namespace: &str) -> Self {
        Self {
            database: Some(database.into()),
            namespace: Some(namespace.into()),
            relation: None,
        }
    }
    pub fn relation(database: &str, namespace: &str, relation: &str) -> Self {
        Self {
            database: Some(database.into()),
            namespace: Some(namespace.into()),
            relation: Some(relation.into()),
        }
    }

    /// The level these parts describe, or None for a combination no node can
    /// have, such as a relation without the schema that holds it.
    pub fn shape(&self) -> Option<ScopeShape> {
        match (&self.database, &self.namespace, &self.relation) {
            (None, None, None) => Some(ScopeShape::Server),
            (Some(_), None, None) => Some(ScopeShape::Database),
            (Some(_), Some(_), None) => Some(ScopeShape::Schema),
            (Some(_), Some(_), Some(_)) => Some(ScopeShape::Relation),
            _ => None,
        }
    }

    /// The three scope parts in their fixed id positions; an absent part is
    /// empty, which no real identifier can be.
    pub(super) fn id_parts(&self) -> [&str; 3] {
        [
            self.database.as_deref().unwrap_or(""),
            self.namespace.as_deref().unwrap_or(""),
            self.relation.as_deref().unwrap_or(""),
        ]
    }

    pub(super) fn from_id_parts(
        database: &str,
        namespace: &str,
        relation: &str,
    ) -> Result<Self, String> {
        let part = |value: &str| -> Result<Option<String>, String> {
            if value.is_empty() {
                return Ok(None);
            }
            identifier(value)?;
            Ok(Some(value.to_string()))
        };
        let scope = Self {
            database: part(database)?,
            namespace: part(namespace)?,
            relation: part(relation)?,
        };
        scope.shape().ok_or_else(malformed)?;
        Ok(scope)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObjectGroup {
    Functions,
    Procedures,
    Sequences,
    Enums,
    Domains,
    Types,
    Triggers,
    Constraints,
    Extensions,
    Roles,
    Users,
    Dictionaries,
}

impl ObjectGroup {
    pub const ALL: [Self; 12] = [
        Self::Functions,
        Self::Procedures,
        Self::Sequences,
        Self::Enums,
        Self::Domains,
        Self::Types,
        Self::Triggers,
        Self::Constraints,
        Self::Extensions,
        Self::Roles,
        Self::Users,
        Self::Dictionaries,
    ];
    pub fn slug(self) -> &'static str {
        match self {
            Self::Functions => "functions",
            Self::Procedures => "procedures",
            Self::Sequences => "sequences",
            Self::Enums => "enums",
            Self::Domains => "domains",
            Self::Types => "types",
            Self::Triggers => "triggers",
            Self::Constraints => "constraints",
            Self::Extensions => "extensions",
            Self::Roles => "roles",
            Self::Users => "users",
            Self::Dictionaries => "dictionaries",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Functions => "functions",
            Self::Procedures => "procedures",
            Self::Sequences => "sequences",
            Self::Enums => "enums",
            Self::Domains => "domains",
            Self::Types => "types",
            Self::Triggers => "triggers",
            Self::Constraints => "constraints",
            Self::Extensions => "extensions",
            Self::Roles => "roles",
            Self::Users => "users",
            Self::Dictionaries => "dictionaries",
        }
    }
    pub fn from_slug(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|group| group.slug() == raw)
    }
    /// The levels this group can hang under. A function group sits in a
    /// PostgreSQL schema or, for ClickHouse, directly below the server.
    pub fn shapes(self) -> &'static [ScopeShape] {
        match self {
            Self::Functions => &[ScopeShape::Server, ScopeShape::Schema],
            Self::Procedures | Self::Sequences | Self::Enums | Self::Domains | Self::Types => {
                &[ScopeShape::Schema]
            }
            Self::Triggers | Self::Constraints => &[ScopeShape::Relation],
            Self::Extensions => &[ScopeShape::Database],
            Self::Dictionaries => &[ScopeShape::Server, ScopeShape::Database],
            Self::Roles | Self::Users => &[ScopeShape::Server],
        }
    }
    /// The kinds of object this group lists.
    pub fn kinds(self) -> &'static [MetadataKind] {
        match self {
            Self::Functions => &[MetadataKind::Function],
            Self::Procedures => &[MetadataKind::Procedure],
            Self::Sequences => &[MetadataKind::Sequence],
            Self::Enums => &[MetadataKind::Enum],
            Self::Domains => &[MetadataKind::Domain],
            Self::Types => &[MetadataKind::CompositeType, MetadataKind::RangeType],
            Self::Triggers => &[MetadataKind::Trigger],
            Self::Constraints => &[MetadataKind::Constraint],
            Self::Extensions => &[MetadataKind::Extension],
            Self::Roles => &[MetadataKind::Role],
            Self::Users => &[MetadataKind::User],
            Self::Dictionaries => &[MetadataKind::Dictionary],
        }
    }
    pub fn validate(self, scope: &ObjectScope) -> Result<(), String> {
        match scope.shape() {
            Some(shape) if self.shapes().contains(&shape) => Ok(()),
            _ => Err(malformed()),
        }
    }
}

/// One object inside a scope. A routine's signature is its canonical,
/// schema-qualified input types, never its displayed argument names, so two
/// overloads can never share an identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObjectIdentity {
    pub kind: MetadataKind,
    pub name: String,
    pub signature: Option<String>,
}

fn malformed() -> String {
    "Invalid metadata node identifier.".into()
}

fn is_routine(kind: MetadataKind) -> bool {
    matches!(kind, MetadataKind::Function | MetadataKind::Procedure)
}

/// The levels an object of this kind can belong to, or None for a kind that is
/// not an independently addressed object (tables, columns and keys keep their
/// existing node ids).
pub fn kind_shapes(kind: MetadataKind) -> Option<&'static [ScopeShape]> {
    Some(match kind {
        MetadataKind::Function => &[ScopeShape::Server, ScopeShape::Schema],
        MetadataKind::Procedure
        | MetadataKind::Sequence
        | MetadataKind::Enum
        | MetadataKind::Domain
        | MetadataKind::CompositeType
        | MetadataKind::RangeType => &[ScopeShape::Schema],
        MetadataKind::Trigger | MetadataKind::Constraint => &[ScopeShape::Relation],
        MetadataKind::Extension => &[ScopeShape::Database],
        MetadataKind::Dictionary => &[ScopeShape::Server, ScopeShape::Database],
        MetadataKind::Role | MetadataKind::User => &[ScopeShape::Server],
        _ => return None,
    })
}

const KIND_SLUGS: [(MetadataKind, &str); 13] = [
    (MetadataKind::Function, "function"),
    (MetadataKind::Procedure, "procedure"),
    (MetadataKind::Sequence, "sequence"),
    (MetadataKind::Enum, "enum"),
    (MetadataKind::Domain, "domain"),
    (MetadataKind::CompositeType, "composite"),
    (MetadataKind::RangeType, "range"),
    (MetadataKind::Trigger, "trigger"),
    (MetadataKind::Constraint, "constraint"),
    (MetadataKind::Extension, "extension"),
    (MetadataKind::Role, "role"),
    (MetadataKind::User, "user"),
    (MetadataKind::Dictionary, "dictionary"),
];

pub fn kind_slug(kind: MetadataKind) -> Option<&'static str> {
    KIND_SLUGS.iter().find(|(k, _)| *k == kind).map(|(_, s)| *s)
}

pub fn kind_from_slug(raw: &str) -> Option<MetadataKind> {
    KIND_SLUGS.iter().find(|(_, s)| *s == raw).map(|(k, _)| *k)
}

impl ObjectIdentity {
    pub fn new(
        kind: MetadataKind,
        name: &str,
        signature: Option<String>,
        scope: &ObjectScope,
    ) -> Result<Self, String> {
        let identity = Self {
            kind,
            name: name.into(),
            signature,
        };
        identity.validate(scope)?;
        Ok(identity)
    }

    /// Check that this identity can live in `scope`. An oversized signature is
    /// refused here: truncating it would address a different overload.
    pub fn validate(&self, scope: &ObjectScope) -> Result<(), String> {
        let shape = scope.shape().ok_or_else(malformed)?;
        if !kind_shapes(self.kind).is_some_and(|shapes| shapes.contains(&shape)) {
            return Err(malformed());
        }
        identifier(&self.name)?;
        match &self.signature {
            Some(signature) => {
                if !is_routine(self.kind)
                    || signature.len() > MAX_SIGNATURE_BYTES
                    || signature.contains(SEPARATOR)
                    || signature.contains('\0')
                {
                    return Err(
                        "The routine signature is too long or unsupported for this object.".into(),
                    );
                }
            }
            None if is_routine(self.kind) && shape == ScopeShape::Schema => {
                return Err("A schema routine needs its argument signature.".into());
            }
            None => {}
        }
        Ok(())
    }

    pub(super) fn id_signature(&self) -> String {
        self.signature
            .as_ref()
            .map(|signature| format!("={signature}"))
            .unwrap_or_default()
    }

    pub(super) fn from_id_parts(
        scope: &ObjectScope,
        kind: &str,
        name: &str,
        signature: &str,
    ) -> Result<Self, String> {
        let kind = kind_from_slug(kind).ok_or_else(malformed)?;
        let signature = match signature {
            "" => None,
            marked => Some(marked.strip_prefix('=').ok_or_else(malformed)?.to_string()),
        };
        let identity = Self {
            kind,
            name: name.into(),
            signature,
        };
        identity.validate(scope).map_err(|_| malformed())?;
        Ok(identity)
    }
}

pub(super) fn within_id_budget(encoded: String) -> Result<String, String> {
    if encoded.len() > MAX_NODE_ID_BYTES {
        return Err("This object's identifier is too long to address safely.".into());
    }
    Ok(encoded)
}

/// What an object's menu may offer, decided by the backend that knows the
/// object's origin. Absent on nodes that predate objects.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObjectCapabilities {
    pub create_kinds: Vec<MetadataKind>,
    pub show_ddl: bool,
    pub edit_sql: bool,
    pub drop_sql: bool,
    /// Whether New/Modify Table may open this node in the table designer.
    #[serde(default)]
    pub design_table: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ObjectAction {
    Create,
    Edit,
    Drop,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObjectSql {
    pub sql: String,
    pub title: String,
    pub database: String,
}

/// Quote a name for the engine it will be sent to. PostgreSQL doubles an
/// embedded quote; ClickHouse backslash-escapes backticks and backslashes.
pub fn quote_identifier(engine: &Engine, name: &str) -> String {
    match engine {
        Engine::PostgreSql | Engine::Redshift => format!("\"{}\"", name.replace('"', "\"\"")),
        Engine::ClickHouse => format!("`{}`", name.replace('\\', "\\\\").replace('`', "\\`")),
    }
}

/// A PostgreSQL string literal for catalog text. A value with a backslash uses
/// an explicit escape string, so the result means the same under either
/// `standard_conforming_strings` setting.
pub fn quote_literal(value: &str) -> String {
    let escaped = value.replace('\'', "''");
    if value.contains('\\') {
        format!("E'{}'", escaped.replace('\\', "\\\\"))
    } else {
        format!("'{escaped}'")
    }
}

/// A ClickHouse string literal: it escapes the backslash and the quote.
pub fn quote_clickhouse_literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// The Create script for a container, built without touching the server: a
/// starter is text, so it needs no connection and no catalog read. Engine and
/// kind are checked here, before anything else happens.
pub fn create_sql(
    engine: &Engine,
    id: &super::model::NodeId,
    create_kind: Option<MetadataKind>,
    default_database: &str,
) -> Result<ObjectSql, String> {
    let (scope, kind, sql) = match engine {
        Engine::PostgreSql => {
            let (scope, kind) = postgres_actions::create_target(id, create_kind)?;
            let sql = postgres_actions::create(&scope, kind)?;
            (scope, kind, sql)
        }
        Engine::Redshift => return super::redshift::create(id, create_kind, default_database),
        Engine::ClickHouse => {
            let (scope, kind) = clickhouse::create_target(id, create_kind)?;
            let sql = clickhouse::create(&scope, kind)?;
            (scope, kind, sql)
        }
    };
    Ok(ObjectSql {
        sql,
        title: postgres_actions::title(ObjectAction::Create, kind, None),
        database: scope
            .database
            .clone()
            .unwrap_or_else(|| default_database.to_string()),
    })
}
