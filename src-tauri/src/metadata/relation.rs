//! One PostgreSQL relation as the tree's key groups, data editing and
//! foreign-key navigation need it. Read uncached: an edit must act on the
//! catalog as it is now, not as it was when the tree last listed it.
use super::model::{KeyGroup, MetadataNode, NodeId};
use serde::Serialize;

/// Finds the relation by name, with the same visibility rule as the tree.
pub const RELATION_SQL: &str = "SELECT c.oid, c.relkind::text, \
(c.relkind = 'r' AND EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhparent = c.oid)) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT 1";
/// An identity column has a default even though `pg_attrdef` holds none.
pub const COLUMN_INFO_SQL: &str = "SELECT a.attname::text, \
pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
(d.adbin IS NOT NULL OR a.attidentity <> ''), a.attgenerated <> '', a.attidentity = 'a' \
FROM pg_catalog.pg_attribute a \
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT') \
ORDER BY a.attnum";
/// Primary, unique and foreign-key constraints, columns in key order.
pub const CONSTRAINTS_SQL: &str = "SELECT k.conname::text, k.contype::text, \
ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.conkey) WITH ORDINALITY u(attnum, ord) \
JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord), \
fn.nspname::text, fc.relname::text, \
ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.confkey) WITH ORDINALITY u(attnum, ord) \
JOIN pg_catalog.pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum ORDER BY u.ord) \
FROM pg_catalog.pg_constraint k \
LEFT JOIN pg_catalog.pg_class fc ON fc.oid = k.confrelid \
LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace \
WHERE k.conrelid = $1 AND k.contype IN ('p','u','f') \
ORDER BY CASE k.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 ELSE 2 END, k.conname";
/// Key columns only (`indnkeyatts`), an expression named as such. The last
/// column says whether the index can stand in for a missing primary key.
pub const INDEXES_SQL: &str = "SELECT ic.relname::text, \
ARRAY(SELECT COALESCE(a.attname::text, '(expression)') \
FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) \
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum \
WHERE u.ord <= i.indnkeyatts ORDER BY u.ord), \
i.indisunique, i.indisprimary, am.amname::text, pg_catalog.pg_get_indexdef(i.indexrelid), \
(i.indisunique AND i.indimmediate AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL AND NOT EXISTS (\
SELECT 1 FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord) \
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum \
WHERE u.ord <= i.indnkeyatts AND (a.attnum IS NULL OR NOT a.attnotnull))) \
FROM pg_catalog.pg_index i \
JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid \
JOIN pg_catalog.pg_am am ON am.oid = ic.relam \
WHERE i.indrelid = $1 \
ORDER BY ic.relname";
/// Foreign keys elsewhere that point at this relation, for "Referencing Rows".
pub const REFERENCED_BY_SQL: &str = "SELECT k.conname::text, sn.nspname::text, sc.relname::text, \
ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.conkey) WITH ORDINALITY u(attnum, ord) \
JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord), \
ARRAY(SELECT a.attname::text FROM pg_catalog.unnest(k.confkey) WITH ORDINALITY u(attnum, ord) \
JOIN pg_catalog.pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum ORDER BY u.ord) \
FROM pg_catalog.pg_constraint k \
JOIN pg_catalog.pg_class sc ON sc.oid = k.conrelid \
JOIN pg_catalog.pg_namespace sn ON sn.oid = sc.relnamespace \
WHERE k.confrelid = $1 AND k.contype = 'f' \
AND pg_catalog.has_any_column_privilege(sc.oid,'SELECT') \
ORDER BY sn.nspname, sc.relname, k.conname LIMIT 200";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum RowKeyKind {
    Primary,
    Unique,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RelationColumn {
    pub name: String,
    /// `format_type` output, e.g. `character varying(20)`.
    pub data_type: String,
    pub not_null: bool,
    pub has_default: bool,
    pub generated: bool,
    pub identity_always: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub dist_key: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub sort_key_order: Option<i32>,
}

/// A primary-key or unique constraint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Key {
    pub name: String,
    pub kind: RowKeyKind,
    pub columns: Vec<String>,
}

/// What identifies one row for an edit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RowKey {
    pub kind: RowKeyKind,
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ForeignKey {
    pub name: String,
    pub columns: Vec<String>,
    /// Same database: PostgreSQL has no cross-database foreign keys.
    pub target_namespace: String,
    pub target_relation: String,
    pub target_columns: Vec<String>,
}

/// A foreign key on another relation that points at this one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Reference {
    pub name: String,
    pub source_namespace: String,
    pub source_relation: String,
    /// The referencing relation's columns.
    pub columns: Vec<String>,
    /// This relation's columns, in the same order.
    pub target_columns: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Index {
    pub name: String,
    pub columns: Vec<String>,
    pub definition: String,
    pub unique: bool,
    pub primary: bool,
    pub method: String,
    #[serde(skip)]
    pub identifies_rows: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RedshiftTableInfo {
    pub dist_style: String,
    pub dist_key: Option<String>,
    pub sort_style: Option<String>,
    pub sort_keys: Vec<String>,
    pub external: bool,
    pub external_location: Option<String>,
    pub external_format: Option<String>,
    pub partition_columns: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RelationInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub redshift: Option<RedshiftTableInfo>,
    pub view: bool,
    pub columns: Vec<RelationColumn>,
    pub row_key: Option<RowKey>,
    pub keys: Vec<Key>,
    pub foreign_keys: Vec<ForeignKey>,
    pub referenced_by: Vec<Reference>,
    pub indexes: Vec<Index>,
}

/// The primary key, else the first index that can stand in for one.
pub fn row_key(keys: &[Key], indexes: &[Index]) -> Option<RowKey> {
    if let Some(primary) = keys.iter().find(|key| {
        key.kind == RowKeyKind::Primary
            && indexes
                .iter()
                .any(|index| index.primary && index.identifies_rows && index.columns == key.columns)
    }) {
        return Some(RowKey {
            kind: RowKeyKind::Primary,
            name: primary.name.clone(),
            columns: primary.columns.clone(),
        });
    }
    indexes
        .iter()
        .find(|index| index.identifies_rows)
        .map(|index| RowKey {
            kind: RowKeyKind::Unique,
            name: index.name.clone(),
            columns: index.columns.clone(),
        })
}

pub fn group_nodes(
    info: &RelationInfo,
    database: &Option<String>,
    namespace: &str,
    relation: &str,
    group: KeyGroup,
) -> Vec<MetadataNode> {
    let list = |columns: &[String]| columns.join(", ");
    let entries: Vec<(String, String)> = match group {
        KeyGroup::Keys => info
            .keys
            .iter()
            .map(|key| {
                let what = if key.kind == RowKeyKind::Primary {
                    "PRIMARY KEY"
                } else {
                    "UNIQUE"
                };
                (key.name.clone(), format!("{what} ({})", list(&key.columns)))
            })
            .collect(),
        KeyGroup::ForeignKeys => info
            .foreign_keys
            .iter()
            .map(|fk| {
                (
                    fk.name.clone(),
                    format!(
                        "({}) → {}.{}({})",
                        list(&fk.columns),
                        fk.target_namespace,
                        fk.target_relation,
                        list(&fk.target_columns)
                    ),
                )
            })
            .collect(),
        KeyGroup::Indexes => info
            .indexes
            .iter()
            .map(|index| {
                (
                    index.name.clone(),
                    format!(
                        "{} ({}){}",
                        index.method,
                        list(&index.columns),
                        if index.unique { " unique" } else { "" }
                    ),
                )
            })
            .collect(),
    };
    entries
        .into_iter()
        .map(|(name, detail)| MetadataNode {
            id: NodeId::Entry {
                database: database.clone(),
                namespace: namespace.into(),
                relation: relation.into(),
                group,
                name: name.clone(),
            }
            .encode(),
            kind: group.entry_kind(),
            name,
            detail,
            expandable: false,
            primary_key: false,
            capabilities: Some(super::objects::ObjectCapabilities {
                create_kinds: Vec::new(),
                show_ddl: true,
                edit_sql: true,
                drop_sql: true,
                design_table: false,
            }),
        })
        .collect()
}

fn pg_error(error: tokio_postgres::Error) -> String {
    super::postgres::catalog_error(error)
}

async fn rows(
    client: &tokio_postgres::Client,
    sql: &str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>, String> {
    tokio::time::timeout(super::postgres::QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading the table's keys timed out.".to_string())?
        .map_err(pg_error)
}

/// Read one relation on a connection to the database it lives in.
pub async fn read_relation(
    client: &tokio_postgres::Client,
    namespace: &str,
    relation: &str,
) -> Result<RelationInfo, String> {
    let found = rows(client, RELATION_SQL, &[&namespace, &relation]).await?;
    let row = found
        .first()
        .ok_or("The object no longer exists or cannot be read.")?;
    let oid: u32 = row.try_get(0).map_err(pg_error)?;
    let relkind: String = row.try_get(1).map_err(pg_error)?;
    let inherited_rows: bool = row.try_get(2).map_err(pg_error)?;

    let [column_rows, constraint_rows, index_rows, reference_rows] = super::postgres::pipeline(
        [
            super::postgres::query_for_pipeline(client, COLUMN_INFO_SQL, &[&oid]),
            super::postgres::query_for_pipeline(client, CONSTRAINTS_SQL, &[&oid]),
            super::postgres::query_for_pipeline(client, INDEXES_SQL, &[&oid]),
            super::postgres::query_for_pipeline(client, REFERENCED_BY_SQL, &[&oid]),
        ],
        "Reading the table's keys timed out.",
    )
    .await;

    let mut columns = Vec::new();
    for row in column_rows? {
        columns.push(RelationColumn {
            encoding: None,
            dist_key: None,
            sort_key_order: None,
            name: row.try_get(0).map_err(pg_error)?,
            data_type: row.try_get(1).map_err(pg_error)?,
            not_null: row.try_get(2).map_err(pg_error)?,
            has_default: row.try_get(3).map_err(pg_error)?,
            generated: row.try_get(4).map_err(pg_error)?,
            identity_always: row.try_get(5).map_err(pg_error)?,
        });
    }

    let mut keys = Vec::new();
    let mut foreign_keys = Vec::new();
    for row in constraint_rows? {
        let name: String = row.try_get(0).map_err(pg_error)?;
        let kind: String = row.try_get(1).map_err(pg_error)?;
        let key_columns: Vec<String> = row.try_get(2).map_err(pg_error)?;
        match kind.as_str() {
            "p" | "u" => keys.push(Key {
                name,
                kind: if kind == "p" {
                    RowKeyKind::Primary
                } else {
                    RowKeyKind::Unique
                },
                columns: key_columns,
            }),
            _ => foreign_keys.push(ForeignKey {
                name,
                columns: key_columns,
                target_namespace: row
                    .try_get::<_, Option<String>>(3)
                    .map_err(pg_error)?
                    .unwrap_or_default(),
                target_relation: row
                    .try_get::<_, Option<String>>(4)
                    .map_err(pg_error)?
                    .unwrap_or_default(),
                target_columns: row.try_get(5).map_err(pg_error)?,
            }),
        }
    }

    let mut indexes = Vec::new();
    for row in index_rows? {
        indexes.push(Index {
            name: row.try_get(0).map_err(pg_error)?,
            columns: row.try_get(1).map_err(pg_error)?,
            unique: row.try_get(2).map_err(pg_error)?,
            primary: row.try_get(3).map_err(pg_error)?,
            method: row.try_get(4).map_err(pg_error)?,
            definition: row.try_get(5).map_err(pg_error)?,
            identifies_rows: row.try_get(6).map_err(pg_error)?,
        });
    }

    let mut referenced_by = Vec::new();
    for row in reference_rows? {
        referenced_by.push(Reference {
            name: row.try_get(0).map_err(pg_error)?,
            source_namespace: row.try_get(1).map_err(pg_error)?,
            source_relation: row.try_get(2).map_err(pg_error)?,
            columns: row.try_get(3).map_err(pg_error)?,
            target_columns: row.try_get(4).map_err(pg_error)?,
        });
    }

    let view = matches!(relkind.as_str(), "v" | "m");
    Ok(RelationInfo {
        redshift: None,
        view,
        // Ordinary inheritance does not extend a parent's unique constraints
        // to descendant rows included by SELECT. Partitioned keys do.
        row_key: if view || inherited_rows {
            None
        } else {
            row_key(&keys, &indexes)
        },
        columns,
        keys,
        foreign_keys,
        referenced_by,
        indexes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_entries_show_key_foreign_key_and_index_details() {
        let info = RelationInfo {
            redshift: None,
            view: false,
            columns: vec![],
            row_key: None,
            keys: vec![Key {
                name: "orders_pkey".into(),
                kind: RowKeyKind::Primary,
                columns: vec!["id".into()],
            }],
            foreign_keys: vec![ForeignKey {
                name: "orders_user_fkey".into(),
                columns: vec!["user_id".into()],
                target_namespace: "public".into(),
                target_relation: "users".into(),
                target_columns: vec!["id".into()],
            }],
            referenced_by: vec![],
            indexes: vec![Index {
                name: "orders_user_idx".into(),
                columns: vec!["user_id".into()],
                definition: String::new(),
                unique: false,
                primary: false,
                method: "btree".into(),
                identifies_rows: false,
            }],
        };
        let db = Some("shop".into());
        assert_eq!(
            group_nodes(&info, &db, "public", "orders", KeyGroup::Keys)[0].detail,
            "PRIMARY KEY (id)"
        );
        assert_eq!(
            group_nodes(&info, &db, "public", "orders", KeyGroup::ForeignKeys)[0].detail,
            "(user_id) → public.users(id)"
        );
        assert_eq!(
            group_nodes(&info, &db, "public", "orders", KeyGroup::Indexes)[0].detail,
            "btree (user_id)"
        );
    }

    #[test]
    fn relation_statements_bind_names_and_read_only_catalogs() {
        for sql in [
            RELATION_SQL,
            COLUMN_INFO_SQL,
            CONSTRAINTS_SQL,
            INDEXES_SQL,
            REFERENCED_BY_SQL,
        ] {
            assert!(sql.contains("pg_catalog."));
            assert!(!sql.contains('{') && !sql.contains('}'));
        }
        assert!(RELATION_SQL.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(COLUMN_INFO_SQL.contains("a.attrelid = $1"));
        assert!(CONSTRAINTS_SQL.contains("k.conrelid = $1"));
        assert!(INDEXES_SQL.contains("i.indrelid = $1"));
        assert!(REFERENCED_BY_SQL.contains("k.confrelid = $1"));
    }

    #[test]
    fn primary_key_precedes_an_eligible_unique_index() {
        let keys = vec![Key {
            name: "accounts_pkey".into(),
            kind: RowKeyKind::Primary,
            columns: vec!["id".into()],
        }];
        let index = Index {
            name: "accounts_email_key".into(),
            columns: vec!["email".into()],
            definition: String::new(),
            unique: true,
            primary: false,
            method: "btree".into(),
            identifies_rows: true,
        };
        let primary = Index {
            name: "accounts_pkey".into(),
            columns: vec!["id".into()],
            primary: true,
            ..index.clone()
        };
        assert_eq!(
            row_key(&keys, &[primary.clone(), index.clone()])
                .unwrap()
                .columns,
            vec!["id"]
        );
        assert_eq!(
            row_key(
                &keys,
                &[
                    Index {
                        identifies_rows: false,
                        ..primary
                    },
                    index.clone()
                ]
            )
            .unwrap()
            .columns,
            vec!["email"]
        );
        assert_eq!(
            row_key(&[], std::slice::from_ref(&index)).unwrap().columns,
            vec!["email"]
        );
        assert!(row_key(
            &[],
            &[Index {
                identifies_rows: false,
                ..index
            }]
        )
        .is_none());
    }
}
