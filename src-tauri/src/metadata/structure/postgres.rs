//! One PostgreSQL table as the designer edits it. Every variable part is a
//! bound parameter; every expression comes from PostgreSQL's own deparsers.
//! Catalog columns that PostgreSQL 15 added are read only from 15 on.

use super::{
    ColumnDependency, ForeignKeyAction, IdentityKind, IndexKeyOptions, IndexPart, StructureCheck,
    StructureColumn, StructureConstraint, StructureForeignKey, StructureIndex, StructureKey,
    TableStructure,
};
use crate::connections::model::Engine;
use crate::metadata::model::MAX_CHILDREN;
use crate::metadata::objects::postgres_catalog::server_version;
use crate::metadata::postgres::{
    catalog_error, pipeline, query, query_for_pipeline, QUERY_TIMEOUT,
};
use tokio_postgres::Client;

/// The relation is found with the tree's visibility rule; the caller decides
/// whether its kind can be designed.
pub const TABLE_SQL: &str = "SELECT c.oid, c.relkind::text, c.relispartition, \
pg_catalog.obj_description(c.oid, 'pg_class'), pg_catalog.pg_has_role(c.relowner, 'USAGE'), \
CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) END \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')";

/// Every live column, as Show DDL lists them: ALTER needs ownership, not SELECT.
pub const COLUMNS_SQL: &str = "SELECT a.attname::text, \
pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
CASE WHEN a.attgenerated = '' THEN pg_catalog.pg_get_expr(d.adbin, d.adrelid, true) END, \
a.attidentity::text, \
CASE WHEN a.attgenerated <> '' THEN pg_catalog.pg_get_expr(d.adbin, d.adrelid, true) END, \
CASE WHEN a.attcollation <> t.typcollation \
THEN pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname) END, \
pg_catalog.col_description(a.attrelid, a.attnum), a.attinhcount > 0 \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid \
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation \
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace \
WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped \
ORDER BY a.attnum";

macro_rules! keys_sql {
    ($nulls:literal) => {
        concat!(
            "SELECT k.conname::text, k.contype = 'p', ",
            "ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.conkey) WITH ORDINALITY u(attnum, ord) ",
            "JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord), ",
            "pg_catalog.pg_get_constraintdef(k.oid, true), ",
            "(NOT k.condeferrable AND i.indnatts = i.indnkeyatts AND ic.reloptions IS NULL",
            $nulls,
            "), ",
            "EXISTS (SELECT 1 FROM pg_catalog.pg_constraint f WHERE f.contype = 'f' AND f.conindid = k.conindid) ",
            "FROM pg_catalog.pg_constraint k ",
            "JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid ",
            "JOIN pg_catalog.pg_class ic ON ic.oid = k.conindid ",
            "WHERE k.conrelid = $1 AND k.contype IN ('p','u') AND k.conparentid = 0 ",
            "ORDER BY k.contype, k.conname"
        )
    };
}
pub const KEYS_SQL: &str = keys_sql!(" AND NOT i.indnullsnotdistinct");
pub const KEYS_SQL_BEFORE_15: &str = keys_sql!("");

macro_rules! foreign_keys_sql {
    ($set_columns:literal) => {
        concat!(
            "SELECT k.conname::text, ",
            "ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.conkey) WITH ORDINALITY u(attnum, ord) ",
            "JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord), ",
            "fn.nspname::text, fc.relname::text, ",
            "ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.confkey) WITH ORDINALITY u(attnum, ord) ",
            "JOIN pg_catalog.pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum ORDER BY u.ord), ",
            "k.confupdtype::text, k.confdeltype::text, k.condeferrable, k.condeferred, ",
            "pg_catalog.pg_get_constraintdef(k.oid, true), ",
            "(k.convalidated AND k.confmatchtype = 's'",
            $set_columns,
            ") ",
            "FROM pg_catalog.pg_constraint k ",
            "JOIN pg_catalog.pg_class fc ON fc.oid = k.confrelid ",
            "JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace ",
            "WHERE k.conrelid = $1 AND k.contype = 'f' AND k.conparentid = 0 ",
            "ORDER BY k.conname"
        )
    };
}
pub const FOREIGN_KEYS_SQL: &str = foreign_keys_sql!(" AND k.confdelsetcols IS NULL");
pub const FOREIGN_KEYS_SQL_BEFORE_15: &str = foreign_keys_sql!("");

/// A check the table owns. An inherited, NOT VALID or NO INHERIT check is
/// shown but not edited.
pub const CHECKS_SQL: &str = "SELECT k.conname::text, \
pg_catalog.pg_get_expr(k.conbin, k.conrelid, true), pg_catalog.pg_get_constraintdef(k.oid, true), \
(k.convalidated AND NOT k.connoinherit AND k.coninhcount = 0) \
FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = $1 AND k.contype = 'c' AND k.conparentid = 0 ORDER BY k.conname";

/// Exclusion constraints and constraint triggers: definition only.
pub const CONSTRAINTS_SQL: &str =
    "SELECT k.conname::text, pg_catalog.pg_get_constraintdef(k.oid, true) \
FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = $1 AND k.contype IN ('x','t') AND k.conparentid = 0 ORDER BY k.conname";

/// Indexes no constraint owns. An index is editable only when the form can
/// express all of it: no storage options, operator class parameters,
/// or collation beyond the key's
/// own (the database default, 100, for an expression).
macro_rules! indexes_sql {
    ($nulls:literal) => {
        concat!(
            "SELECT ic.relname::text, i.indisunique, am.amname::text, ",
            "ARRAY(SELECT COALESCE(a.attname::text, '') FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) ",
            "LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum AND u.attnum > 0 ",
            "WHERE u.ord <= i.indnkeyatts ORDER BY u.ord), ",
            "ARRAY(SELECT CASE WHEN u.attnum = 0 THEN pg_catalog.pg_get_indexdef(i.indexrelid, u.ord::int, true) ELSE '' END ",
            "FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) WHERE u.ord <= i.indnkeyatts ORDER BY u.ord), ",
            "pg_catalog.pg_get_expr(i.indpred, i.indrelid, true), ",
            "pg_catalog.pg_get_indexdef(i.indexrelid), ",
            "(ic.reloptions IS NULL",
            $nulls,
            " AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute ia WHERE ia.attrelid = i.indexrelid AND ia.attoptions IS NOT NULL)",
            " AND NOT EXISTS (SELECT 1 FROM ROWS FROM (pg_catalog.unnest(i.indcollation::oid[]), pg_catalog.unnest(i.indkey::int2[])) WITH ORDINALITY x(coll, attnum, ord) ",
            "LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.attnum AND x.attnum > 0 ",
            "WHERE x.ord <= i.indnkeyatts AND x.coll <> 0 ",
            "AND x.coll <> CASE WHEN x.attnum = 0 THEN 100 ELSE a.attcollation END)), ",
            "i.indoption::int2[], ",
            "ARRAY(SELECT CASE WHEN op.opcdefault THEN '' ELSE CASE WHEN ns.nspname = 'pg_catalog' THEN pg_catalog.quote_ident(op.opcname) ELSE pg_catalog.quote_ident(ns.nspname) || '.' || pg_catalog.quote_ident(op.opcname) END END FROM pg_catalog.unnest(i.indclass::oid[]) WITH ORDINALITY oc(oid, ord) JOIN pg_catalog.pg_opclass op ON op.oid = oc.oid JOIN pg_catalog.pg_namespace ns ON ns.oid = op.opcnamespace ORDER BY oc.ord), ",
            "ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum WHERE u.ord > i.indnkeyatts ORDER BY u.ord), i.indisvalid ",
            "FROM pg_catalog.pg_index i ",
            "JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid ",
            "JOIN pg_catalog.pg_am am ON am.oid = ic.relam ",
            "WHERE i.indrelid = $1 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k ",
            "WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p','u','x')) ",
            "ORDER BY ic.relname"
        )
    };
}
pub const INDEXES_SQL: &str = indexes_sql!(" AND NOT i.indnullsnotdistinct");
pub const INDEXES_SQL_BEFORE_15: &str = indexes_sql!("");

const PG15: u32 = 150000;
pub fn keys_sql(version: u32) -> &'static str {
    if version >= PG15 {
        KEYS_SQL
    } else {
        KEYS_SQL_BEFORE_15
    }
}
pub fn foreign_keys_sql(version: u32) -> &'static str {
    if version >= PG15 {
        FOREIGN_KEYS_SQL
    } else {
        FOREIGN_KEYS_SQL_BEFORE_15
    }
}
pub fn indexes_sql(version: u32) -> &'static str {
    if version >= PG15 {
        INDEXES_SQL
    } else {
        INDEXES_SQL_BEFORE_15
    }
}

// These names are used for index collision checks. An index shares its
// schema namespace with tables, views, sequences and other relations.
const RELATION_NAMES_SQL: &str = "SELECT relname::text FROM ( \
SELECT c.relname FROM pg_catalog.pg_class c \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relkind IN ('r','p','f','v','m','i','I','S','c') \
ORDER BY (c.oid = $2) DESC, (c.oid IN ( \
    SELECT k.confrelid FROM pg_catalog.pg_constraint k WHERE k.conrelid = $2 AND k.contype = 'f' \
)) DESC, c.relname LIMIT $3 \
) names ORDER BY relname";

const NOT_DESIGNABLE: &str =
    "Only ordinary and partitioned tables can be opened in the table designer.";

pub async fn read(
    client: &Client,
    database: &str,
    namespace: &str,
    relation: &str,
) -> Result<TableStructure, String> {
    tokio::time::timeout(
        QUERY_TIMEOUT,
        client.batch_execute(
            "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ; SET LOCAL search_path = pg_catalog",
        ),
    )
    .await
    .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
    .map_err(catalog_error)?;
    let result = read_in_snapshot(client, database, namespace, relation).await;
    let _ = client.batch_execute("ROLLBACK").await;
    result
}

async fn read_in_snapshot(
    client: &Client,
    database: &str,
    namespace: &str,
    relation: &str,
) -> Result<TableStructure, String> {
    let version = server_version(client).await?;
    let table = query(client, TABLE_SQL, &[&namespace, &relation])
        .await?
        .into_iter()
        .next()
        .ok_or("The table no longer exists, or this account cannot read it.")?;
    let oid: u32 = table.try_get(0).map_err(catalog_error)?;
    let relkind: String = table.try_get(1).map_err(catalog_error)?;
    if relkind != "r" && relkind != "p" {
        return Err(NOT_DESIGNABLE.into());
    }
    if table.try_get::<_, bool>(2).map_err(catalog_error)? {
        return Err("This table is a partition. Modify its partitioned parent instead.".into());
    }
    let relation_name_limit = MAX_CHILDREN as i64;
    let [columns, keys, foreign_key_rows, checks, constraints, indexes, dependencies, relation_names] =
        pipeline(
            [
                query_for_pipeline(client, COLUMNS_SQL, &[&oid]),
                query_for_pipeline(client, keys_sql(version), &[&oid]),
                query_for_pipeline(client, foreign_keys_sql(version), &[&oid]),
                query_for_pipeline(client, CHECKS_SQL, &[&oid]),
                query_for_pipeline(client, CONSTRAINTS_SQL, &[&oid]),
                query_for_pipeline(client, indexes_sql(version), &[&oid]),
                query_for_pipeline(client, include_str!("column_dependencies.sql"), &[&oid]),
                query_for_pipeline(
                    client,
                    RELATION_NAMES_SQL,
                    &[&namespace, &oid, &relation_name_limit],
                ),
            ],
            "Reading object metadata from PostgreSQL timed out.",
        )
        .await;
    let columns = columns?
        .into_iter()
        .map(|row| -> Result<StructureColumn, String> {
            let identity_code: String = row.try_get(4).map_err(catalog_error)?;
            let inherited: bool = row.try_get(8).map_err(catalog_error)?;
            Ok(StructureColumn {
                name: row.try_get(0).map_err(catalog_error)?,
                data_type: row.try_get(1).map_err(catalog_error)?,
                not_null: row.try_get(2).map_err(catalog_error)?,
                default_kind: None,
                default_expression: row.try_get(3).map_err(catalog_error)?,
                identity: match identity_code.as_str() {
                    "a" => Some(IdentityKind::Always),
                    "d" => Some(IdentityKind::ByDefault),
                    _ => None,
                },
                generated: row.try_get(5).map_err(catalog_error)?,
                collation: row.try_get(6).map_err(catalog_error)?,
                comment: row.try_get(7).map_err(catalog_error)?,
                codec: None,
                locked: inherited
                    .then(|| "This column is inherited from a parent table.".to_string()),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let keys = keys?
        .into_iter()
        .map(|row| -> Result<StructureKey, String> {
            Ok(StructureKey {
                name: row.try_get(0).map_err(catalog_error)?,
                primary: row.try_get(1).map_err(catalog_error)?,
                columns: row.try_get(2).map_err(catalog_error)?,
                definition: row.try_get(3).map_err(catalog_error)?,
                editable: row.try_get(4).map_err(catalog_error)?,
                referenced: row.try_get(5).map_err(catalog_error)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut foreign_keys = Vec::new();
    for row in foreign_key_rows? {
        let on_update: String = row.try_get(5).map_err(catalog_error)?;
        let on_delete: String = row.try_get(6).map_err(catalog_error)?;
        foreign_keys.push(StructureForeignKey {
            name: row.try_get(0).map_err(catalog_error)?,
            columns: row.try_get(1).map_err(catalog_error)?,
            target_namespace: row.try_get(2).map_err(catalog_error)?,
            target_table: row.try_get(3).map_err(catalog_error)?,
            target_columns: row.try_get(4).map_err(catalog_error)?,
            on_update: ForeignKeyAction::from_postgres(&on_update)?,
            on_delete: ForeignKeyAction::from_postgres(&on_delete)?,
            deferrable: row.try_get(7).map_err(catalog_error)?,
            initially_deferred: row.try_get(8).map_err(catalog_error)?,
            definition: row.try_get(9).map_err(catalog_error)?,
            editable: row.try_get(10).map_err(catalog_error)?,
        });
    }
    let checks = checks?
        .into_iter()
        .map(|row| -> Result<StructureCheck, String> {
            Ok(StructureCheck {
                name: row.try_get(0).map_err(catalog_error)?,
                expression: row.try_get(1).map_err(catalog_error)?,
                definition: row.try_get(2).map_err(catalog_error)?,
                editable: row.try_get(3).map_err(catalog_error)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let constraints = constraints?
        .into_iter()
        .map(|row| -> Result<StructureConstraint, String> {
            Ok(StructureConstraint {
                name: row.try_get(0).map_err(catalog_error)?,
                definition: row.try_get(1).map_err(catalog_error)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let indexes = indexes?
        .into_iter()
        .map(|row| -> Result<StructureIndex, String> {
            let names: Vec<String> = row.try_get(3).map_err(catalog_error)?;
            let expressions: Vec<String> = row.try_get(4).map_err(catalog_error)?;
            let flags: Vec<i16> = row.try_get(8).map_err(catalog_error)?;
            let classes: Vec<String> = row.try_get(9).map_err(catalog_error)?;
            let included: Vec<String> = row.try_get(10).map_err(catalog_error)?;
            let valid: bool = row.try_get(11).map_err(catalog_error)?;
            let options: Vec<IndexKeyOptions> = flags
                .into_iter()
                .zip(classes)
                .map(|(flag, class)| IndexKeyOptions {
                    order: (flag & 1 != 0).then(|| "DESC".into()),
                    nulls: if flag & 2 != 0 {
                        Some("FIRST".into())
                    } else if flag & 1 != 0 {
                        Some("LAST".into())
                    } else {
                        None
                    },
                    operator_class: (!class.is_empty()).then_some(class),
                })
                .collect();
            let has_options = options
                .iter()
                .any(|o| o.order.is_some() || o.nulls.is_some() || o.operator_class.is_some());
            Ok(StructureIndex {
                options: has_options.then_some(options),
                include: (!included.is_empty()).then_some(included),
                valid: (!valid).then_some(false),
                name: row.try_get(0).map_err(catalog_error)?,
                unique: row.try_get(1).map_err(catalog_error)?,
                method: row.try_get(2).map_err(catalog_error)?,
                parts: names
                    .into_iter()
                    .zip(expressions)
                    .map(|(name, expression)| {
                        if name.is_empty() {
                            IndexPart::Expression(expression)
                        } else {
                            IndexPart::Column(name)
                        }
                    })
                    .collect(),
                predicate: row.try_get(5).map_err(catalog_error)?,
                granularity: None,
                definition: row.try_get(6).map_err(catalog_error)?,
                editable: row.try_get(7).map_err(catalog_error)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let column_dependencies = dependencies?
        .into_iter()
        .map(|row| -> Result<ColumnDependency, String> {
            Ok(ColumnDependency {
                column: row.try_get(0).map_err(catalog_error)?,
                kind: row.try_get(1).map_err(catalog_error)?,
                name: row.try_get(2).map_err(catalog_error)?,
                automatic: row.try_get(3).map_err(catalog_error)?,
                description: row.try_get(4).map_err(catalog_error)?,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let relation_names = relation_names?
        .into_iter()
        .map(|row| row.try_get(0).map_err(catalog_error))
        .collect::<Result<Vec<String>, _>>()?;
    Ok(TableStructure {
        engine: Engine::PostgreSql,
        database: database.to_string(),
        namespace: namespace.to_string(),
        name: relation.to_string(),
        comment: table.try_get(3).map_err(catalog_error)?,
        owned: table.try_get(4).map_err(catalog_error)?,
        columns,
        keys,
        foreign_keys,
        checks,
        constraints,
        indexes,
        partition_key: table.try_get(5).map_err(catalog_error)?,
        clickhouse: None,
        column_dependencies: Some(column_dependencies),
        relation_names: Some(relation_names),
    })
}

/// Type names for suggestions: built-in names as `format_type` spells them,
/// user types schema-qualified. Arrays, pseudo-types and table row types are
/// left out; the dialog still accepts any type text.
pub const COLUMN_TYPES_SQL: &str = "SELECT CASE WHEN n.nspname = 'pg_catalog' \
THEN pg_catalog.format_type(t.oid, NULL) \
ELSE pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(t.typname) END \
FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
WHERE t.typtype IN ('b','c','d','e','r','m') \
AND NOT (t.typelem <> 0 AND t.typlen = -1) \
AND (t.typrelid = 0 OR (SELECT c.relkind FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid) = 'c') \
AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_(toast|temp_|toast_temp_)' \
AND pg_catalog.has_type_privilege(t.oid, 'USAGE') \
ORDER BY n.nspname <> 'pg_catalog', 1 LIMIT 1000";

pub async fn column_types(client: &Client) -> Result<Vec<String>, String> {
    Ok(query(client, COLUMN_TYPES_SQL, &[])
        .await?
        .into_iter()
        .map(|row| row.get(0))
        .collect())
}
