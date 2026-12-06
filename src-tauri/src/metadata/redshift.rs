//! Redshift's catalog uses its SVV and SYS views and Redshift-specific SHOW commands.
use super::{
    model::*,
    monitor::ActiveQuery,
    objects::{
        quote_identifier, ObjectAction, ObjectCapabilities, ObjectGroup, ObjectIdentity,
        ObjectScope, ObjectSql,
    },
    postgres::{search_result, PostgresCatalog, QUERY_TIMEOUT},
    relation::{
        ForeignKey, Key, RedshiftTableInfo, Reference, RelationColumn, RelationInfo, RowKeyKind,
    },
};
use crate::connections::model::Engine;
use std::collections::{BTreeSet, HashMap};
use tokio_postgres::{types::ToSql, Client, Row, SimpleQueryMessage, SimpleQueryRow};

const TABLES: &str = "SELECT table_name::varchar, COALESCE(table_type::varchar, 'TABLE')
    FROM svv_all_tables
    WHERE database_name = current_database() AND schema_name = $1 ORDER BY table_name LIMIT 1001";
const TABLE_KIND: &str = "SELECT COALESCE(table_type::varchar, 'TABLE') FROM svv_all_tables
    WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2 LIMIT 1";

fn error(error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("42501") => "The account does not have permission for this Redshift operation.",
        Some("57014") => "The Redshift operation was canceled or timed out.",
        Some(_) => {
            "Redshift rejected the catalog operation. Check object visibility and permissions."
        }
        None => "Could not reach Redshift to read object metadata.",
    }
    .into()
}

async fn query(
    client: &Client,
    sql: &str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, String> {
    tokio::time::timeout(QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading Redshift metadata timed out.")?
        .map_err(error)
}

async fn show(client: &Client, sql: &str) -> Result<Vec<SimpleQueryRow>, String> {
    let rows = tokio::time::timeout(QUERY_TIMEOUT, client.simple_query(sql))
        .await
        .map_err(|_| "Reading Redshift metadata timed out.")?
        .map_err(error)?;
    Ok(rows
        .into_iter()
        .filter_map(|row| match row {
            SimpleQueryMessage::Row(row) => Some(row),
            _ => None,
        })
        .collect())
}

fn ident(value: &str) -> String {
    quote_identifier(&Engine::Redshift, value)
}

fn relation_kind(kind: &str) -> MetadataKind {
    let kind = kind.to_ascii_lowercase();
    if kind.contains("external") {
        MetadataKind::ExternalTable
    } else if kind.contains("materialized") {
        MetadataKind::MaterializedView
    } else if kind.contains("view") {
        MetadataKind::View
    } else {
        MetadataKind::Table
    }
}

fn listed_kind(table_type: &str, subtype: Option<&str>, catalog_mv: bool) -> MetadataKind {
    if catalog_mv || subtype.is_some_and(|s| s.trim().eq_ignore_ascii_case("MATERIALIZED VIEW")) {
        MetadataKind::MaterializedView
    } else {
        relation_kind(table_type)
    }
}

#[derive(Default)]
struct StorageKeys {
    dist: Option<String>,
    sort: Vec<String>,
    interleaved: bool,
}

impl StorageKeys {
    fn detail(&self, style: &str) -> String {
        let mut parts = Vec::new();
        match (style.trim(), self.dist.as_deref()) {
            ("KEY" | "", Some(key)) => parts.push(format!("DIST(KEY: {key})")),
            ("AUTO" | "AUTO (KEY)" | "AUTO(KEY)", Some(key)) => {
                parts.push(format!("DIST(AUTO(KEY: {key}))"))
            }
            ("", None) => (),
            (style, _) => parts.push(format!("DIST({style})")),
        }
        if !self.sort.is_empty() {
            let prefix = if self.interleaved {
                "INTERLEAVED: "
            } else {
                ""
            };
            parts.push(format!("SORT({prefix}{})", self.sort.join(", ")));
        }
        parts.join(" · ")
    }
}

async fn storage_keys(
    client: &Client,
    namespace: &str,
) -> std::collections::HashMap<String, StorageKeys> {
    let rows = query(client, "SELECT table_name::varchar, column_name::varchar, COALESCE(distkey, false), COALESCE(sortkey, 0)::int
        FROM svv_redshift_columns WHERE database_name = current_database() AND schema_name = $1
        AND (distkey OR sortkey <> 0) AND table_name IN (
            SELECT table_name FROM svv_all_tables WHERE database_name = current_database()
            AND schema_name = $1 ORDER BY table_name LIMIT 1001)
        ORDER BY table_name, ABS(sortkey), ordinal_position", &[&namespace]).await.unwrap_or_default();
    let mut keys = std::collections::HashMap::<String, StorageKeys>::new();
    for row in rows {
        let entry = keys.entry(row.get(0)).or_default();
        let column: &str = row.get(1);
        if row.get::<_, bool>(2) {
            entry.dist = Some(column.to_owned());
        }
        let order: i32 = row.get(3);
        if order != 0 {
            entry.interleaved |= order < 0;
            entry.sort.push(column.to_owned());
        }
    }
    keys
}

fn dist_style(code: i16) -> &'static str {
    match code {
        0 => "EVEN",
        1 => "KEY",
        8 => "ALL",
        9 => "AUTO(ALL)",
        10 => "AUTO(EVEN)",
        11 => "AUTO(KEY)",
        12 => "AUTO",
        _ => "",
    }
}

fn node(
    id: NodeId,
    name: String,
    kind: MetadataKind,
    detail: String,
    expandable: bool,
) -> MetadataNode {
    MetadataNode {
        id: id.encode(),
        name,
        kind,
        detail,
        expandable,
        primary_key: false,
        capabilities: None,
    }
}

fn capabilities(
    create_kinds: Vec<MetadataKind>,
    show_ddl: bool,
    drop_sql: bool,
) -> ObjectCapabilities {
    ObjectCapabilities {
        create_kinds,
        show_ddl,
        edit_sql: false,
        drop_sql,
        design_table: false,
    }
}

pub(super) fn groups(expansion: &Expansion) -> Vec<MetadataNode> {
    let (scope, groups): (_, &[_]) = match expansion {
        Expansion::Databases => (
            ObjectScope::server(),
            &[ObjectGroup::Users, ObjectGroup::Roles],
        ),
        Expansion::Relations {
            database: Some(database),
            namespace,
        } => (
            ObjectScope::schema(database, namespace),
            &[ObjectGroup::Functions, ObjectGroup::Procedures],
        ),
        _ => return Vec::new(),
    };
    groups
        .iter()
        .map(|&group| {
            node(
                NodeId::ObjectGroup {
                    scope: scope.clone(),
                    group,
                },
                group.label().into(),
                MetadataKind::Group,
                String::new(),
                true,
            )
        })
        .collect()
}

pub(super) async fn children(
    catalog: &mut PostgresCatalog,
    expansion: &Expansion,
) -> Result<(Vec<MetadataNode>, bool), String> {
    let chosen = catalog.chosen.clone();
    let default_database = catalog.draft.database.clone();
    let client = catalog.client(expansion.database()).await?;
    let mut nodes = match expansion {
        Expansion::Databases => {
            let rows = match query(client, "SELECT database_name::varchar FROM svv_redshift_databases WHERE database_name <> 'sys:internal' ORDER BY 1", &[]).await {
                Ok(rows) => rows,
                Err(_) => query(client, "SELECT datname::varchar FROM pg_catalog.pg_database
                    WHERE datallowconn AND NOT datistemplate AND datname NOT IN ('padb_harvest','rdsdb') ORDER BY 1", &[]).await?,
            };
            rows.iter()
                .map(|row| row.get::<_, String>(0))
                .filter(|name| chosen.is_empty() || chosen.contains(name))
                .take(MAX_CHILDREN + 1)
                .map(|name| {
                    let detail = if name == default_database {
                        "queries run here"
                    } else {
                        ""
                    };
                    node(
                        NodeId::Database {
                            database: name.clone(),
                        },
                        name,
                        MetadataKind::Database,
                        detail.into(),
                        true,
                    )
                })
                .collect()
        }
        Expansion::Namespaces { database } => {
            let rows = match query(client, "SELECT schema_name::varchar, COALESCE(schema_type::varchar, '') FROM svv_all_schemas
                WHERE database_name = current_database() AND schema_name NOT IN ('pg_catalog','information_schema','pg_internal','catalog_history')
                AND schema_name NOT LIKE 'pg\\_toast%' AND schema_name NOT LIKE 'pg\\_temp%' ORDER BY 1 LIMIT 1001", &[]).await {
                Ok(rows) => rows,
                Err(_) => query(client, "SELECT nspname::varchar, ''::varchar FROM pg_catalog.pg_namespace
                    WHERE nspname NOT IN ('pg_catalog','information_schema','pg_internal','catalog_history')
                    AND nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' ORDER BY 1 LIMIT 1001", &[]).await?,
            };
            rows.iter()
                .map(|row| {
                    let name: String = row.get(0);
                    let label = row.get::<_, String>(1).to_ascii_lowercase();
                    let detail = if label.contains("external") {
                        "external"
                    } else if label.contains("shared") {
                        "shared"
                    } else {
                        ""
                    };
                    let mut node = node(
                        NodeId::Namespace {
                            database: Some(database.clone()),
                            namespace: name.clone(),
                        },
                        name,
                        MetadataKind::Namespace,
                        detail.into(),
                        true,
                    );
                    let create = match detail {
                        "external" => vec![MetadataKind::ExternalTable],
                        "shared" => Vec::new(),
                        _ => vec![
                            MetadataKind::Table,
                            MetadataKind::View,
                            MetadataKind::MaterializedView,
                        ],
                    };
                    if !create.is_empty() {
                        node.capabilities = Some(capabilities(create, false, false));
                    }
                    node
                })
                .collect()
        }
        Expansion::Relations {
            database,
            namespace,
        } => {
            let rows = query(client, TABLES, &[namespace]).await?;
            let shown = show(
                client,
                &format!(
                    "SHOW TABLES FROM SCHEMA {}.{} LIMIT 1001",
                    ident(database.as_deref().unwrap_or(&default_database)),
                    ident(namespace)
                ),
            )
            .await
            .unwrap_or_default();
            let shown: std::collections::HashMap<_, _> = shown
                .iter()
                .filter_map(|row| Some((field(row, "table_name")?, row)))
                .collect();
            let materialized: std::collections::HashSet<String> = query(client,
                "SELECT RTRIM(name)::varchar FROM svv_mv_info WHERE database_name = current_database()
                 AND schema_name = $1 ORDER BY name LIMIT 1001", &[namespace])
                .await.unwrap_or_default().iter().map(|row| row.get(0)).collect();
            let keys = storage_keys(client, namespace).await;
            let empty = StorageKeys::default();
            rows.iter()
                .map(|row| {
                    let name: String = row.get(0);
                    let table_type: String = row.get(1);
                    let shown = shown.get(name.as_str()).copied();
                    let kind = listed_kind(
                        &table_type,
                        shown.and_then(|row| field(row, "table_subtype")),
                        materialized.contains(&name),
                    );
                    let detail = match kind {
                        MetadataKind::ExternalTable => "external".to_owned(),
                        MetadataKind::Table => keys
                            .get(&name)
                            .unwrap_or(&empty)
                            .detail(shown.and_then(|row| field(row, "dist_style")).unwrap_or("")),
                        _ => String::new(),
                    };
                    let shared = table_type.to_ascii_lowercase().contains("shared");
                    let mut node = node(
                        NodeId::Relation {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: name.clone(),
                        },
                        name,
                        kind,
                        detail,
                        true,
                    );
                    node.capabilities = Some(capabilities(Vec::new(), true, !shared));
                    node
                })
                .collect()
        }
        Expansion::Columns {
            database,
            namespace,
            relation,
        } => {
            let info = read_relation(
                client,
                database.as_deref().unwrap_or(&default_database),
                namespace,
                relation,
                false,
            )
            .await?;
            let mut columns: Vec<_> = info
                .columns
                .iter()
                .map(|col| {
                    let mut detail = col.data_type.clone();
                    if col.not_null {
                        detail.push_str(" NOT NULL");
                    }
                    if col.dist_key == Some(true) {
                        detail.push_str(" · DISTKEY");
                    }
                    if let Some(order) = col.sort_key_order {
                        detail.push_str(&format!(" · SORTKEY({})", order.unsigned_abs()));
                    }
                    if let Some(encoding) = &col.encoding {
                        detail.push_str(&format!(" · {encoding}"));
                    }
                    if info
                        .redshift
                        .as_ref()
                        .is_some_and(|storage| storage.partition_columns.contains(&col.name))
                    {
                        detail.push_str(" · PARTITION KEY");
                    }
                    let mut node = node(
                        NodeId::Column {
                            database: database.clone(),
                            namespace: namespace.clone(),
                            relation: relation.clone(),
                            column: col.name.clone(),
                        },
                        col.name.clone(),
                        MetadataKind::Column,
                        detail,
                        false,
                    );
                    node.primary_key = info.keys.iter().any(|key| {
                        key.kind == RowKeyKind::Primary && key.columns.contains(&col.name)
                    });
                    node
                })
                .collect();
            for (group, count) in [
                (KeyGroup::Keys, info.keys.len()),
                (KeyGroup::ForeignKeys, info.foreign_keys.len()),
            ] {
                if count != 0 {
                    columns.insert(
                        0,
                        node(
                            NodeId::Group {
                                database: database.clone(),
                                namespace: namespace.clone(),
                                relation: relation.clone(),
                                group,
                            },
                            group.label().into(),
                            MetadataKind::Group,
                            count.to_string(),
                            true,
                        ),
                    );
                }
            }
            columns
        }
        Expansion::Group {
            database,
            namespace,
            relation,
            group,
        } => {
            let info = read_relation(
                client,
                database.as_deref().unwrap_or(&default_database),
                namespace,
                relation,
                false,
            )
            .await?;
            super::relation::group_nodes(&info, database, namespace, relation, *group)
        }
        Expansion::ObjectGroup { scope, group } => objects(client, scope, *group).await?,
    };
    let truncated = nodes.len() > MAX_CHILDREN;
    nodes.truncate(MAX_CHILDREN);
    Ok((nodes, truncated))
}

async fn objects(
    client: &Client,
    scope: &ObjectScope,
    group: ObjectGroup,
) -> Result<Vec<MetadataNode>, String> {
    let rows = match group {
        ObjectGroup::Roles => {
            query(
                client,
                "SELECT role_name::varchar, ''::varchar FROM svv_roles ORDER BY 1 LIMIT 1001",
                &[],
            )
            .await
        }
        ObjectGroup::Users => {
            query(
                client,
                "SELECT usename::varchar, ''::varchar FROM pg_user ORDER BY 1 LIMIT 1001",
                &[],
            )
            .await
        }
        ObjectGroup::Functions | ObjectGroup::Procedures => {
            let schema = scope.namespace.as_deref().ok_or("Choose a schema.")?;
            let kind = if group == ObjectGroup::Functions {
                "f"
            } else {
                "p"
            };
            query(client, "SELECT p.proname::varchar, COALESCE(pg_catalog.oidvectortypes(p.proargtypes)::varchar,'') FROM pg_catalog.pg_proc_info p
                JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid WHERE n.nspname = $1 AND p.prokind::varchar = $2
                ORDER BY 1,2 LIMIT 1001", &[&schema, &kind]).await
        }
        _ => return Ok(Vec::new()),
    }?;
    let kind = if group == ObjectGroup::Roles {
        MetadataKind::Role
    } else {
        group.kinds()[0]
    };
    Ok(rows
        .iter()
        .filter_map(|row| {
            let name: String = row.get(0);
            let detail: String = row.get(1);
            let signature = matches!(group, ObjectGroup::Functions | ObjectGroup::Procedures)
                .then(|| format!("({detail})"));
            let identity = ObjectIdentity {
                kind,
                name: name.clone(),
                signature,
            };
            let id = NodeId::Object {
                scope: scope.clone(),
                identity,
            };
            id.try_encode().ok()?;
            let mut node = node(id, name, kind, String::new(), false);
            node.capabilities = Some(capabilities(Vec::new(), false, false));
            Some(node)
        })
        .collect())
}

fn field<'a>(row: &'a SimpleQueryRow, name: &str) -> Option<&'a str> {
    row.try_get(name).ok().flatten()
}

fn column(
    name: &str,
    data_type: &str,
    size: Option<&str>,
    precision: Option<&str>,
    scale: Option<&str>,
) -> RelationColumn {
    let data_type = match (
        data_type,
        size.and_then(|n| n.parse::<u32>().ok()),
        precision.and_then(|p| p.parse::<u16>().ok()),
        scale.and_then(|s| s.parse::<u16>().ok()),
    ) {
        ("character varying" | "varchar" | "character" | "char" | "varbyte", Some(n), _, _) => {
            format!("{data_type}({n})")
        }
        ("numeric" | "decimal", _, Some(p), Some(s)) => format!("{data_type}({p},{s})"),
        _ => data_type.to_owned(),
    };
    RelationColumn {
        name: name.to_owned(),
        data_type,
        not_null: false,
        has_default: false,
        generated: false,
        identity_always: false,
        encoding: None,
        dist_key: None,
        sort_key_order: None,
    }
}

pub(super) async fn relation(
    catalog: &mut PostgresCatalog,
    id: &NodeId,
) -> Result<RelationInfo, String> {
    relation_for_view(catalog, id, false).await
}

pub(super) async fn relation_for_view(
    catalog: &mut PostgresCatalog,
    id: &NodeId,
    diagram: bool,
) -> Result<RelationInfo, String> {
    let NodeId::Relation {
        database,
        namespace,
        relation,
    } = id
    else {
        return Err("Choose a Redshift table or view.".into());
    };
    let database = database
        .clone()
        .unwrap_or_else(|| catalog.draft.database.clone());
    read_relation(
        catalog.client(Some(&database)).await?,
        &database,
        namespace,
        relation,
        diagram,
    )
    .await
}

async fn kind(
    client: &Client,
    database: &str,
    namespace: &str,
    name: &str,
) -> Result<MetadataKind, String> {
    let rows = query(client, TABLE_KIND, &[&namespace, &name]).await?;
    let mut kind = rows
        .first()
        .map(|row| relation_kind(row.get::<_, &str>(0)))
        .ok_or("The Redshift relation is no longer visible.")?;
    if kind == MetadataKind::View {
        let pattern = name
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let sql = format!(
            "SHOW TABLES FROM SCHEMA {}.{} LIKE {} LIMIT 1",
            ident(database),
            ident(namespace),
            redshift_literal(&pattern)
        );
        if show(client, &sql).await.is_ok_and(|rows| {
            rows.iter().any(|row| {
                field(row, "table_name") == Some(name)
                    && listed_kind("VIEW", field(row, "table_subtype"), false)
                        == MetadataKind::MaterializedView
            })
        }) {
            return Ok(MetadataKind::MaterializedView);
        }
    }
    if matches!(kind, MetadataKind::Table | MetadataKind::View)
        && query(
            client,
            "SELECT 1 FROM svv_mv_info WHERE database_name = current_database() AND schema_name = $1 AND name = $2 LIMIT 1",
            &[&namespace, &name],
        )
        .await
        .is_ok_and(|rows| !rows.is_empty())
    {
        kind = MetadataKind::MaterializedView;
    }
    Ok(kind)
}

async fn read_relation(
    client: &Client,
    database: &str,
    namespace: &str,
    name: &str,
    diagram: bool,
) -> Result<RelationInfo, String> {
    let kind = kind(client, database, namespace, name).await?;
    let external = kind == MetadataKind::ExternalTable;
    let mut info = RedshiftTableInfo {
        dist_style: String::new(),
        dist_key: None,
        sort_style: None,
        sort_keys: Vec::new(),
        external,
        external_location: None,
        external_format: None,
        partition_columns: Vec::new(),
    };
    let mut columns = Vec::new();
    let qualified = format!("{}.{}.{}", ident(database), ident(namespace), ident(name));
    if external {
        let external_columns = query(client, "SELECT columnname::varchar, external_type::varchar, part_key::int
            FROM svv_external_columns WHERE redshift_database_name = current_database() AND schemaname = $1 AND tablename = $2 ORDER BY columnnum LIMIT 1001", &[&namespace, &name]).await?;
        let mut partitions = Vec::new();
        for row in &external_columns {
            let name: &str = row.get(0);
            let part: Option<i32> = row.get(2);
            if let Some(part) = part.filter(|p| *p > 0) {
                partitions.push((part, name.to_owned()));
            }
            let data_type = row.get::<_, Option<&str>>(1).unwrap_or("unknown");
            columns.push(column(name, data_type, None, None, None));
        }
        partitions.sort_unstable();
        info.partition_columns = partitions.into_iter().map(|(_, name)| name).collect();
        let rows = query(
            client,
            "SELECT location::varchar, input_format::varchar FROM svv_external_tables
            WHERE redshift_database_name = current_database() AND schemaname = $1 AND tablename = $2 LIMIT 1",
            &[&namespace, &name],
        )
        .await
        .unwrap_or_default();
        if let Some(row) = rows.first() {
            info.external_location = row.get(0);
            info.external_format = row
                .get::<_, Option<String>>(1)
                .map(|raw| file_format(&raw).unwrap_or(&raw).to_owned());
        }
    }
    if columns.is_empty() {
        match show(
            client,
            &format!("SHOW COLUMNS FROM TABLE {qualified} LIMIT 1001"),
        )
        .await
        {
            Ok(rows) if !rows.is_empty() => {
                for row in &rows {
                    let name = field(row, "column_name")
                        .ok_or("Redshift did not return a column name.")?;
                    let mut col = column(
                        name,
                        field(row, "data_type").unwrap_or("unknown"),
                        field(row, "character_maximum_length"),
                        field(row, "numeric_precision"),
                        field(row, "numeric_scale"),
                    );
                    col.not_null = field(row, "is_nullable") == Some("NO");
                    col.has_default = field(row, "column_default").is_some_and(|v| !v.is_empty());
                    col.encoding = field(row, "encoding")
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned);
                    col.dist_key = Some(matches!(field(row, "dist_key"), Some("1" | "t" | "true")));
                    col.sort_key_order = field(row, "sort_key")
                        .and_then(|v| v.parse().ok())
                        .filter(|v| *v != 0);
                    if col.dist_key == Some(true) {
                        info.dist_key = Some(name.to_owned());
                    }
                    if col.sort_key_order.is_some() && info.sort_style.is_none() {
                        info.sort_style = field(row, "sort_key_type")
                            .filter(|v| !v.is_empty())
                            .map(str::to_owned);
                    }
                    columns.push(col);
                }
            }
            _ => {
                let rows = query(client, "SELECT column_name::varchar, data_type::varchar, is_nullable::varchar,
                    character_maximum_length::varchar, numeric_precision::varchar, numeric_scale::varchar,
                    column_default::varchar FROM svv_all_columns
                    WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2
                    ORDER BY ordinal_position LIMIT 1001", &[&namespace, &name]).await?;
                for row in &rows {
                    let Some(col_name) = row.try_get::<_, Option<&str>>(0).ok().flatten() else {
                        continue;
                    };
                    let data_type = row
                        .try_get::<_, Option<&str>>(1)
                        .ok()
                        .flatten()
                        .unwrap_or("unknown");
                    let mut col = column(
                        col_name,
                        data_type,
                        row.try_get::<_, Option<&str>>(3).ok().flatten(),
                        row.try_get::<_, Option<&str>>(4).ok().flatten(),
                        row.try_get::<_, Option<&str>>(5).ok().flatten(),
                    );
                    col.not_null = row.try_get::<_, Option<&str>>(2).ok().flatten() == Some("NO");
                    col.has_default = row.try_get::<_, Option<&str>>(6).ok().flatten().is_some();
                    columns.push(col);
                }
            }
        }
    }
    let mut sort: Vec<_> = columns
        .iter()
        .filter_map(|col| Some((col.sort_key_order?.unsigned_abs(), col.name.clone())))
        .collect();
    sort.sort_unstable();
    info.sort_keys = sort.into_iter().map(|(_, name)| name).collect();
    let (keys, foreign_keys) = if kind == MetadataKind::Table {
        let local = query(client, "SELECT c.reldiststyle::smallint FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 LIMIT 1",
            &[&namespace, &name]).await.unwrap_or_default();
        info.dist_style = local
            .first()
            .map_or("", |row| dist_style(row.get(0)))
            .to_owned();
        let keys = constraints(client, namespace, name).await;
        if diagram {
            keys?
        } else {
            keys.unwrap_or_default()
        }
    } else {
        (Vec::new(), Vec::new())
    };
    Ok(RelationInfo {
        redshift: Some(info),
        view: matches!(kind, MetadataKind::View | MetadataKind::MaterializedView),
        columns,
        row_key: None,
        keys,
        foreign_keys,
        referenced_by: if diagram && kind == MetadataKind::Table {
            incoming_references(client, namespace, name).await?
        } else {
            Vec::new()
        },
        indexes: Vec::new(),
    })
}

pub(super) async fn constraints(
    client: &Client,
    namespace: &str,
    relation: &str,
) -> Result<(Vec<Key>, Vec<ForeignKey>), String> {
    let rows = query(client, "SELECT k.conname::varchar, k.contype::varchar, k.conkey::varchar,
        fn.nspname::varchar, fc.relname::varchar, k.confkey::varchar, c.oid::varchar, fc.oid::varchar
        FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_catalog.pg_class fc ON fc.oid = k.confrelid LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND k.contype IN ('p','u','f') ORDER BY k.conname LIMIT 200",
        &[&namespace, &relation]).await?;
    let Some(row) = rows.first() else {
        return Ok((Vec::new(), Vec::new()));
    };
    let local_table = relation_oid(row, 6).ok_or("Redshift did not return a relation ID.")?;
    let rows: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let name = row.try_get::<_, &str>(0).ok()?;
            let kind = row.try_get::<_, &str>(1).ok()?;
            let ids = constraint_ids(row.try_get::<_, &str>(2).ok()?)?;
            Some((row, name, kind, ids))
        })
        .collect();
    let local_ids = rows
        .iter()
        .flat_map(|(_, _, _, ids)| ids.iter().map(|&number| (local_table, number)))
        .collect();
    let local = attribute_names(client, local_ids).await?;
    let mut keys = Vec::new();
    let mut foreign = Vec::new();
    for (row, name, kind, ids) in rows {
        let Some(columns) = constraint_columns(local_table, &ids, &local) else {
            continue;
        };
        match kind {
            "p" | "u" => keys.push(Key {
                name: name.to_owned(),
                columns,
                kind: if kind == "p" {
                    RowKeyKind::Primary
                } else {
                    RowKeyKind::Unique
                },
            }),
            "f" => {
                let (Ok(target_namespace), Ok(target_relation), Ok(confkey), Some(target)) = (
                    row.try_get::<_, String>(3),
                    row.try_get::<_, String>(4),
                    row.try_get::<_, &str>(5),
                    relation_oid(row, 7),
                ) else {
                    continue;
                };
                let Some(ids) = constraint_ids(confkey) else {
                    continue;
                };
                foreign.push((
                    ForeignKey {
                        name: name.to_owned(),
                        columns,
                        target_namespace,
                        target_relation,
                        target_columns: Vec::new(),
                    },
                    target,
                    ids,
                ));
            }
            _ => {}
        }
    }
    let target_ids = foreign
        .iter()
        .flat_map(|(_, table, ids)| ids.iter().map(move |&number| (*table, number)))
        .collect();
    let referenced = attribute_names(client, target_ids).await?;
    let foreign = foreign
        .into_iter()
        .filter_map(|(mut key, table, ids)| {
            key.target_columns = constraint_columns(table, &ids, &referenced)?;
            Some(key)
        })
        .collect();
    Ok((keys, foreign))
}

type AttributeNames = HashMap<(u32, i16), String>;

pub(super) async fn incoming_references(
    client: &Client,
    namespace: &str,
    relation: &str,
) -> Result<Vec<Reference>, String> {
    let rows = query(client, "SELECT k.conname::varchar, sn.nspname::varchar, sc.relname::varchar,
        k.conkey::varchar, k.confkey::varchar, sc.oid::varchar, tc.oid::varchar
        FROM pg_catalog.pg_constraint k
        JOIN pg_catalog.pg_class tc ON tc.oid = k.confrelid
        JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
        JOIN pg_catalog.pg_class sc ON sc.oid = k.conrelid
        JOIN pg_catalog.pg_namespace sn ON sn.oid = sc.relnamespace
        WHERE tn.nspname = $1 AND tc.relname = $2 AND k.contype = 'f'
          AND has_table_privilege(quote_ident(sn.nspname::varchar) || '.' || quote_ident(sc.relname::varchar), 'select')
        ORDER BY sn.nspname, sc.relname, k.conname LIMIT 200",
        &[&namespace, &relation]).await?;
    let entries: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            Some((
                row,
                relation_oid(row, 5)?,
                relation_oid(row, 6)?,
                constraint_ids(row.try_get::<_, &str>(3).ok()?)?,
                constraint_ids(row.try_get::<_, &str>(4).ok()?)?,
            ))
        })
        .collect();
    let attributes = attribute_names(
        client,
        entries
            .iter()
            .flat_map(|(_, source, target, from, to)| {
                from.iter()
                    .map(|number| (*source, *number))
                    .chain(to.iter().map(|number| (*target, *number)))
            })
            .collect(),
    )
    .await?;
    Ok(entries
        .into_iter()
        .filter_map(|(row, source, target, from, to)| {
            let columns = constraint_columns(source, &from, &attributes)?;
            let target_columns = constraint_columns(target, &to, &attributes)?;
            Some(Reference {
                name: row.try_get(0).ok()?,
                source_namespace: row.try_get(1).ok()?,
                source_relation: row.try_get(2).ok()?,
                columns,
                target_columns,
            })
        })
        .collect())
}

fn relation_oid(row: &Row, index: usize) -> Option<u32> {
    row.try_get::<_, &str>(index).ok()?.parse().ok()
}

async fn attribute_names(
    client: &Client,
    requested: BTreeSet<(u32, i16)>,
) -> Result<AttributeNames, String> {
    let requested: Vec<_> = requested.into_iter().collect();
    let mut names = HashMap::new();
    // Redshift does not support PostgreSQL array expansion in these queries.
    // Bind only the distinct key attributes and bound each batch by pair count.
    for batch in requested.chunks(256) {
        let mut params: Vec<&(dyn ToSql + Sync)> = Vec::new();
        let mut predicates = Vec::new();
        for attributes in batch.chunk_by(|first, second| first.0 == second.0) {
            params.push(&attributes[0].0);
            let relation = params.len();
            let attnums = attributes
                .iter()
                .map(|(_, number)| {
                    params.push(number);
                    format!("${}", params.len())
                })
                .collect::<Vec<_>>();
            predicates.push(format!(
                "(a.attrelid = ${relation} AND a.attnum IN ({}))",
                attnums.join(",")
            ));
        }
        let sql = format!(
            "SELECT a.attrelid::varchar, a.attnum::smallint, a.attname::varchar
            FROM pg_catalog.pg_attribute a WHERE a.attnum > 0 AND NOT a.attisdropped AND ({})",
            predicates.join(" OR ")
        );
        for row in query(client, &sql, &params).await? {
            let table = relation_oid(&row, 0).ok_or("Redshift did not return a relation ID.")?;
            names.insert(
                (table, row.try_get(1).map_err(error)?),
                row.try_get(2).map_err(error)?,
            );
        }
    }
    Ok(names)
}

fn constraint_ids(raw: &str) -> Option<Vec<i16>> {
    let ids = raw
        .trim_matches(['{', '}'])
        .split(|ch: char| ch == ',' || ch.is_whitespace())
        .filter(|s| !s.is_empty())
        .map(|s| s.parse().ok())
        .collect::<Option<Vec<_>>>()?;
    (!ids.is_empty()).then_some(ids)
}

fn constraint_columns(table: u32, ids: &[i16], names: &AttributeNames) -> Option<Vec<String>> {
    ids.iter()
        .map(|&number| names.get(&(table, number)).cloned())
        .collect()
}

fn file_format(raw: &str) -> Option<&'static str> {
    let raw = raw.to_ascii_lowercase();
    [
        ("parquet", "PARQUET"),
        ("orc", "ORC"),
        ("avro", "AVRO"),
        ("textinputformat", "TEXTFILE"),
        ("sequencefile", "SEQUENCEFILE"),
        ("rcfile", "RCFILE"),
    ]
    .into_iter()
    .find_map(|(token, sql)| raw.contains(token).then_some(sql))
}

pub(super) async fn search(
    catalog: &mut PostgresCatalog,
    term: &str,
    databases: &[String],
    relations_only: bool,
) -> Result<MetadataSearchResult, String> {
    let mut wanted = Vec::new();
    for name in databases {
        if !wanted.contains(name) && wanted.len() < 8 {
            wanted.push(name.clone());
        }
    }
    if wanted.is_empty() {
        wanted.push(catalog.draft.database.clone());
    }
    let mut hits = Vec::new();
    let mut scope = Vec::new();
    let mut failures = Vec::new();
    let mut database_failures = Vec::new();
    let mut truncated = false;
    let pattern = like_pattern(term);
    for database in wanted {
        let client = match catalog.client(Some(&database)).await {
            Ok(client) => client,
            Err(message) => {
                database_failures.push(MetadataSearchFailure {
                    database: Some(database),
                    group: "database".into(),
                    message,
                });
                continue;
            }
        };
        let sql = if relations_only {
            "SELECT schema_name::varchar, table_name::varchar, NULL::varchar, COALESCE(table_type::varchar, 'TABLE')
             FROM svv_all_tables
             WHERE database_name = current_database()
               AND schema_name NOT IN ('pg_catalog','information_schema','pg_internal','catalog_history')
               AND schema_name NOT LIKE 'pg\\_toast%' AND schema_name NOT LIKE 'pg\\_temp%'
               AND table_name ILIKE $1
             ORDER BY 1,2 LIMIT 201"
        } else {
            "SELECT schema_name::varchar, table_name::varchar, NULL::varchar, COALESCE(table_type::varchar, 'TABLE')
             FROM svv_all_tables
             WHERE database_name = current_database()
               AND schema_name NOT IN ('pg_catalog','information_schema','pg_internal','catalog_history')
               AND schema_name NOT LIKE 'pg\\_toast%' AND schema_name NOT LIKE 'pg\\_temp%'
               AND table_name ILIKE $1
             UNION ALL
             SELECT schema_name::varchar, table_name::varchar, column_name::varchar, 'COLUMN'::varchar
             FROM svv_all_columns
             WHERE database_name = current_database()
               AND schema_name NOT IN ('pg_catalog','information_schema','pg_internal','catalog_history')
               AND schema_name NOT LIKE 'pg\\_toast%' AND schema_name NOT LIKE 'pg\\_temp%'
               AND column_name ILIKE $1
             ORDER BY 1,2,3 LIMIT 201"
        };
        scope.push(database.clone());
        match query(client, sql, &[&pattern]).await {
            Ok(rows) => {
                for row in rows {
                    if hits.len() >= MAX_SEARCH_HITS {
                        truncated = true;
                        break;
                    }
                    let column: Option<String> = row.get(2);
                    let kind = if column.is_some() {
                        MetadataKind::Column
                    } else {
                        relation_kind(row.get(3))
                    };
                    hits.push(MetadataSearchHit::new(
                        Some(database.clone()),
                        row.get(0),
                        row.get(1),
                        column,
                        kind,
                    ));
                }
            }
            Err(message) => failures.push(MetadataSearchFailure {
                database: Some(database),
                group: "relations".into(),
                message,
            }),
        }
        if truncated {
            break;
        }
    }
    search_result(hits, truncated, scope, failures, database_failures)
}

fn relation_target<'a>(
    catalog: &PostgresCatalog,
    id: &'a NodeId,
) -> Result<(String, &'a str, &'a str), String> {
    let NodeId::Relation {
        database,
        namespace,
        relation,
    } = id
    else {
        return Err("Choose a Redshift table or view.".into());
    };
    Ok((
        database
            .clone()
            .unwrap_or_else(|| catalog.draft.database.clone()),
        namespace,
        relation,
    ))
}

fn redshift_literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

fn fallback_ddl(qualified: &str, info: &RelationInfo) -> Result<String, String> {
    let storage = info
        .redshift
        .as_ref()
        .ok_or("Redshift table storage metadata is unavailable.")?;
    let mut columns = Vec::new();
    let mut partition_columns = Vec::new();
    for column in &info.columns {
        if storage.external && column.data_type == "unknown" {
            return Err(format!(
                "Redshift did not return the type of column {}. Cannot reconstruct the external table definition.",
                ident(&column.name)
            ));
        }
        let mut entry = format!("{} {}", ident(&column.name), column.data_type);
        if storage.external {
            if storage.partition_columns.contains(&column.name) {
                partition_columns.push(entry);
                continue;
            }
        } else {
            if column.not_null {
                entry.push_str(" NOT NULL");
            }
            if let Some(encoding) = &column.encoding {
                entry.push_str(&format!(" ENCODE {encoding}"));
            }
        }
        columns.push(entry);
    }
    if columns.is_empty() {
        return Err(
            "Redshift did not return the columns required to reconstruct this table.".into(),
        );
    }
    if storage.external {
        let format = storage
            .external_format
            .as_deref()
            .and_then(|format| match format {
                "PARQUET" | "ORC" | "AVRO" | "TEXTFILE" | "SEQUENCEFILE" | "RCFILE" => Some(format),
                _ => None,
            })
            .ok_or("Redshift did not return a supported external table format.")?;
        let location = storage
            .external_location
            .as_deref()
            .filter(|location| location.starts_with("s3://"))
            .ok_or("Redshift did not return the external table's S3 location.")?;
        let partition = if partition_columns.is_empty() {
            String::new()
        } else {
            format!("\nPARTITIONED BY ({})", partition_columns.join(", "))
        };
        return Ok(format!("-- Reconstructed from Redshift catalog metadata. Review storage and SerDe settings.\nCREATE EXTERNAL TABLE {qualified} (\n    {}\n){partition}\nSTORED AS {format}\nLOCATION {};", columns.join(",\n    "), redshift_literal(location)));
    }
    let key_columns = |columns: &[String]| {
        columns
            .iter()
            .map(|name| ident(name))
            .collect::<Vec<_>>()
            .join(", ")
    };
    for key in &info.keys {
        let keyword = if key.kind == RowKeyKind::Primary {
            "PRIMARY KEY"
        } else {
            "UNIQUE"
        };
        columns.push(format!(
            "CONSTRAINT {} {keyword} ({})",
            ident(&key.name),
            key_columns(&key.columns)
        ));
    }
    for key in &info.foreign_keys {
        columns.push(format!(
            "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}.{} ({})",
            ident(&key.name),
            key_columns(&key.columns),
            ident(&key.target_namespace),
            ident(&key.target_relation),
            key_columns(&key.target_columns)
        ));
    }
    let mut sql = format!("-- Reconstructed from Redshift catalog metadata. Review defaults and identity settings.\nCREATE TABLE {qualified} (\n    {}\n)", columns.join(",\n    "));
    let mode = storage.dist_style.as_str();
    if mode.starts_with("AUTO") {
        sql.push_str(" DISTSTYLE AUTO");
    } else if matches!(mode, "EVEN" | "ALL" | "KEY") {
        sql.push_str(&format!(" DISTSTYLE {mode}"));
    }
    if mode == "KEY" {
        if let Some(key) = &storage.dist_key {
            sql.push_str(&format!(" DISTKEY ({})", ident(key)));
        }
    }
    if !storage.sort_keys.is_empty() {
        let mode = if storage.sort_style.as_deref() == Some("INTERLEAVED") {
            "INTERLEAVED"
        } else {
            "COMPOUND"
        };
        sql.push_str(&format!(
            " {mode} SORTKEY ({})",
            key_columns(&storage.sort_keys)
        ));
    }
    sql.push(';');
    Ok(sql)
}

fn view_ddl(kind: MetadataKind, target: &str, body: &str) -> String {
    let first_word = body.split_ascii_whitespace().next().unwrap_or_default();
    if !matches!(kind, MetadataKind::View | MetadataKind::MaterializedView)
        || first_word.eq_ignore_ascii_case("CREATE")
    {
        return body.to_owned();
    }
    let keyword = if kind == MetadataKind::MaterializedView {
        "MATERIALIZED VIEW"
    } else {
        "VIEW"
    };
    format!("CREATE {keyword} {target} AS\n{body}")
}

pub(super) async fn definition(
    catalog: &mut PostgresCatalog,
    id: &NodeId,
) -> Result<ObjectSql, String> {
    let (database, namespace, name) = relation_target(catalog, id)?;
    let client = catalog.client(Some(&database)).await?;
    let kind = kind(client, &database, namespace, name).await?;
    let qualified = format!("{}.{}", ident(namespace), ident(name));
    let verb = match kind {
        MetadataKind::View | MetadataKind::MaterializedView => "SHOW VIEW",
        MetadataKind::ExternalTable => "SHOW EXTERNAL TABLE",
        _ => "SHOW TABLE",
    };
    let definition = show(client, &format!("{verb} {qualified}")).await;
    let sql = match definition {
        Ok(rows)
            if rows
                .iter()
                .any(|row| row.get(0).is_some_and(|s| !s.trim().is_empty())) =>
        {
            let body = rows
                .iter()
                .filter_map(|row| row.get(0))
                .collect::<Vec<_>>()
                .join("\n");
            view_ddl(kind, &qualified, &body)
        }
        _ if kind == MetadataKind::View => {
            let rows = query(
                client,
                "SELECT definition::varchar FROM pg_views WHERE schemaname = $1 AND viewname = $2",
                &[&namespace, &name],
            )
            .await?;
            let body = rows
                .first()
                .and_then(|row| row.get::<_, Option<&str>>(0))
                .ok_or("Redshift did not return this view definition.")?;
            view_ddl(kind, &qualified, body)
        }
        _ if matches!(kind, MetadataKind::Table | MetadataKind::ExternalTable) => fallback_ddl(
            &qualified,
            &read_relation(client, &database, namespace, name, false).await?,
        )?,
        _ => {
            return Err(
                "Redshift did not return a complete DDL definition for this relation.".into(),
            )
        }
    };
    Ok(ObjectSql {
        sql,
        title: format!("{name} DDL"),
        database,
    })
}

pub(super) async fn action(
    catalog: &mut PostgresCatalog,
    id: &NodeId,
    action: ObjectAction,
    create_kind: Option<MetadataKind>,
) -> Result<ObjectSql, String> {
    match action {
        ObjectAction::Create => create(id, create_kind, &catalog.draft.database),
        ObjectAction::Drop => {
            let (database, namespace, name) = relation_target(catalog, id)?;
            let client = catalog.client(Some(&database)).await?;
            let kind = kind(client, &database, namespace, name).await?;
            let what = match kind {
                MetadataKind::View => "VIEW",
                MetadataKind::MaterializedView => "MATERIALIZED VIEW",
                _ => "TABLE",
            };
            Ok(ObjectSql {
                sql: format!("DROP {what} {}.{};", ident(namespace), ident(name)),
                title: format!("Drop {name}"),
                database,
            })
        }
        ObjectAction::Edit => {
            Err("Editing an object definition is unavailable for Redshift.".into())
        }
    }
}

pub(super) fn create(
    id: &NodeId,
    kind: Option<MetadataKind>,
    default_database: &str,
) -> Result<ObjectSql, String> {
    let NodeId::Namespace {
        database,
        namespace,
    } = id
    else {
        return Err("Choose a schema for the new Redshift object.".into());
    };
    let namespace = ident(namespace);
    let (title, sql) = match kind {
        Some(MetadataKind::Table) => ("New table", format!("CREATE TABLE {namespace}.new_table (\n    id bigint NOT NULL\n) DISTSTYLE AUTO SORTKEY (id);")),
        Some(MetadataKind::View) => ("New View", format!("CREATE VIEW {namespace}.new_view AS\nSELECT 1 AS id\nWITH NO SCHEMA BINDING;")),
        Some(MetadataKind::MaterializedView) => ("New Materialized View", format!("CREATE MATERIALIZED VIEW {namespace}.new_view AS\nSELECT 1 AS id;")),
        Some(MetadataKind::ExternalTable) => ("New External Table", format!("CREATE EXTERNAL TABLE {namespace}.new_table (id bigint)\nSTORED AS PARQUET\nLOCATION 's3://bucket/prefix/';")),
        _ => return Err("Choose a table or view to create.".into()),
    };
    Ok(ObjectSql {
        sql,
        title: title.into(),
        database: database
            .clone()
            .unwrap_or_else(|| default_database.to_owned()),
    })
}

pub(super) async fn active_queries(client: &Client) -> Result<Vec<ActiveQuery>, String> {
    let sql = "SELECT q.session_id::varchar, q.start_time::varchar,
        COALESCE(NULLIF(TRIM(u.usename::varchar), ''), q.user_id::varchar),
        COALESCE(q.database_name,'')::varchar, GREATEST(q.elapsed_time, 0)::bigint / 1000,
        LEFT(COALESCE(q.query_text,''), 4096)::varchar
        FROM sys_query_history q LEFT JOIN pg_catalog.pg_user u ON u.usesysid = q.user_id
        WHERE q.status = 'running' AND q.session_id <> pg_backend_pid() ORDER BY q.start_time LIMIT 200";
    let rows = match query(client, sql, &[]).await {
        Ok(rows) => rows,
        Err(_) => query(client, "SELECT COALESCE(pid::varchar, ''), COALESCE(starttime::varchar, ''), COALESCE(user_name::varchar, ''), COALESCE(db_name::varchar, ''),
            COALESCE(DATEDIFF(millisecond, starttime, GETDATE())::bigint, 0), LEFT(COALESCE(query, ''),4096)::varchar
            FROM stv_recents WHERE status = 'Running' AND pid <> pg_backend_pid() ORDER BY starttime LIMIT 200", &[]).await?,
    };
    tokio::task::spawn_blocking(move || {
        rows.into_iter()
            .map(|row| {
                let field = |index: usize| row.try_get::<_, &str>(index).unwrap_or_default();
                ActiveQuery {
                    id: field(0).to_owned(),
                    started_at: field(1).to_owned(),
                    user: field(2).trim().to_owned(),
                    database: field(3).trim().to_owned(),
                    elapsed_ms: row.try_get::<_, i64>(4).unwrap_or_default().max(0) as u64,
                    application: String::new(),
                    client: String::new(),
                    client_port: 0,
                    query: crate::queries::redact::for_history(field(5), &Engine::Redshift),
                }
            })
            .collect()
    })
    .await
    .map_err(|_| "Could not prepare the Redshift query monitor results.".into())
}

pub(super) async fn cancel(
    client: &Client,
    id: &str,
    started_at: &str,
    user: &str,
) -> Result<bool, String> {
    let pid = id
        .parse::<i32>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or("Invalid Redshift process ID.")?;
    if !active_queries(client)
        .await?
        .iter()
        .any(|q| q.id == id && q.started_at == started_at && q.user == user)
    {
        return Ok(false);
    }
    show(client, &format!("CANCEL {pid}")).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listed_views_use_the_show_subtype_and_catalog_fallback() {
        assert_eq!(
            listed_kind("VIEW", Some("MATERIALIZED VIEW"), false),
            MetadataKind::MaterializedView
        );
        assert_eq!(
            listed_kind("VIEW", None, true),
            MetadataKind::MaterializedView
        );
        assert_eq!(
            listed_kind("VIEW", Some("LATE BINDING VIEW"), false),
            MetadataKind::View
        );
        assert_eq!(
            listed_kind("EXTERNAL TABLE", Some("ICEBERG MATERIALIZED VIEW"), false),
            MetadataKind::ExternalTable
        );
    }

    #[test]
    fn tree_storage_displays_distribution_and_ordered_sort_columns() {
        let mut keys = StorageKeys {
            dist: Some("user_id".into()),
            sort: vec!["created_at".into(), "region".into()],
            interleaved: false,
        };
        assert_eq!(
            keys.detail("KEY"),
            "DIST(KEY: user_id) · SORT(created_at, region)"
        );
        keys.dist = None;
        keys.interleaved = true;
        assert_eq!(
            keys.detail("ALL"),
            "DIST(ALL) · SORT(INTERLEAVED: created_at, region)"
        );
        assert_eq!(StorageKeys::default().detail("AUTO"), "DIST(AUTO)");
        assert_eq!(StorageKeys::default().detail(""), "");
    }

    #[test]
    fn redshift_storage_codes_and_constraint_orders() {
        assert_eq!(
            [0, 1, 8, 9, 10, 11, 12].map(dist_style),
            [
                "EVEN",
                "KEY",
                "ALL",
                "AUTO(ALL)",
                "AUTO(EVEN)",
                "AUTO(KEY)",
                "AUTO"
            ]
        );
        let columns = [
            ((10, 1), "a".to_owned()),
            ((10, 3), "b".to_owned()),
            ((11, 2), "other".to_owned()),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            constraint_columns(10, &constraint_ids("{3,1}").unwrap(), &columns).unwrap(),
            ["b", "a"]
        );
        assert!(constraint_columns(10, &constraint_ids("1 2").unwrap(), &columns).is_none());
        assert_eq!(relation_kind("EXTERNAL TABLE"), MetadataKind::ExternalTable);
    }
}
