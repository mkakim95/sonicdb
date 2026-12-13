use super::{
    catalog_error, query,
    sql::{CONSTRAINT_COUNT_SQL, TRIGGER_COUNT_SQL},
    PostgresCatalog, COLUMNS_SQL, DATABASES_SQL, GROUPS_SQL, NAMESPACES_SQL, RELATIONS_SQL,
};
use crate::{
    connections::model::Engine,
    metadata::{
        model::{
            identifier, Expansion, KeyGroup, MetadataKind, MetadataNode, NodeId, MAX_CHILDREN,
        },
        objects::{postgres_actions, postgres_catalog, ObjectGroup},
        redshift, relation, structure,
    },
};

/// The relation kinds keep their node ids; a materialized view and a foreign
/// table are told apart so menus and icons can name them, without widening
/// what the data editor accepts.
pub(super) fn relation_kind(relkind: &str) -> MetadataKind {
    match relkind {
        "v" => MetadataKind::View,
        "m" => MetadataKind::MaterializedView,
        "f" => MetadataKind::ForeignTable,
        _ => MetadataKind::Table,
    }
}

/// Count each optional catalog independently. A failed count leaves an
/// expandable group marked unavailable, so its own read can report and retry
/// the error without discarding columns or other groups.
async fn relation_groups<F, Fut>(
    database: &Option<String>,
    namespace: &str,
    relation: &str,
    mut read: F,
) -> Result<Vec<MetadataNode>, String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<i64>, String>>,
{
    let counts = read(GROUPS_SQL).await;
    if matches!(&counts, Ok(values) if values.is_empty()) {
        return Ok(Vec::new());
    }
    let mut groups = Vec::new();
    for (index, group) in KeyGroup::ALL.into_iter().enumerate() {
        let count = counts
            .as_ref()
            .ok()
            .and_then(|values| values.get(index))
            .copied();
        if count == Some(0) {
            continue;
        }
        groups.push(MetadataNode {
            id: NodeId::Group {
                database: database.clone(),
                namespace: namespace.to_string(),
                relation: relation.to_string(),
                group,
            }
            .encode(),
            kind: MetadataKind::Group,
            name: group.label().into(),
            detail: count
                .map(|n| n.to_string())
                .unwrap_or_else(|| "Unavailable".into()),
            expandable: true,
            primary_key: false,
            capabilities: None,
        });
    }
    if let Some(database) = database {
        for (sql, group) in [
            (TRIGGER_COUNT_SQL, ObjectGroup::Triggers),
            (CONSTRAINT_COUNT_SQL, ObjectGroup::Constraints),
        ] {
            let counts = read(sql).await;
            if matches!(&counts, Ok(values) if values.is_empty()) {
                continue;
            }
            let count = counts
                .as_ref()
                .ok()
                .and_then(|values| values.first())
                .copied();
            if count == Some(0) {
                continue;
            }
            let mut node = postgres_catalog::relation_group(
                database,
                namespace,
                relation,
                group,
                count.unwrap_or(0),
            );
            if count.is_none() {
                node.detail = "Unavailable".into();
            }
            groups.push(node);
        }
    }
    Ok(groups)
}

impl PostgresCatalog {
    pub(in crate::metadata) fn validate_enum_target(
        engine: &Engine,
        id: &NodeId,
        column: &str,
    ) -> Result<(), String> {
        if *engine != Engine::PostgreSql {
            return Err("Enum labels require PostgreSQL.".into());
        }
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Choose a table or view column.".into());
        };
        if let Some(database) = database {
            identifier(database)?;
        }
        identifier(namespace)?;
        identifier(relation)?;
        identifier(column)
    }

    pub async fn enum_labels(&mut self, id: &NodeId, column: &str) -> Result<Vec<String>, String> {
        Self::validate_enum_target(&self.draft.engine, id, column)?;
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Choose a table or view column.".into());
        };
        let client = self.client(database.as_deref()).await?;
        let rows = query(
            client,
            r#"
SELECT e.enumlabel::text
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
JOIN pg_catalog.pg_enum e ON e.enumtypid = a.atttypid
WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3
  AND c.relkind IN ('r','p','v','m','f')
  AND a.attnum > 0 AND NOT a.attisdropped
  AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')
ORDER BY e.enumsortorder
LIMIT 101
"#,
            &[namespace, relation, &column],
        )
        .await?;
        rows.iter()
            .map(|row| row.try_get(0).map_err(catalog_error))
            .collect()
    }

    pub async fn column_types(&mut self, database: &str) -> Result<Vec<String>, String> {
        if self.draft.engine == Engine::Redshift {
            return Err("The Table Designer is available for PostgreSQL and ClickHouse.".into());
        }
        structure::postgres::column_types(self.client(Some(database)).await?).await
    }

    /// One table's structure for the designer, read uncached in its own database.
    pub async fn table_structure(
        &mut self,
        id: &NodeId,
    ) -> Result<structure::TableStructure, String> {
        if self.draft.engine == Engine::Redshift {
            return Err("The Table Designer is available for PostgreSQL and ClickHouse.".into());
        }
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Only a table can be opened in the table designer.".into());
        };
        let name = database
            .clone()
            .unwrap_or_else(|| self.draft.database.clone());
        let client = self.client(database.as_deref()).await?;
        structure::postgres::read(client, &name, namespace, relation).await
    }

    /// Read a relation's columns and keys uncached in its own database.
    pub async fn diagram_relation(
        &mut self,
        id: &NodeId,
    ) -> Result<relation::RelationInfo, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::relation_for_view(self, id, true).await;
        }
        self.relation(id).await
    }

    pub async fn relation(&mut self, id: &NodeId) -> Result<relation::RelationInfo, String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::relation(self, id).await;
        }
        let NodeId::Relation {
            database,
            namespace,
            relation,
        } = id
        else {
            return Err("Only a table or a view has keys to read.".into());
        };
        let client = self.client(database.as_deref()).await?;
        relation::read_relation(client, namespace, relation).await
    }

    pub async fn children(
        &mut self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        if self.draft.engine == Engine::Redshift {
            return redshift::children(self, expansion).await;
        }
        if let Expansion::Group {
            database,
            namespace,
            relation,
            group,
        } = expansion
        {
            let client = self.client(database.as_deref()).await?;
            let info = relation::read_relation(client, namespace, relation).await?;
            return Ok((
                relation::group_nodes(&info, database, namespace, relation, *group),
                false,
            ));
        }
        if let Expansion::ObjectGroup { scope, group } = expansion {
            return self.object_children(scope, *group).await;
        }
        // One row past the cap is requested so truncation is observed rather
        // than inferred from a full page.
        let limit = MAX_CHILDREN as i64 + 1;
        // Read before the connection is borrowed: it is what tells the user
        // which database their statements will actually run in.
        let session_database = self.draft.database.clone();
        let chosen = self.chosen.clone();
        let client = self.client(expansion.database()).await?;
        let rows = match expansion {
            Expansion::Databases => query(client, DATABASES_SQL, &[&limit, &chosen]).await?,
            Expansion::Namespaces { .. } => query(client, NAMESPACES_SQL, &[&limit]).await?,
            Expansion::Relations { namespace, .. } => {
                query(client, RELATIONS_SQL, &[namespace, &limit]).await?
            }
            Expansion::Columns {
                namespace,
                relation,
                ..
            } => query(client, COLUMNS_SQL, &[namespace, relation, &limit]).await?,
            Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
        };
        let truncated = rows.len() > MAX_CHILDREN;
        let mut nodes = Vec::with_capacity(rows.len().min(MAX_CHILDREN));
        for row in rows.iter().take(MAX_CHILDREN) {
            let name: String = row.try_get(0).map_err(catalog_error)?;
            identifier(&name)?;
            nodes.push(match expansion {
                Expansion::Databases => MetadataNode {
                    id: NodeId::Database {
                        database: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Database,
                    // A PostgreSQL session stays in the database it connected
                    // to, so browsing another one here does not move it.
                    detail: if name == session_database {
                        "queries run here".into()
                    } else {
                        String::new()
                    },
                    name,
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Namespaces { database } => MetadataNode {
                    id: NodeId::Namespace {
                        database: Some(database.clone()),
                        namespace: name.clone(),
                    }
                    .encode(),
                    kind: MetadataKind::Namespace,
                    name,
                    detail: String::new(),
                    expandable: true,
                    primary_key: false,
                    capabilities: None,
                },
                Expansion::Relations {
                    database,
                    namespace,
                } => {
                    let relkind: String = row.try_get(1).map_err(catalog_error)?;
                    MetadataNode {
                        id: NodeId::Relation {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: name.clone(),
                        }
                        .encode(),
                        kind: relation_kind(&relkind),
                        name,
                        detail: String::new(),
                        expandable: true,
                        primary_key: false,
                        capabilities: Some(postgres_actions::relation_capabilities(
                            &relkind,
                            row.try_get(2).map_err(catalog_error)?,
                        )),
                    }
                }
                Expansion::Columns {
                    database,
                    namespace,
                    relation,
                } => {
                    let data_type: String = row.try_get(1).map_err(catalog_error)?;
                    let not_null: bool = row.try_get(2).map_err(catalog_error)?;
                    MetadataNode {
                        id: NodeId::Column {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: relation.clone(),
                            column: name.clone(),
                        }
                        .encode(),
                        kind: MetadataKind::Column,
                        detail: if not_null {
                            format!("{data_type} NOT NULL")
                        } else {
                            data_type
                        },
                        name,
                        expandable: false,
                        primary_key: row.try_get(3).map_err(catalog_error)?,
                        capabilities: None,
                    }
                }
                Expansion::Group { .. } | Expansion::ObjectGroup { .. } => unreachable!(),
            });
        }
        if let Expansion::Columns {
            database,
            namespace,
            relation,
        } = expansion
        {
            let client = self.client(expansion.database()).await?;
            let groups = relation_groups(database, namespace, relation, |sql| async move {
                let rows = query(client, sql, &[namespace, relation, &1i64]).await?;
                let Some(row) = rows.first() else {
                    return Ok(Vec::new());
                };
                (0..row.len())
                    .map(|index| row.try_get(index).map_err(catalog_error))
                    .collect()
            })
            .await?;
            nodes.splice(0..0, groups);
        }
        Ok((nodes, truncated))
    }

    /// A listing plus the lazy object groups that hang off it, placed first so
    /// a full listing of tables can never push them out of reach. Truncation
    /// describes the listing itself, not the fixed rows.
    pub async fn children_with_groups(
        &mut self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        if self.draft.engine == Engine::Redshift {
            let (nodes, truncated) = self.children(expansion).await?;
            let mut grouped = redshift::groups(expansion);
            grouped.extend(nodes);
            return Ok((grouped, truncated));
        }
        let (nodes, truncated) = self.children(expansion).await?;
        let mut grouped = postgres_catalog::groups(expansion);
        grouped.extend(nodes);
        Ok((grouped, truncated))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enum_labels_reject_unsupported_targets_before_connecting() {
        let check = PostgresCatalog::validate_enum_target;
        let table = NodeId::Relation {
            database: None,
            namespace: "public".into(),
            relation: "orders".into(),
        };
        for engine in [Engine::ClickHouse, Engine::Redshift] {
            assert!(check(&engine, &table, "status").is_err());
        }
        assert!(check(
            &Engine::PostgreSql,
            &NodeId::Database {
                database: "shop".into()
            },
            "status"
        )
        .is_err());
        assert!(check(&Engine::PostgreSql, &table, "").is_err());
        assert!(check(&Engine::PostgreSql, &table, "status").is_ok());
    }

    #[tokio::test]
    async fn catalog_regression_trigger_denial_preserves_other_relation_groups() {
        let groups = relation_groups(
            &Some("shop".into()),
            "public",
            "tickets",
            |sql| async move {
                if sql.contains("pg_trigger") {
                    Err("Catalog access denied".into())
                } else if sql.contains("contype IN ('c','x')") {
                    Ok(vec![1])
                } else {
                    Ok(vec![1, 0, 1])
                }
            },
        )
        .await
        .expect("an optional catalog failure must not abort expansion");
        assert_eq!(
            groups.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["keys", "indexes", "triggers", "constraints"]
        );
        assert_eq!(groups[0].detail, "1");
        assert_eq!(groups[2].detail, "Unavailable");
        assert!(groups[2].expandable);
    }

    #[test]
    fn views_tables_and_their_variants_are_told_apart_by_relkind() {
        assert_eq!(relation_kind("v"), MetadataKind::View);
        assert_eq!(relation_kind("m"), MetadataKind::MaterializedView);
        assert_eq!(relation_kind("f"), MetadataKind::ForeignTable);
        for relkind in ["r", "p"] {
            assert_eq!(relation_kind(relkind), MetadataKind::Table);
        }
    }
}
