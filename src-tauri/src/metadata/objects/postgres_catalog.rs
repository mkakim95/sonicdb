//! Fixed PostgreSQL catalog statements that list and resolve database objects.
//! Every statement is constant text: schema, relation, name and signature are
//! bound, and a listing is capped one row past `MAX_CHILDREN` so truncation is
//! observed rather than inferred.

use super::{ObjectCapabilities, ObjectGroup, ObjectIdentity, ObjectScope, ScopeShape};
use crate::metadata::model::{
    identifier, Expansion, KeyGroup, MetadataKind, MetadataNode, NodeId, MAX_CHILDREN,
};
use crate::metadata::postgres::{catalog_error, QUERY_TIMEOUT};
use tokio_postgres::{types::ToSql, Client, Row};

const GONE: &str = "The object no longer exists or cannot be read.";

/// A routine's canonical input signature: its argument types, schema-qualified
/// and quoted, in call order. It is built from `proargtypes`, so it ignores
/// argument names, defaults and OUT arguments, and it never depends on the
/// metadata connection's search_path. One expression serves the listing and
/// the resolve, so whatever is listed can be found again.
macro_rules! signature {
    () => {
        "COALESCE((SELECT pg_catalog.string_agg(\
'\"' || pg_catalog.replace(tn.nspname, '\"', '\"\"') || '\".\"' || pg_catalog.replace(t.typname, '\"', '\"\"') || '\"', ', ' ORDER BY a.ord) \
FROM pg_catalog.unnest(p.proargtypes::pg_catalog.oid[]) WITH ORDINALITY AS a(oid, ord) \
JOIN pg_catalog.pg_type t ON t.oid = a.oid \
JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace), '')"
    };
}
#[cfg(test)]
const ROUTINE_SIGNATURE: &str = signature!();

macro_rules! trigger_detail {
    () => {
        "CASE WHEN g.tgtype & 64 <> 0 THEN 'INSTEAD OF' \
WHEN g.tgtype & 2 <> 0 THEN 'BEFORE' ELSE 'AFTER' END || ' ' || \
pg_catalog.array_to_string(ARRAY[\
CASE WHEN g.tgtype & 4 <> 0 THEN 'INSERT' END, \
CASE WHEN g.tgtype & 8 <> 0 THEN 'DELETE' END, \
CASE WHEN g.tgtype & 16 <> 0 THEN 'UPDATE' END, \
CASE WHEN g.tgtype & 32 <> 0 THEN 'TRUNCATE' END], ' OR ') \
|| CASE WHEN g.tgenabled = 'D' THEN ' (disabled)' ELSE '' END"
    };
}

pub const ROUTINES_SQL: &str = concat!(
    "SELECT p.proname::text, \
pg_catalog.pg_get_function_identity_arguments(p.oid), \
COALESCE(pg_catalog.pg_get_function_result(p.oid), ''), ",
    signature!(),
    " FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
WHERE n.nspname = $1 AND p.prokind::text = $2 \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_function_privilege(p.oid,'EXECUTE') \
AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'i') \
AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'i') \
ORDER BY p.proname, p.oid LIMIT $3"
);

pub const SEQUENCES_SQL: &str = "SELECT c.relname::text, pg_catalog.format_type(s.seqtypid, NULL), \
EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
AND d.objid = c.oid AND d.deptype = 'i') \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid \
WHERE n.nspname = $1 AND c.relkind = 'S' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege(c.oid,'USAGE,SELECT,UPDATE') ELSE false END \
ORDER BY c.relname LIMIT $2";

/// Enums, domains, composite and range types. Table row types, generated array
/// types and multirange types have other `typtype` values or no stand-alone
/// composite class, so they never appear.
pub const TYPES_SQL: &str = "SELECT t.typname::text, t.typtype::text, \
CASE t.typtype::text \
WHEN 'e' THEN (SELECT count(*) FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid)::text || ' labels' \
WHEN 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) \
WHEN 'r' THEN COALESCE((SELECT pg_catalog.format_type(r.rngsubtype, NULL) \
FROM pg_catalog.pg_range r WHERE r.rngtypid = t.oid), '') \
ELSE (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = t.typrelid \
AND a.attnum > 0 AND NOT a.attisdropped)::text || ' attributes' END \
FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
WHERE n.nspname = $1 AND t.typtype::text = ANY($2::text[]) \
AND (t.typtype::text <> 'c' OR EXISTS (SELECT 1 FROM pg_catalog.pg_class k \
WHERE k.oid = t.typrelid AND k.relkind = 'c')) \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_type_privilege(t.oid,'USAGE') \
ORDER BY t.typname, t.oid LIMIT $3";

pub const TRIGGERS_SQL: &str = concat!(
    "SELECT g.tgname::text, ",
    trigger_detail!(),
    " FROM pg_catalog.pg_trigger g \
JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND NOT g.tgisinternal \
AND c.relkind IN ('r','p','v','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
ORDER BY g.tgname LIMIT $3"
);

/// Check and exclusion constraints. Primary, unique and foreign keys keep their
/// own groups, so a table's checks are not mixed with them.
pub const CONSTRAINTS_SQL: &str = "SELECT k.conname::text, \
pg_catalog.left(pg_catalog.pg_get_constraintdef(k.oid, true), 120) \
FROM pg_catalog.pg_constraint k \
JOIN pg_catalog.pg_class c ON c.oid = k.conrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND k.contype IN ('c','x') \
AND c.relkind IN ('r','p','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
ORDER BY k.conname LIMIT $3";

pub const EXTENSIONS_SQL: &str = "SELECT e.extname::text, e.extversion \
FROM pg_catalog.pg_extension e ORDER BY e.extname LIMIT $1";

pub const ROLES_SQL: &str = "SELECT r.rolname::text, r.rolcanlogin, r.rolsuper \
FROM pg_catalog.pg_roles r ORDER BY r.rolname LIMIT $1";

pub const RESOLVE_ROUTINE_SQL: &str = concat!(
    "SELECT p.oid FROM pg_catalog.pg_proc p \
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind::text = $3 \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_function_privilege(p.oid,'EXECUTE') \
AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'i') \
AND ",
    signature!(),
    " = $4 LIMIT 2"
);

pub const RESOLVE_SEQUENCE_SQL: &str = "SELECT c.oid, \
EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass \
AND d.objid = c.oid AND d.deptype = 'i') \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid \
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'S' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege(c.oid,'USAGE,SELECT,UPDATE') ELSE false END LIMIT 2";

pub const RESOLVE_TYPE_SQL: &str = "SELECT t.oid FROM pg_catalog.pg_type t \
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
WHERE n.nspname = $1 AND t.typname = $2 AND t.typtype::text = $3 \
AND (t.typtype::text <> 'c' OR EXISTS (SELECT 1 FROM pg_catalog.pg_class k \
WHERE k.oid = t.typrelid AND k.relkind = 'c')) \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_type_privilege(t.oid,'USAGE') LIMIT 2";

pub const RESOLVE_TRIGGER_SQL: &str = "SELECT g.oid, c.oid FROM pg_catalog.pg_trigger g \
JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND g.tgname = $3 AND NOT g.tgisinternal \
AND c.relkind IN ('r','p','v','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 2";

pub const RESOLVE_CONSTRAINT_SQL: &str = "SELECT k.oid, c.oid FROM pg_catalog.pg_constraint k \
JOIN pg_catalog.pg_class c ON c.oid = k.conrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND k.conname = $3 AND k.contype IN ('c','x') \
AND c.relkind IN ('r','p','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 2";

/// Search statements, one per group so a group that cannot be read is reported
/// on its own and never hides the others. Each applies the visibility its
/// listing does; `$1` is a bound, escaped LIKE pattern and `$2` the limit.
pub const ROUTINE_SEARCH_SQL: &str = concat!(
    "SELECT n.nspname::text, p.proname::text, p.prokind::text, \
pg_catalog.pg_get_function_identity_arguments(p.oid), \
COALESCE(pg_catalog.pg_get_function_result(p.oid), ''), ",
    signature!(),
    " FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND p.prokind::text IN ('f','p') \
AND pg_catalog.has_function_privilege(p.oid,'EXECUTE') \
AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'i') \
AND p.proname ILIKE $1 ESCAPE '\\' ORDER BY n.nspname, p.proname, p.oid LIMIT $2"
);

pub const SEQUENCE_SEARCH_SQL: &str = "SELECT n.nspname::text, c.relname::text, \
pg_catalog.format_type(s.seqtypid, NULL) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') AND c.relkind = 'S' \
AND CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege(c.oid,'USAGE,SELECT,UPDATE') ELSE false END \
AND c.relname ILIKE $1 ESCAPE '\\' ORDER BY n.nspname, c.relname LIMIT $2";

pub const TYPE_SEARCH_SQL: &str = "SELECT n.nspname::text, t.typname::text, t.typtype::text \
FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND t.typtype::text IN ('e','d','c','r') \
AND (t.typtype::text <> 'c' OR EXISTS (SELECT 1 FROM pg_catalog.pg_class k \
WHERE k.oid = t.typrelid AND k.relkind = 'c')) \
AND pg_catalog.has_type_privilege(t.oid,'USAGE') \
AND t.typname ILIKE $1 ESCAPE '\\' ORDER BY n.nspname, t.typname, t.oid LIMIT $2";

pub const TRIGGER_SEARCH_SQL: &str = "SELECT n.nspname::text, c.relname::text, g.tgname::text \
FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' \
AND NOT g.tgisinternal AND c.relkind IN ('r','p','v','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND g.tgname ILIKE $1 ESCAPE '\\' ORDER BY n.nspname, c.relname, g.tgname LIMIT $2";

pub const CONSTRAINT_SEARCH_SQL: &str = "SELECT n.nspname::text, c.relname::text, k.conname::text \
FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' \
AND k.contype IN ('c','x') AND c.relkind IN ('r','p','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND k.conname ILIKE $1 ESCAPE '\\' ORDER BY n.nspname, c.relname, k.conname LIMIT $2";

pub const EXTENSION_SEARCH_SQL: &str =
    "SELECT e.extname::text, e.extversion FROM pg_catalog.pg_extension e \
WHERE e.extname ILIKE $1 ESCAPE '\\' ORDER BY e.extname LIMIT $2";

pub const ROLE_SEARCH_SQL: &str =
    "SELECT r.rolname::text, r.rolcanlogin FROM pg_catalog.pg_roles r \
WHERE r.rolname ILIKE $1 ESCAPE '\\' ORDER BY r.rolname LIMIT $2";

pub const VERSION_SQL: &str =
    "SELECT pg_catalog.current_setting('server_version_num')::pg_catalog.int4";

pub const RESOLVE_RELATION_SQL: &str = "SELECT c.oid, c.relkind::text FROM pg_catalog.pg_class c \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 2";

/// A primary, unique or foreign key of a table, by name.
pub const RESOLVE_KEY_SQL: &str = "SELECT k.oid, k.conname::text FROM pg_catalog.pg_constraint k \
JOIN pg_catalog.pg_class c ON c.oid = k.conrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND k.conname = $3 \
AND k.contype::text = ANY($4::text[]) \
AND c.relkind IN ('r','p','f') \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 2";

/// An index of a table, with the constraint that owns it when there is one.
pub const RESOLVE_INDEX_SQL: &str = "SELECT ic.oid, \
(SELECT k.conname::text FROM pg_catalog.pg_constraint k \
WHERE k.conindid = ic.oid AND k.conrelid = c.oid AND k.contype IN ('p','u','x') LIMIT 1) \
FROM pg_catalog.pg_index i \
JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid \
JOIN pg_catalog.pg_class c ON c.oid = i.indrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND ic.relname = $3 \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 2";

pub const RESOLVE_EXTENSION_SQL: &str =
    "SELECT e.oid FROM pg_catalog.pg_extension e WHERE e.extname = $1 LIMIT 2";

pub const RESOLVE_ROLE_SQL: &str =
    "SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $1 LIMIT 2";

/// What an action needs to know about a freshly read object. Native OIDs stay
/// in Rust and are never sent to the frontend; the identity is the one the
/// server just confirmed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PgObject {
    Routine(PgBase),
    Sequence {
        base: PgBase,
        /// An identity column owns this sequence, so it has no lifecycle of
        /// its own.
        identity_owned: bool,
    },
    Type(PgBase),
    Trigger {
        base: PgBase,
        relation_oid: u32,
    },
    Constraint {
        base: PgBase,
        relation_oid: u32,
    },
    Extension(PgBase),
    Role(PgBase),
    /// A table, view, materialized view or foreign table. Its id keeps the
    /// relation encoding, so the identity's scope is its schema.
    Relation {
        base: PgBase,
        relkind: String,
    },
    /// A key, foreign key or index below a table. The identity's scope is the
    /// owning relation.
    Entry {
        base: PgBase,
        group: KeyGroup,
        /// The constraint that owns this index, or the constraint itself.
        constraint: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PgBase {
    pub scope: ObjectScope,
    pub identity: ObjectIdentity,
    pub oid: u32,
    /// `server_version_num` of the server that confirmed the object, which
    /// decides which syntax a generated script may use.
    pub version: u32,
}

impl PgObject {
    pub fn base(&self) -> &PgBase {
        match self {
            Self::Routine(base)
            | Self::Type(base)
            | Self::Extension(base)
            | Self::Role(base)
            | Self::Sequence { base, .. }
            | Self::Trigger { base, .. }
            | Self::Constraint { base, .. }
            | Self::Relation { base, .. }
            | Self::Entry { base, .. } => base,
        }
    }
    pub fn oid(&self) -> u32 {
        self.base().oid
    }
    pub fn identity(&self) -> &ObjectIdentity {
        &self.base().identity
    }
}

fn group_node(scope: &ObjectScope, group: ObjectGroup) -> MetadataNode {
    MetadataNode {
        id: NodeId::ObjectGroup {
            scope: scope.clone(),
            group,
        }
        .encode(),
        kind: MetadataKind::Group,
        name: group.label().into(),
        detail: String::new(),
        expandable: true,
        primary_key: false,
        capabilities: Some(ObjectCapabilities {
            create_kinds: group.kinds().to_vec(),
            show_ddl: false,
            edit_sql: false,
            drop_sql: false,
            design_table: false,
        }),
    }
}

/// The fixed, lazy group rows that hang off a listing. They name no catalog
/// rows and run no query: a group loads only when it is expanded.
pub fn groups(expansion: &Expansion) -> Vec<MetadataNode> {
    match expansion {
        Expansion::Databases => vec![group_node(&ObjectScope::server(), ObjectGroup::Roles)],
        Expansion::Namespaces { database } => vec![group_node(
            &ObjectScope::database(database),
            ObjectGroup::Extensions,
        )],
        Expansion::Relations {
            database: Some(database),
            namespace,
        } => [
            ObjectGroup::Functions,
            ObjectGroup::Procedures,
            ObjectGroup::Sequences,
            ObjectGroup::Enums,
            ObjectGroup::Domains,
            ObjectGroup::Types,
        ]
        .into_iter()
        .map(|group| group_node(&ObjectScope::schema(database, namespace), group))
        .collect(),
        _ => Vec::new(),
    }
}

/// A group below a table, shown only when it has members, like the key groups.
pub fn relation_group(
    database: &str,
    namespace: &str,
    relation: &str,
    group: ObjectGroup,
    count: i64,
) -> MetadataNode {
    let mut node = group_node(&ObjectScope::relation(database, namespace, relation), group);
    node.detail = count.to_string();
    node
}

async fn run(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, String> {
    tokio::time::timeout(QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
        .map_err(catalog_error)
}

fn leaf(
    scope: &ObjectScope,
    kind: MetadataKind,
    name: String,
    signature: Option<String>,
    detail: String,
    edit_sql: bool,
    drop_sql: bool,
) -> Result<MetadataNode, String> {
    let identity = ObjectIdentity::new(kind, &name, signature, scope)?;
    let id = NodeId::Object {
        scope: scope.clone(),
        identity,
    }
    .try_encode()?;
    Ok(MetadataNode {
        id,
        kind,
        name,
        detail,
        expandable: false,
        primary_key: false,
        capabilities: Some(ObjectCapabilities {
            create_kinds: Vec::new(),
            show_ddl: true,
            edit_sql,
            drop_sql,
            design_table: false,
        }),
    })
}

/// One group's members, in server order, capped one row past `MAX_CHILDREN`.
pub async fn children(
    client: &Client,
    scope: &ObjectScope,
    group: ObjectGroup,
) -> Result<(Vec<MetadataNode>, bool), String> {
    group.validate(scope)?;
    let limit = MAX_CHILDREN as i64 + 1;
    let (schema, relation) = (
        scope.namespace.clone().unwrap_or_default(),
        scope.relation.clone().unwrap_or_default(),
    );
    let mut nodes = Vec::new();
    let rows = match group {
        ObjectGroup::Functions | ObjectGroup::Procedures => {
            if scope.shape() != Some(ScopeShape::Schema) {
                return Err("PostgreSQL routines belong to a schema.".into());
            }
            let kind = if group == ObjectGroup::Functions {
                "f"
            } else {
                "p"
            };
            run(client, ROUTINES_SQL, &[&schema, &kind, &limit]).await?
        }
        ObjectGroup::Sequences => run(client, SEQUENCES_SQL, &[&schema, &limit]).await?,
        ObjectGroup::Enums => {
            run(
                client,
                TYPES_SQL,
                &[&schema, &vec!["e".to_string()], &limit],
            )
            .await?
        }
        ObjectGroup::Domains => {
            run(
                client,
                TYPES_SQL,
                &[&schema, &vec!["d".to_string()], &limit],
            )
            .await?
        }
        ObjectGroup::Types => {
            run(
                client,
                TYPES_SQL,
                &[&schema, &vec!["c".to_string(), "r".to_string()], &limit],
            )
            .await?
        }
        ObjectGroup::Triggers => run(client, TRIGGERS_SQL, &[&schema, &relation, &limit]).await?,
        ObjectGroup::Constraints => {
            run(client, CONSTRAINTS_SQL, &[&schema, &relation, &limit]).await?
        }
        ObjectGroup::Extensions => run(client, EXTENSIONS_SQL, &[&limit]).await?,
        ObjectGroup::Roles => run(client, ROLES_SQL, &[&limit]).await?,
        ObjectGroup::Users | ObjectGroup::Dictionaries => {
            return Err("PostgreSQL has no such object group.".into())
        }
    };
    let truncated = rows.len() > MAX_CHILDREN;
    for row in rows.iter().take(MAX_CHILDREN) {
        let name: String = row.try_get(0).map_err(catalog_error)?;
        identifier(&name)?;
        nodes.push(match group {
            ObjectGroup::Functions | ObjectGroup::Procedures => {
                let arguments: String = row.try_get(1).map_err(catalog_error)?;
                let result: String = row.try_get(2).map_err(catalog_error)?;
                let signature: String = row.try_get(3).map_err(catalog_error)?;
                let (kind, detail) = if group == ObjectGroup::Functions {
                    (MetadataKind::Function, format!("({arguments}) → {result}"))
                } else {
                    (MetadataKind::Procedure, format!("({arguments})"))
                };
                leaf(scope, kind, name, Some(signature), detail, true, true)?
            }
            ObjectGroup::Sequences => {
                let data_type: String = row.try_get(1).map_err(catalog_error)?;
                let identity_owned: bool = row.try_get(2).map_err(catalog_error)?;
                leaf(
                    scope,
                    MetadataKind::Sequence,
                    name,
                    None,
                    data_type,
                    !identity_owned,
                    !identity_owned,
                )?
            }
            ObjectGroup::Enums | ObjectGroup::Domains | ObjectGroup::Types => {
                let typtype: String = row.try_get(1).map_err(catalog_error)?;
                let detail: String = row.try_get(2).map_err(catalog_error)?;
                let kind = match typtype.as_str() {
                    "e" => MetadataKind::Enum,
                    "d" => MetadataKind::Domain,
                    "r" => MetadataKind::RangeType,
                    _ => MetadataKind::CompositeType,
                };
                leaf(scope, kind, name, None, detail, true, true)?
            }
            ObjectGroup::Triggers => {
                let detail: String = row.try_get(1).map_err(catalog_error)?;
                leaf(scope, MetadataKind::Trigger, name, None, detail, true, true)?
            }
            ObjectGroup::Constraints => {
                let detail: String = row.try_get(1).map_err(catalog_error)?;
                leaf(
                    scope,
                    MetadataKind::Constraint,
                    name,
                    None,
                    detail,
                    true,
                    true,
                )?
            }
            ObjectGroup::Extensions => {
                let version: String = row.try_get(1).map_err(catalog_error)?;
                leaf(
                    scope,
                    MetadataKind::Extension,
                    name,
                    None,
                    version,
                    true,
                    true,
                )?
            }
            ObjectGroup::Roles => {
                let login: bool = row.try_get(1).map_err(catalog_error)?;
                let superuser: bool = row.try_get(2).map_err(catalog_error)?;
                let detail = match (login, superuser) {
                    (true, true) => "can log in, superuser",
                    (true, false) => "can log in",
                    (false, true) => "superuser",
                    (false, false) => "",
                };
                // Predefined roles belong to the server and cannot be changed.
                let editable = !name.starts_with("pg_");
                leaf(
                    scope,
                    MetadataKind::Role,
                    name,
                    None,
                    detail.into(),
                    editable,
                    editable,
                )?
            }
            ObjectGroup::Users | ObjectGroup::Dictionaries => unreachable!("refused above"),
        });
    }
    Ok((nodes, truncated))
}

pub(in crate::metadata) async fn server_version(client: &Client) -> Result<u32, String> {
    let rows = run(client, VERSION_SQL, &[]).await?;
    let version: i32 = rows
        .first()
        .ok_or(GONE)?
        .try_get(0)
        .map_err(catalog_error)?;
    Ok(version.max(0) as u32)
}

/// Resolve any node an action may address: an object, a relation, or a key or
/// index below one. Containers and columns have no definition.
pub async fn resolve_node(client: &Client, id: &NodeId) -> Result<PgObject, String> {
    match id {
        NodeId::Object { scope, identity } => resolve(client, scope, identity).await,
        NodeId::Relation {
            database: Some(database),
            namespace,
            relation,
        } => {
            let rows = run(client, RESOLVE_RELATION_SQL, &[namespace, relation]).await?;
            if rows.len() != 1 {
                return Err(GONE.into());
            }
            let relkind: String = rows[0].try_get(1).map_err(catalog_error)?;
            let kind = match relkind.as_str() {
                "v" => MetadataKind::View,
                "m" => MetadataKind::MaterializedView,
                "f" => MetadataKind::ForeignTable,
                _ => MetadataKind::Table,
            };
            Ok(PgObject::Relation {
                base: PgBase {
                    scope: ObjectScope::schema(database, namespace),
                    identity: ObjectIdentity {
                        kind,
                        name: relation.clone(),
                        signature: None,
                    },
                    oid: rows[0].try_get(0).map_err(catalog_error)?,
                    version: server_version(client).await?,
                },
                relkind,
            })
        }
        NodeId::Entry {
            database: Some(database),
            namespace,
            relation,
            group,
            name,
        } => {
            let (oid, constraint): (u32, Option<String>) = match group {
                KeyGroup::Indexes => {
                    let rows = run(client, RESOLVE_INDEX_SQL, &[namespace, relation, name]).await?;
                    if rows.len() != 1 {
                        return Err(GONE.into());
                    }
                    (
                        rows[0].try_get(0).map_err(catalog_error)?,
                        rows[0].try_get(1).map_err(catalog_error)?,
                    )
                }
                KeyGroup::Keys | KeyGroup::ForeignKeys => {
                    let types: Vec<String> = if *group == KeyGroup::Keys {
                        vec!["p".into(), "u".into()]
                    } else {
                        vec!["f".into()]
                    };
                    let rows = run(
                        client,
                        RESOLVE_KEY_SQL,
                        &[namespace, relation, name, &types],
                    )
                    .await?;
                    if rows.len() != 1 {
                        return Err(GONE.into());
                    }
                    (
                        rows[0].try_get(0).map_err(catalog_error)?,
                        Some(rows[0].try_get(1).map_err(catalog_error)?),
                    )
                }
            };
            Ok(PgObject::Entry {
                base: PgBase {
                    scope: ObjectScope::relation(database, namespace, relation),
                    identity: ObjectIdentity {
                        kind: group.entry_kind(),
                        name: name.clone(),
                        signature: None,
                    },
                    oid,
                    version: server_version(client).await?,
                },
                group: *group,
                constraint,
            })
        }
        _ => Err("This node has no definition to show.".into()),
    }
}

/// Read one object again and return what the server confirms. A renamed,
/// dropped or no-longer-visible object is an error: an action never falls
/// back to a similarly named object.
pub async fn resolve(
    client: &Client,
    scope: &ObjectScope,
    identity: &ObjectIdentity,
) -> Result<PgObject, String> {
    identity.validate(scope)?;
    let schema = scope.namespace.clone().unwrap_or_default();
    let relation = scope.relation.clone().unwrap_or_default();
    let name = identity.name.clone();
    let version = server_version(client).await?;
    let base = |oid: u32| PgBase {
        scope: scope.clone(),
        identity: identity.clone(),
        oid,
        version,
    };
    // A statement that matches more than one row would address an ambiguous
    // object, which no identity may do.
    let one = |rows: &[Row]| -> Result<(), String> {
        if rows.len() == 1 {
            Ok(())
        } else {
            Err(GONE.into())
        }
    };
    Ok(match identity.kind {
        MetadataKind::Function | MetadataKind::Procedure => {
            if scope.shape() != Some(ScopeShape::Schema) {
                return Err(GONE.into());
            }
            let prokind = if identity.kind == MetadataKind::Function {
                "f"
            } else {
                "p"
            };
            let signature = identity.signature.clone().unwrap_or_default();
            let rows = run(
                client,
                RESOLVE_ROUTINE_SQL,
                &[&schema, &name, &prokind, &signature],
            )
            .await?;
            one(&rows)?;
            PgObject::Routine(base(rows[0].try_get(0).map_err(catalog_error)?))
        }
        MetadataKind::Sequence => {
            let rows = run(client, RESOLVE_SEQUENCE_SQL, &[&schema, &name]).await?;
            one(&rows)?;
            PgObject::Sequence {
                base: base(rows[0].try_get(0).map_err(catalog_error)?),
                identity_owned: rows[0].try_get(1).map_err(catalog_error)?,
            }
        }
        MetadataKind::Enum
        | MetadataKind::Domain
        | MetadataKind::CompositeType
        | MetadataKind::RangeType => {
            let typtype = match identity.kind {
                MetadataKind::Enum => "e",
                MetadataKind::Domain => "d",
                MetadataKind::CompositeType => "c",
                _ => "r",
            };
            let rows = run(client, RESOLVE_TYPE_SQL, &[&schema, &name, &typtype]).await?;
            one(&rows)?;
            PgObject::Type(base(rows[0].try_get(0).map_err(catalog_error)?))
        }
        MetadataKind::Trigger => {
            let rows = run(client, RESOLVE_TRIGGER_SQL, &[&schema, &relation, &name]).await?;
            one(&rows)?;
            PgObject::Trigger {
                base: base(rows[0].try_get(0).map_err(catalog_error)?),
                relation_oid: rows[0].try_get(1).map_err(catalog_error)?,
            }
        }
        MetadataKind::Constraint => {
            let rows = run(client, RESOLVE_CONSTRAINT_SQL, &[&schema, &relation, &name]).await?;
            one(&rows)?;
            PgObject::Constraint {
                base: base(rows[0].try_get(0).map_err(catalog_error)?),
                relation_oid: rows[0].try_get(1).map_err(catalog_error)?,
            }
        }
        MetadataKind::Extension => {
            let rows = run(client, RESOLVE_EXTENSION_SQL, &[&name]).await?;
            one(&rows)?;
            PgObject::Extension(base(rows[0].try_get(0).map_err(catalog_error)?))
        }
        MetadataKind::Role => {
            let rows = run(client, RESOLVE_ROLE_SQL, &[&name]).await?;
            one(&rows)?;
            PgObject::Role(base(rows[0].try_get(0).map_err(catalog_error)?))
        }
        _ => return Err("PostgreSQL has no such object kind.".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LISTINGS: [&str; 7] = [
        ROUTINES_SQL,
        SEQUENCES_SQL,
        TYPES_SQL,
        TRIGGERS_SQL,
        CONSTRAINTS_SQL,
        EXTENSIONS_SQL,
        ROLES_SQL,
    ];
    const RESOLVERS: [&str; 7] = [
        RESOLVE_ROUTINE_SQL,
        RESOLVE_SEQUENCE_SQL,
        RESOLVE_TYPE_SQL,
        RESOLVE_TRIGGER_SQL,
        RESOLVE_CONSTRAINT_SQL,
        RESOLVE_EXTENSION_SQL,
        RESOLVE_ROLE_SQL,
    ];

    #[test]
    fn statements_are_fixed_text_that_binds_every_variable_part() {
        for sql in LISTINGS.into_iter().chain(RESOLVERS) {
            assert!(!sql.contains('{') && !sql.contains('}'), "{sql}");
            assert!(sql.contains("pg_catalog."), "{sql}");
            assert!(sql.contains('$'), "{sql}");
            // A table-wide test hides a table granted by column.
            assert!(!sql.contains("has_table_privilege"), "{sql}");
        }
        for sql in LISTINGS {
            assert!(sql.contains("LIMIT $"), "{sql}");
        }
        for sql in RESOLVERS {
            assert!(sql.ends_with("LIMIT 2"), "{sql}");
        }
    }

    #[test]
    fn privileges_follow_the_kind_of_object() {
        assert!(ROUTINES_SQL.contains("has_function_privilege(p.oid,'EXECUTE')"));
        assert!(ROUTINES_SQL.contains("has_schema_privilege(n.oid,'USAGE')"));
        // The privilege test errors on a relation that is not a sequence, and
        // the planner may run it before the relkind filter, so it is guarded.
        assert!(SEQUENCES_SQL
            .contains("CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege"));
        assert!(RESOLVE_SEQUENCE_SQL
            .contains("CASE WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege"));
        // Generated range constructors are part of their type, not functions.
        assert!(ROUTINES_SQL.contains("d.deptype = 'i'"));
        assert!(RESOLVE_ROUTINE_SQL.contains("d.deptype = 'i'"));
        assert!(TYPES_SQL.contains("has_type_privilege(t.oid,'USAGE')"));
        for sql in [TRIGGERS_SQL, CONSTRAINTS_SQL] {
            assert!(sql.contains("has_any_column_privilege(c.oid,'SELECT')"));
        }
        // What a listing exposes, a resolve may read, and nothing more.
        assert!(RESOLVE_ROUTINE_SQL.contains("has_function_privilege(p.oid,'EXECUTE')"));
        assert!(RESOLVE_SEQUENCE_SQL.contains("has_sequence_privilege"));
        assert!(RESOLVE_TYPE_SQL.contains("has_type_privilege(t.oid,'USAGE')"));
    }

    #[test]
    fn the_listed_and_resolved_signature_expressions_are_identical() {
        // One expression builds the identity, so what is listed can be found.
        assert!(ROUTINES_SQL.contains(ROUTINE_SIGNATURE));
        assert!(RESOLVE_ROUTINE_SQL.contains(ROUTINE_SIGNATURE));
        assert!(RESOLVE_ROUTINE_SQL.contains(&format!("{ROUTINE_SIGNATURE} = $4")));
        // Argument names play no part: the identity reads only proargtypes.
        assert!(!ROUTINE_SIGNATURE.contains("proargnames"));
        assert!(!ROUTINE_SIGNATURE.contains("search_path"));
    }

    #[test]
    fn groups_are_fixed_rows_named_by_level() {
        let schema = groups(&Expansion::Relations {
            database: Some("shop".into()),
            namespace: "public".into(),
        });
        assert_eq!(
            schema.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            [
                "functions",
                "procedures",
                "sequences",
                "enums",
                "domains",
                "types"
            ]
        );
        for node in &schema {
            assert!(node.expandable && node.detail.is_empty());
            assert_eq!(node.kind, MetadataKind::Group);
            let NodeId::ObjectGroup { scope, group } = NodeId::parse(&node.id).unwrap() else {
                panic!("not an object group");
            };
            assert_eq!(scope, ObjectScope::schema("shop", "public"));
            assert_eq!(
                node.capabilities.as_ref().unwrap().create_kinds,
                group.kinds()
            );
        }
        // The types group offers both kinds it holds.
        assert_eq!(
            schema[5].capabilities.as_ref().unwrap().create_kinds,
            [MetadataKind::CompositeType, MetadataKind::RangeType]
        );
        assert_eq!(
            groups(&Expansion::Namespaces {
                database: "shop".into()
            })[0]
                .name,
            "extensions"
        );
        assert_eq!(groups(&Expansion::Databases)[0].name, "roles");
        assert!(groups(&Expansion::Columns {
            database: Some("shop".into()),
            namespace: "public".into(),
            relation: "orders".into()
        })
        .is_empty());
    }
}
