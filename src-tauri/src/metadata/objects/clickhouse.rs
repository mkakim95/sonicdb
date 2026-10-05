//! ClickHouse object listings, origin-aware definitions and SQL actions.
//! Whether an object is SQL-managed decides what it may offer: a function,
//! user, role or dictionary defined in the server configuration is shown with
//! its origin and has no Edit or Drop. Definitions are read with secret
//! display switched off for that request, and a hidden value is never copied
//! back as though it were a real credential.

use super::{
    quote_clickhouse_literal, quote_identifier, ObjectAction, ObjectCapabilities, ObjectGroup,
    ObjectIdentity, ObjectScope, ObjectSql, ScopeShape,
};
use crate::connections::model::Engine;
use crate::metadata::clickhouse::{relation_kind, text, ClickHouseCatalog};
use crate::metadata::model::{
    identifier, Expansion, MetadataKind, MetadataNode, NodeId, MAX_CHILDREN,
};

/// Added to a definition-read request only. The editor's sessions and the
/// server's own configuration are untouched.
pub const HIDE_SECRETS: (&str, &str) = ("format_display_secrets_in_show_and_select", "0");

pub const FEATURES_SQL: &str = "SELECT `table`, name FROM system.columns \
WHERE database = 'system' AND ((`table` = 'functions' AND name = 'origin') \
OR (`table` = 'user_defined_functions' AND name = 'name')) \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const FUNCTIONS_SQL: &str = "SELECT name, toString(origin) FROM system.functions \
WHERE origin IN ('SQLUserDefined','ExecutableUserDefined') \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const USERS_SQL: &str = "SELECT e.name, e.storage, ifNull(d.type, ''), \
JSONExtractBool(ifNull(d.params, '{}'), 'readonly') FROM system.users AS e \
LEFT JOIN system.user_directories AS d ON e.storage = d.name \
ORDER BY e.name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const ROLES_SQL: &str = "SELECT e.name, e.storage, ifNull(d.type, ''), \
JSONExtractBool(ifNull(d.params, '{}'), 'readonly') FROM system.roles AS e \
LEFT JOIN system.user_directories AS d ON e.storage = d.name \
ORDER BY e.name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
/// The empty database selects configuration dictionaries in the server group;
/// a named database selects only the SQL dictionaries belonging to it.
pub const DICTIONARIES_SQL: &str =
    "SELECT name, toString(uuid), origin, type FROM system.dictionaries \
WHERE database = {database:String} \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RESOLVE_FUNCTION_SQL: &str = "SELECT toString(origin) FROM system.functions \
WHERE name = {name:String} AND origin IN ('SQLUserDefined','ExecutableUserDefined') \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RESOLVE_USER_SQL: &str = "SELECT e.storage, ifNull(d.type, ''), \
JSONExtractBool(ifNull(d.params, '{}'), 'readonly') FROM system.users AS e \
LEFT JOIN system.user_directories AS d ON e.storage = d.name \
WHERE e.name = {name:String} LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RESOLVE_ROLE_SQL: &str = "SELECT e.storage, ifNull(d.type, ''), \
JSONExtractBool(ifNull(d.params, '{}'), 'readonly') FROM system.roles AS e \
LEFT JOIN system.user_directories AS d ON e.storage = d.name \
WHERE e.name = {name:String} LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RESOLVE_DICTIONARY_SQL: &str = "SELECT toString(uuid), origin FROM system.dictionaries \
WHERE name = {name:String} AND database = {database:String} \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RESOLVE_RELATION_SQL: &str = "SELECT engine FROM system.tables \
WHERE database = {database:String} AND name = {name:String} \
AND (engine != 'Dictionary' OR startsWith(create_table_query, 'CREATE TABLE')) \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const FUNCTION_DEFINITION_SQL: &str = "SELECT create_query FROM system.functions \
WHERE name = {name:String} AND origin = 'SQLUserDefined' \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
/// Executable functions are defined in configuration. The command is left out:
/// it can hold paths and arguments that are not SonicDB's to display.
pub const EXECUTABLE_FUNCTION_SQL: &str = "SELECT toString(type), return_type, \
toString(argument_types), toString(argument_names) FROM system.user_defined_functions \
WHERE name = {name:String} LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const DICTIONARY_CATALOG_SQL: &str =
    "SELECT type, toString(`key.names`), toString(`key.types`), \
toString(`attribute.names`), toString(`attribute.types`), lifetime_min, lifetime_max, origin \
FROM system.dictionaries WHERE name = {name:String} AND database = {database:String} \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const RELATION_DEFINITION_SQL: &str = "SELECT create_table_query FROM system.tables \
WHERE database = {database:String} AND name = {name:String} \
AND (engine != 'Dictionary' OR startsWith(create_table_query, 'CREATE TABLE')) \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

/// Which optional catalog pieces this server has, probed once per connection
/// so a missing one disables only the group that needs it.
#[derive(Clone, Copy, Debug, Default)]
pub struct Features {
    pub function_origin: bool,
    pub executable_catalog: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Origin {
    Sql,
    /// SQL storage whose configuration currently prohibits mutations.
    ReadOnlySql(String),
    /// Defined outside SQL, with what names it (a file path or a storage).
    Configuration(String),
}

/// An object the server confirmed just now.
#[derive(Clone, Debug)]
pub struct ChObject {
    pub scope: ObjectScope,
    pub identity: ObjectIdentity,
    pub origin: Origin,
}

fn q(name: &str) -> String {
    quote_identifier(&Engine::ClickHouse, name)
}

fn qualified(scope: &ObjectScope, name: &str) -> Result<String, String> {
    let database = scope
        .database
        .as_deref()
        .ok_or_else(|| "The object has no database.".to_string())?;
    Ok(format!("{}.{}", q(database), q(name)))
}

/// A dictionary built with SQL carries its own UUID as its origin; a
/// configuration dictionary names the file that defines it.
pub fn dictionary_origin(uuid: &str, origin: &str) -> Origin {
    if origin == uuid {
        Origin::Sql
    } else {
        Origin::Configuration(origin.to_string())
    }
}

/// Classify the actual directory type, never its configurable name.
pub fn storage_origin(storage_type: &str) -> Origin {
    if matches!(storage_type, "local_directory" | "replicated") {
        Origin::Sql
    } else {
        Origin::Configuration(storage_type.to_string())
    }
}

fn access_origin(row: &[serde_json::Value], offset: usize) -> Result<Origin, String> {
    let storage = text(row, offset)?;
    let storage_type = text(row, offset + 1)?;
    let readonly = row
        .get(offset + 2)
        .and_then(serde_json::Value::as_u64)
        .ok_or("ClickHouse returned an unexpected catalog response.")?;
    if storage_origin(&storage_type) == Origin::Sql {
        Ok(if readonly == 0 {
            Origin::Sql
        } else {
            Origin::ReadOnlySql(storage)
        })
    } else {
        Ok(Origin::Configuration(storage))
    }
}

pub fn capabilities(object: &ChObject) -> ObjectCapabilities {
    let sql = object.origin == Origin::Sql;
    ObjectCapabilities {
        create_kinds: Vec::new(),
        show_ddl: true,
        edit_sql: sql,
        drop_sql: sql,
        design_table: false,
    }
}

fn managed(object: &ChObject) -> Result<(), String> {
    match &object.origin {
        Origin::Sql => Ok(()),
        Origin::ReadOnlySql(storage) => Err(format!("This object's access storage ({storage}) is read-only, so it cannot be edited or dropped with SQL.")),
        Origin::Configuration(origin) => Err(format!(
            "This object is defined in the server configuration ({origin}), so it cannot be edited or dropped with SQL."
        )),
    }
}

fn comment_lines(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .lines()
        .map(|line| {
            if line.is_empty() {
                "--".to_string()
            } else {
                format!("-- {line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A definition made only of comments, for objects SQL does not manage.
pub fn metadata_comment(title: &str, fields: &[(&str, &str)]) -> String {
    let mut out = comment_lines(&format!(
        "{title}. It is not SQL-managed, so SonicDB offers no Edit or Drop for it."
    ));
    out.push('\n');
    for (label, value) in fields {
        if !value.is_empty() {
            out.push_str(&comment_lines(&format!("{label}: {value}")));
            out.push('\n');
        }
    }
    out
}

fn template(header: &str, alternatives: &[String], definition: &str) -> String {
    let mut out = comment_lines(header);
    out.push('\n');
    for alternative in alternatives {
        out.push_str(&comment_lines(alternative));
        out.push('\n');
    }
    if !definition.trim().is_empty() {
        out.push_str("--\n-- Current definition:\n");
        out.push_str(&comment_lines(definition.trim_end()));
        out.push('\n');
    }
    out
}

const WRONG_SCOPE: &str = "This kind of object cannot be created here.";

pub fn create(scope: &ObjectScope, kind: MetadataKind) -> Result<String, String> {
    let shape = scope.shape().ok_or(WRONG_SCOPE)?;
    let needs = match kind {
        MetadataKind::Function | MetadataKind::User | MetadataKind::Role => ScopeShape::Server,
        MetadataKind::Dictionary
        | MetadataKind::Table
        | MetadataKind::View
        | MetadataKind::MaterializedView => ScopeShape::Database,
        _ => return Err(WRONG_SCOPE.into()),
    };
    if shape != needs {
        return Err(WRONG_SCOPE.into());
    }
    let name = |placeholder: &str| qualified(scope, placeholder);
    let database = scope.database.as_deref().unwrap_or_default();
    let database_comment = q(database)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\n-- ");
    Ok(match kind {
        MetadataKind::Function => format!(
            "-- Creates a SQL user-defined function. Replace the name, arguments and expression, then run this tab.\n\
CREATE FUNCTION {} AS (value) -> value + 1;\n",
            q("new_function")
        ),
        MetadataKind::User => format!(
            "-- Creates a user. Replace the placeholder password, and add HOST, GRANT or SETTINGS clauses as needed.\n\
CREATE USER {} IDENTIFIED WITH sha256_password BY 'replace_with_a_strong_password';\n",
            q("new_user")
        ),
        MetadataKind::Role => format!(
            "-- Creates a role. Give it privileges with GRANT statements.\nCREATE ROLE {};\n",
            q("new_role")
        ),
        MetadataKind::Dictionary => format!(
            "-- Creates a dictionary in {}. Replace the columns and name the source table.\n\
CREATE DICTIONARY {}\n(\n  id UInt64,\n  label String\n)\nPRIMARY KEY id\n\
SOURCE(CLICKHOUSE(DB {} TABLE 'source_table'))\nLAYOUT(FLAT())\nLIFETIME(0);\n",
            database_comment,
            name("new_dictionary")?,
            quote_clickhouse_literal(database)
        ),
        MetadataKind::Table => format!(
            "-- Creates a table in {}. Replace the columns and sorting key, then run this tab.\n\
CREATE TABLE {}\n(\n  id UInt64\n)\nENGINE = MergeTree\nORDER BY id;\n",
            database_comment,
            name("new_table")?
        ),
        MetadataKind::View => format!(
            "-- Creates a view in {}. Replace the query, then run this tab.\n\
CREATE VIEW {} AS\nSELECT 1 AS value;\n",
            database_comment,
            name("new_view")?
        ),
        _ => format!(
            "-- Creates a materialized view in {}. Replace the engine and query, then run this tab.\n\
CREATE MATERIALIZED VIEW {}\nENGINE = MergeTree\nORDER BY tuple()\nAS SELECT 1 AS value;\n",
            database_comment,
            name("new_materialized_view")?
        ),
    })
}

pub fn drop_sql(object: &ChObject) -> Result<String, String> {
    managed(object)?;
    let name = &object.identity.name;
    let statement = match object.identity.kind {
        MetadataKind::Function => format!("DROP FUNCTION {};", q(name)),
        MetadataKind::User => format!("DROP USER {};", q(name)),
        MetadataKind::Role => format!("DROP ROLE {};", q(name)),
        MetadataKind::Dictionary => format!("DROP DICTIONARY {};", qualified(&object.scope, name)?),
        MetadataKind::Table => format!("DROP TABLE {};", qualified(&object.scope, name)?),
        MetadataKind::View | MetadataKind::MaterializedView => {
            format!("DROP VIEW {};", qualified(&object.scope, name)?)
        }
        _ => return Err("This kind of object cannot be dropped here.".into()),
    };
    Ok(format!("{statement}\n"))
}

/// Replace a leading keyword phrase, or fail rather than emit a statement the
/// definition does not support.
fn replace_prefix(definition: &str, from: &str, to: &str) -> Result<String, String> {
    definition
        .trim_start()
        .strip_prefix(from)
        .map(|rest| format!("{to}{rest}"))
        .ok_or_else(|| format!("The definition could not be read as a {from} statement."))
}

pub fn edit(object: &ChObject, definition: &str) -> Result<String, String> {
    managed(object)?;
    let name = &object.identity.name;
    let finish = |statement: String| {
        let statement = statement.trim_end().trim_end_matches(';').to_string();
        format!("{statement};\n")
    };
    Ok(match object.identity.kind {
        MetadataKind::Function => format!(
            "-- Edit the function below and run it to replace it.\n{}",
            finish(replace_prefix(
                definition,
                "CREATE FUNCTION",
                "CREATE OR REPLACE FUNCTION"
            )?)
        ),
        MetadataKind::View => format!(
            "-- Edit the query below and run it to replace the view.\n{}",
            finish(replace_prefix(
                definition,
                "CREATE VIEW",
                "CREATE OR REPLACE VIEW"
            )?)
        ),
        MetadataKind::Dictionary => {
            let replaced = replace_prefix(
                definition,
                "CREATE DICTIONARY",
                "CREATE OR REPLACE DICTIONARY",
            )?;
            let hidden = replaced.contains("[HIDDEN]");
            let statement = finish(replaced.replace("'[HIDDEN]'", "'REPLACE_WITH_SECRET'"));
            let note = if hidden {
                "-- The server hides credentials in definitions. Replace each 'REPLACE_WITH_SECRET' with the real value before running.\n"
            } else {
                ""
            };
            format!("-- Edit the dictionary below and run it to replace it.\n{note}{statement}")
        }
        MetadataKind::User => {
            let user = q(name);
            template(
                "Credentials are never shown, so a user cannot be replaced from its definition.\nUncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER USER {user} IDENTIFIED WITH sha256_password BY 'replace_with_a_strong_password';"),
                    format!("ALTER USER {user} HOST ANY;"),
                    format!("ALTER USER {user} DEFAULT ROLE {};", q("role_name")),
                    format!("GRANT {} TO {user};", q("role_name")),
                    format!("REVOKE {} FROM {user};", q("role_name")),
                    format!("ALTER USER {user} RENAME TO {};", q("new_name")),
                ],
                definition,
            )
        }
        MetadataKind::Role => {
            let role = q(name);
            template(
                "Uncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER ROLE {role} RENAME TO {};", q("new_name")),
                    format!("ALTER ROLE {role} SETTINGS max_memory_usage = 10000000000;"),
                    format!("GRANT SELECT ON {}.* TO {role};", q("database_name")),
                ],
                definition,
            )
        }
        MetadataKind::MaterializedView => {
            let view = qualified(&object.scope, name)?;
            template(
                "Uncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER TABLE {view} MODIFY QUERY SELECT 1 AS value;"),
                    format!(
                        "RENAME TABLE {view} TO {};",
                        qualified(&object.scope, "new_name")?
                    ),
                ],
                definition,
            )
        }
        MetadataKind::Table => {
            let table = qualified(&object.scope, name)?;
            template(
                "Uncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER TABLE {table} ADD COLUMN {} UInt64;", q("new_column")),
                    format!(
                        "ALTER TABLE {table} MODIFY COLUMN {} String;",
                        q("column_name")
                    ),
                    format!(
                        "ALTER TABLE {table} RENAME COLUMN {} TO {};",
                        q("old_column"),
                        q("new_column")
                    ),
                    format!(
                        "RENAME TABLE {table} TO {};",
                        qualified(&object.scope, "new_name")?
                    ),
                ],
                definition,
            )
        }
        _ => return Err("This kind of object cannot be edited here.".into()),
    })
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
            create_kinds: if group == ObjectGroup::Dictionaries
                && scope.shape() == Some(ScopeShape::Server)
            {
                Vec::new()
            } else {
                group.kinds().to_vec()
            },
            show_ddl: false,
            edit_sql: false,
            drop_sql: false,
            design_table: false,
        }),
    }
}

/// Lazy server groups include configuration dictionaries; each database has
/// its own SQL dictionaries group. They run no query.
pub fn groups(expansion: &Expansion) -> Vec<MetadataNode> {
    match expansion {
        Expansion::Databases => [
            ObjectGroup::Functions,
            ObjectGroup::Users,
            ObjectGroup::Roles,
            ObjectGroup::Dictionaries,
        ]
        .into_iter()
        .map(|group| group_node(&ObjectScope::server(), group))
        .collect(),
        Expansion::Relations {
            database: None,
            namespace,
        } => vec![group_node(
            &ObjectScope::database(namespace),
            ObjectGroup::Dictionaries,
        )],
        _ => Vec::new(),
    }
}

/// What a relation's menu may offer on ClickHouse.
/// What a relation's menu may offer on ClickHouse. The designer handles the
/// MergeTree family, whose ALTER supports every change it can generate.
pub fn relation_capabilities(engine: &str) -> ObjectCapabilities {
    ObjectCapabilities {
        create_kinds: Vec::new(),
        show_ddl: true,
        edit_sql: true,
        drop_sql: true,
        design_table: engine.ends_with("MergeTree"),
    }
}

/// The owning scope and kind a Create request means.
pub fn create_target(
    id: &NodeId,
    create_kind: Option<MetadataKind>,
) -> Result<(ObjectScope, MetadataKind), String> {
    let choose = |allowed: &[MetadataKind]| -> Result<MetadataKind, String> {
        match (create_kind, allowed) {
            (Some(kind), allowed) if allowed.contains(&kind) => Ok(kind),
            (None, [only]) => Ok(*only),
            _ => Err("Choose what to create from this location.".into()),
        }
    };
    match id {
        NodeId::ObjectGroup { scope, group } => {
            group.validate(scope)?;
            if *group == ObjectGroup::Dictionaries && scope.shape() == Some(ScopeShape::Server) {
                return Err("Configuration dictionaries cannot be created with SQL.".into());
            }
            Ok((scope.clone(), choose(group.kinds())?))
        }
        NodeId::Database { database } => Ok((
            ObjectScope::database(database),
            choose(&[
                MetadataKind::Table,
                MetadataKind::View,
                MetadataKind::MaterializedView,
            ])?,
        )),
        _ => Err("Nothing can be created here.".into()),
    }
}

fn json_list(value: &str) -> String {
    value.trim_matches(['[', ']']).replace('\'', "")
}

impl ClickHouseCatalog {
    pub(in crate::metadata) async fn children_with_groups(
        &self,
        expansion: &Expansion,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        let (nodes, truncated) = self.children(expansion).await?;
        let mut grouped = groups(expansion);
        grouped.extend(nodes);
        Ok((grouped, truncated))
    }

    async fn probe_features(&self) -> Result<Features, String> {
        self.features
            .get_or_try_init(|| async {
                let rows = self.rows(FEATURES_SQL, &[], 16).await?;
                let mut features = Features::default();
                for row in &rows {
                    match (text(row, 0)?.as_str(), text(row, 1)?.as_str()) {
                        ("functions", "origin") => features.function_origin = true,
                        ("user_defined_functions", "name") => features.executable_catalog = true,
                        _ => {}
                    }
                }
                Ok::<_, String>(features)
            })
            .await
            .copied()
    }

    /// One group's members, each carrying the capabilities its origin allows.
    pub(in crate::metadata) async fn object_children(
        &self,
        scope: &ObjectScope,
        group: ObjectGroup,
    ) -> Result<(Vec<MetadataNode>, bool), String> {
        group.validate(scope)?;
        let valid_scope = match group {
            ObjectGroup::Functions | ObjectGroup::Users | ObjectGroup::Roles => {
                scope.shape() == Some(ScopeShape::Server)
            }
            ObjectGroup::Dictionaries => matches!(
                scope.shape(),
                Some(ScopeShape::Server | ScopeShape::Database)
            ),
            _ => false,
        };
        if !valid_scope {
            return Err("ClickHouse has no such object group in this scope.".into());
        }
        let limit = MAX_CHILDREN + 1;
        let rows = match group {
            ObjectGroup::Functions => {
                if !self.probe_features().await?.function_origin {
                    return Err(
                        "This ClickHouse server cannot tell which functions are user-defined."
                            .into(),
                    );
                }
                self.rows(FUNCTIONS_SQL, &[], limit).await?
            }
            ObjectGroup::Users => self.rows(USERS_SQL, &[], limit).await?,
            ObjectGroup::Roles => self.rows(ROLES_SQL, &[], limit).await?,
            ObjectGroup::Dictionaries => {
                let database = scope.database.clone().unwrap_or_default();
                self.rows(DICTIONARIES_SQL, &[("database", &database)], limit)
                    .await?
            }
            _ => return Err("ClickHouse has no such object group.".into()),
        };
        let truncated = rows.len() > MAX_CHILDREN;
        let mut nodes = Vec::with_capacity(rows.len().min(MAX_CHILDREN));
        for row in rows.into_iter().take(MAX_CHILDREN) {
            let name = text(&row, 0)?;
            identifier(&name)?;
            let (kind, origin, detail) = match group {
                ObjectGroup::Functions => {
                    let executable = text(&row, 1)? == "ExecutableUserDefined";
                    (
                        MetadataKind::Function,
                        if executable {
                            Origin::Configuration("executable function".into())
                        } else {
                            Origin::Sql
                        },
                        if executable { "executable" } else { "SQL" }.to_string(),
                    )
                }
                ObjectGroup::Users | ObjectGroup::Roles => {
                    let storage = text(&row, 1)?;
                    let origin = access_origin(&row, 1)?;
                    let detail = match &origin {
                        Origin::Sql => String::new(),
                        Origin::ReadOnlySql(_) => format!("read-only ({storage})"),
                        Origin::Configuration(_) => format!("configuration ({storage})"),
                    };
                    let kind = if group == ObjectGroup::Users {
                        MetadataKind::User
                    } else {
                        MetadataKind::Role
                    };
                    (kind, origin, detail)
                }
                _ => {
                    let origin = dictionary_origin(&text(&row, 1)?, &text(&row, 2)?);
                    let layout = text(&row, 3)?;
                    let detail = match &origin {
                        Origin::Sql | Origin::ReadOnlySql(_) => layout,
                        Origin::Configuration(_) => format!("configuration, {layout}"),
                    };
                    (MetadataKind::Dictionary, origin, detail)
                }
            };
            let identity = ObjectIdentity::new(kind, &name, None, scope)?;
            let object = ChObject {
                scope: scope.clone(),
                identity: identity.clone(),
                origin,
            };
            nodes.push(MetadataNode {
                id: NodeId::Object {
                    scope: scope.clone(),
                    identity,
                }
                .try_encode()?,
                kind,
                name,
                detail,
                expandable: false,
                primary_key: false,
                capabilities: Some(capabilities(&object)),
            });
        }
        Ok((nodes, truncated))
    }

    /// Resolve a node afresh, as the server sees it now.
    pub(in crate::metadata) async fn resolve(&self, id: &NodeId) -> Result<ChObject, String> {
        const GONE: &str = "The object no longer exists or cannot be read.";
        let single = |rows: Vec<Vec<serde_json::Value>>| -> Result<Vec<serde_json::Value>, String> {
            if rows.len() == 1 {
                Ok(rows.into_iter().next().unwrap_or_default())
            } else {
                Err(GONE.into())
            }
        };
        match id {
            NodeId::Object { scope, identity } => {
                identity.validate(scope)?;
                let valid_scope = match identity.kind {
                    MetadataKind::Function | MetadataKind::User | MetadataKind::Role => {
                        scope.shape() == Some(ScopeShape::Server)
                    }
                    MetadataKind::Dictionary => matches!(
                        scope.shape(),
                        Some(ScopeShape::Server | ScopeShape::Database)
                    ),
                    _ => false,
                };
                if !valid_scope {
                    return Err("ClickHouse has no such object kind in this scope.".into());
                }
                let name = identity.name.as_str();
                let origin = match identity.kind {
                    MetadataKind::Function => {
                        let row = single(
                            self.rows(RESOLVE_FUNCTION_SQL, &[("name", name)], 2)
                                .await?,
                        )?;
                        if text(&row, 0)? == "ExecutableUserDefined" {
                            Origin::Configuration("executable function".into())
                        } else {
                            Origin::Sql
                        }
                    }
                    MetadataKind::User | MetadataKind::Role => {
                        let sql = if identity.kind == MetadataKind::User {
                            RESOLVE_USER_SQL
                        } else {
                            RESOLVE_ROLE_SQL
                        };
                        let row = single(self.rows(sql, &[("name", name)], 2).await?)?;
                        access_origin(&row, 0)?
                    }
                    MetadataKind::Dictionary => {
                        let database = scope.database.clone().unwrap_or_default();
                        let rows = self
                            .rows(
                                RESOLVE_DICTIONARY_SQL,
                                &[("name", name), ("database", &database)],
                                2,
                            )
                            .await?;
                        let row = single(rows)?;
                        dictionary_origin(&text(&row, 0)?, &text(&row, 1)?)
                    }
                    _ => return Err("ClickHouse has no such object kind.".into()),
                };
                Ok(ChObject {
                    scope: scope.clone(),
                    identity: identity.clone(),
                    origin,
                })
            }
            NodeId::Relation {
                namespace,
                relation,
                ..
            } => {
                let row = single(
                    self.rows(
                        RESOLVE_RELATION_SQL,
                        &[("database", namespace), ("name", relation)],
                        2,
                    )
                    .await?,
                )?;
                let kind = relation_kind(&text(&row, 0)?);
                Ok(ChObject {
                    scope: ObjectScope::database(namespace),
                    identity: ObjectIdentity {
                        kind,
                        name: relation.clone(),
                        signature: None,
                    },
                    origin: Origin::Sql,
                })
            }
            _ => Err("This node has no definition to show.".into()),
        }
    }

    /// The server's definition with secrets hidden. A configuration object
    /// returns what is known about it as comments, never a replayable script.
    pub(in crate::metadata) async fn definition(
        &self,
        object: &ChObject,
    ) -> Result<String, String> {
        let name = object.identity.name.as_str();
        let scope_database = object.scope.database.clone().unwrap_or_default();
        let show = |what: String| async move {
            let rows = self
                .rows_with_settings(&what, &[], &[HIDE_SECRETS], 1)
                .await?;
            let row = rows
                .first()
                .ok_or("The object no longer exists or cannot be read.")?;
            text(row, 0)
        };
        match object.identity.kind {
            MetadataKind::Function => {
                if object.origin == Origin::Sql {
                    let rows = self
                        .rows(FUNCTION_DEFINITION_SQL, &[("name", name)], 1)
                        .await?;
                    let row = rows
                        .first()
                        .ok_or("The object no longer exists or cannot be read.")?;
                    return Ok(format!(
                        "{};\n",
                        text(row, 0)?.trim_end().trim_end_matches(';')
                    ));
                }
                let mut fields: Vec<(String, String)> = Vec::new();
                if self.probe_features().await?.executable_catalog {
                    if let Some(row) = self
                        .rows(EXECUTABLE_FUNCTION_SQL, &[("name", name)], 1)
                        .await?
                        .first()
                    {
                        fields.push(("Type".into(), text(row, 0)?));
                        fields.push(("Return type".into(), text(row, 1)?));
                        fields.push(("Argument types".into(), json_list(&text(row, 2)?)));
                        fields.push(("Argument names".into(), json_list(&text(row, 3)?)));
                    }
                }
                let fields: Vec<(&str, &str)> = fields
                    .iter()
                    .map(|(a, b)| (a.as_str(), b.as_str()))
                    .collect();
                Ok(metadata_comment(
                    &format!("Executable function {name}, defined in the server configuration"),
                    &fields,
                ))
            }
            MetadataKind::User | MetadataKind::Role => {
                if let Origin::Configuration(storage) = &object.origin {
                    return Ok(metadata_comment(
                        &format!(
                            "{} {name}, defined in the server configuration",
                            if object.identity.kind == MetadataKind::User {
                                "User"
                            } else {
                                "Role"
                            }
                        ),
                        &[("Storage", storage.as_str())],
                    ));
                }
                let keyword = if object.identity.kind == MetadataKind::User {
                    "USER"
                } else {
                    "ROLE"
                };
                let body = show(format!(
                    "SHOW CREATE {keyword} {} FORMAT JSONCompactEachRow",
                    q(name)
                ))
                .await?;
                Ok(format!(
                    "-- Credentials are never shown by the server, so this is not a complete restore script.\n{};\n",
                    body.trim_end().trim_end_matches(';')
                ))
            }
            MetadataKind::Dictionary => {
                if let Origin::Configuration(path) = &object.origin {
                    let rows = self
                        .rows(
                            DICTIONARY_CATALOG_SQL,
                            &[("name", name), ("database", &scope_database)],
                            1,
                        )
                        .await?;
                    let layout = rows
                        .first()
                        .map(|row| text(row, 0))
                        .transpose()?
                        .unwrap_or_default();
                    return Ok(metadata_comment(
                        &format!("Dictionary {name}, defined in a server configuration file"),
                        &[("File", path.as_str()), ("Layout", layout.as_str())],
                    ));
                }
                let target = qualified(&object.scope, name)?;
                match show(format!(
                    "SHOW CREATE DICTIONARY {target} FORMAT JSONCompactEachRow"
                ))
                .await
                {
                    Ok(body) => Ok(format!("{};\n", body.trim_end().trim_end_matches(';'))),
                    Err(_) => self.dictionary_template(name, &scope_database).await,
                }
            }
            _ => {
                let rows = self
                    .rows_with_settings(
                        RELATION_DEFINITION_SQL,
                        &[("database", &scope_database), ("name", name)],
                        &[HIDE_SECRETS],
                        1,
                    )
                    .await?;
                let row = rows
                    .first()
                    .ok_or("The object no longer exists or cannot be read.")?;
                Ok(format!(
                    "{};\n",
                    text(row, 0)?.trim_end().trim_end_matches(';')
                ))
            }
        }
    }

    /// A commented, source-less template for a dictionary whose definition
    /// could not be read with secrets hidden. It is never replayable SQL.
    async fn dictionary_template(&self, name: &str, database: &str) -> Result<String, String> {
        let rows = self
            .rows(
                DICTIONARY_CATALOG_SQL,
                &[("name", name), ("database", database)],
                1,
            )
            .await?;
        let row = rows
            .first()
            .ok_or("The object no longer exists or cannot be read.")?;
        let layout = text(row, 0)?;
        let keys = json_list(&text(row, 1)?);
        let attributes = json_list(&text(row, 3)?);
        let description = format!(
            "SonicDB could not read this dictionary's definition without risking its credentials.\n\
This template is incomplete: it omits SOURCE(...), which you must supply yourself.\n\
CREATE DICTIONARY {}.{} -- keys: {keys}; attributes: {attributes}\n\
LAYOUT({}())",
            q(database),
            q(name),
            layout.to_uppercase()
        );
        Ok(format!("{}\n", comment_lines(&description)))
    }

    /// The definition of one node as a tab's worth of SQL.
    pub(in crate::metadata) async fn object_definition(
        &self,
        id: &NodeId,
    ) -> Result<ObjectSql, String> {
        let object = self.resolve(id).await?;
        let sql = self.definition(&object).await?;
        Ok(ObjectSql {
            sql,
            title: format!("{} DDL", object.identity.name),
            database: object
                .scope
                .database
                .clone()
                .unwrap_or_else(|| self.default_database()),
        })
    }

    /// The Create, Edit or Drop script for one node. Nothing here runs it.
    pub(in crate::metadata) async fn object_sql(
        &self,
        id: &NodeId,
        action: ObjectAction,
        create_kind: Option<MetadataKind>,
    ) -> Result<ObjectSql, String> {
        let default_database = self.default_database();
        if action == ObjectAction::Create {
            return super::create_sql(&Engine::ClickHouse, id, create_kind, &default_database);
        }
        let object = self.resolve(id).await?;
        let sql = match action {
            ObjectAction::Drop => drop_sql(&object)?,
            _ => {
                managed(&object)?;
                let definition = self.definition(&object).await?;
                edit(&object, &definition)?
            }
        };
        Ok(ObjectSql {
            sql,
            title: super::postgres_actions::title(
                action,
                object.identity.kind,
                Some(&object.identity.name),
            ),
            database: object.scope.database.clone().unwrap_or(default_database),
        })
    }
}

#[cfg(test)]
#[path = "clickhouse_regression_tests.rs"]
mod regression_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connections::model::{example, ConnectionDraft, TlsMode};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    /// A server that answers each connection with the next canned response and
    /// reports the requests it saw.
    pub(super) async fn serve(
        responses: Vec<(&'static str, String)>,
    ) -> (ConnectionDraft, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut data = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    data.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&data).into_owned();
                    if let Some(head) = text.find("\r\n\r\n") {
                        let length: usize = text
                            .lines()
                            .find_map(|line| {
                                line.to_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|value| value.trim().to_string())
                            })
                            .and_then(|value| value.parse().ok())
                            .unwrap_or(0);
                        if data.len() >= head + 4 + length {
                            break;
                        }
                    }
                }
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                seen.push(String::from_utf8_lossy(&data).into_owned());
            }
            seen
        });
        let mut draft = example();
        draft.engine = Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = port;
        draft.tls_mode = TlsMode::Disable;
        (draft, task)
    }

    fn sql_object(kind: MetadataKind, name: &str) -> ChObject {
        let scope = if kind == MetadataKind::Dictionary {
            ObjectScope::database("shop")
        } else {
            ObjectScope::server()
        };
        ChObject {
            identity: ObjectIdentity {
                kind,
                name: name.into(),
                signature: None,
            },
            scope,
            origin: Origin::Sql,
        }
    }

    #[test]
    fn statements_are_fixed_text_that_never_read_a_credential_column() {
        for sql in [
            FEATURES_SQL,
            FUNCTIONS_SQL,
            USERS_SQL,
            ROLES_SQL,
            DICTIONARIES_SQL,
            RESOLVE_FUNCTION_SQL,
            RESOLVE_USER_SQL,
            RESOLVE_ROLE_SQL,
            RESOLVE_DICTIONARY_SQL,
            RESOLVE_RELATION_SQL,
            FUNCTION_DEFINITION_SQL,
            EXECUTABLE_FUNCTION_SQL,
            DICTIONARY_CATALOG_SQL,
            RELATION_DEFINITION_SQL,
        ] {
            assert!(sql.contains("LIMIT {limit:UInt32}"), "{sql}");
            assert!(sql.ends_with("FORMAT JSONCompactEachRow"), "{sql}");
            // The catalog columns that can carry credentials are never read.
            for forbidden in [" source", "auth_params", "password", "command"] {
                assert!(!sql.contains(forbidden), "{forbidden} in {sql}");
            }
        }
        assert_eq!(
            HIDE_SECRETS,
            ("format_display_secrets_in_show_and_select", "0")
        );
    }

    #[tokio::test]
    async fn a_definition_read_hides_secrets_for_that_request_only() {
        let (draft, server) = serve(vec![("200 OK", "[\"CREATE ROLE reader\"]\n".into())]).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let definition = catalog
            .definition(&sql_object(MetadataKind::Role, "reader"))
            .await
            .unwrap();
        assert!(definition.contains("CREATE ROLE reader;"));
        assert!(definition.starts_with("-- Credentials are never shown"));
        let requests = server.await.unwrap();
        assert!(requests[0].contains("format_display_secrets_in_show_and_select=0"));
        assert!(
            requests[0].contains("SHOW+CREATE+ROLE+%60reader%60")
                || requests[0].contains("SHOW CREATE ROLE `reader`")
        );
        // An ordinary listing does not carry the setting.
        let (draft, server) = serve(vec![(
            "200 OK",
            "[\"alice\",\"local_directory\",\"local_directory\",0]\n".into(),
        )])
        .await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        catalog
            .object_children(&ObjectScope::server(), ObjectGroup::Users)
            .await
            .unwrap();
        assert!(!server.await.unwrap()[0].contains("format_display_secrets"));
    }

    #[tokio::test]
    async fn a_denied_group_reports_its_own_error() {
        let (draft, server) = serve(vec![("403 Forbidden", String::new())]).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let error = catalog
            .object_children(&ObjectScope::server(), ObjectGroup::Users)
            .await
            .unwrap_err();
        assert!(error.contains("denied access"), "{error}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_server_without_function_origins_fails_only_the_functions_group() {
        // The probe finds no `origin` column, so no listing is attempted.
        let (draft, server) = serve(vec![("200 OK", String::new())]).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let error = catalog
            .object_children(&ObjectScope::server(), ObjectGroup::Functions)
            .await
            .unwrap_err();
        assert!(error.contains("cannot tell which functions"), "{error}");
        assert_eq!(server.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn an_invalid_response_is_an_explicit_error_not_an_empty_group() {
        let (draft, server) = serve(vec![("200 OK", "not json\n".into())]).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let error = catalog
            .object_children(&ObjectScope::server(), ObjectGroup::Roles)
            .await
            .unwrap_err();
        assert!(error.contains("unexpected catalog response"), "{error}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_dictionary_whose_definition_cannot_be_read_safely_gets_an_incomplete_comment_template(
    ) {
        let (draft, server) = serve(vec![
            ("500 Internal Server Error", String::new()),
            (
                "200 OK",
                "[\"Flat\",\"['id']\",\"['UInt64']\",\"['label']\",\"['String']\",0,0,\"x\"]\n"
                    .into(),
            ),
        ])
        .await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let text = catalog
            .definition(&sql_object(MetadataKind::Dictionary, "lookup"))
            .await
            .unwrap();
        assert!(text.lines().all(|line| line.starts_with("--")), "{text}");
        assert!(text.contains("omits SOURCE"));
        assert!(!text.to_lowercase().contains("password"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn dictionaries_and_users_are_classified_by_their_origin() {
        let uuid = "0ec8e04d-c3ce-4f0a-a207-37e925c043c6";
        let sql_body = format!("[\"lookup\",\"{uuid}\",\"{uuid}\",\"Flat\"]\n");
        let config_body = format!(
            "[\"lookup\",\"{other}\",\"/etc/dicts/file.xml\",\"Hashed\"]\n",
            other = "11111111-1111-1111-1111-111111111111"
        );
        let (draft, server) = serve(vec![("200 OK", sql_body), ("200 OK", config_body)]).await;
        let catalog = ClickHouseCatalog::connect(&draft, "").await.unwrap();
        let (nodes, truncated) = catalog
            .object_children(&ObjectScope::database("shop"), ObjectGroup::Dictionaries)
            .await
            .unwrap();
        assert!(!truncated);
        let sql = nodes[0].capabilities.as_ref().unwrap();
        assert!(sql.edit_sql && sql.drop_sql);
        assert_eq!(nodes[0].detail, "Flat");
        let (configuration, _) = catalog
            .object_children(&ObjectScope::server(), ObjectGroup::Dictionaries)
            .await
            .unwrap();
        let file = configuration[0].capabilities.as_ref().unwrap();
        assert!(file.show_ddl && !file.edit_sql && !file.drop_sql);
        assert_eq!(configuration[0].detail, "configuration, Hashed");
        assert_ne!(nodes[0].id, configuration[0].id);
        let requests = server.await.unwrap();
        assert!(requests[0].contains("param_database=shop"));
        assert!(requests[1].contains("param_database="));
        for request in requests {
            assert!(!request.contains(" OR database = ''"), "{request}");
        }
    }
}
