//! SQL that creates, edits and drops PostgreSQL objects. Every function here
//! only builds text: nothing is executed, and the script is opened in an
//! ordinary console where Run keeps its usual safety checks. Names come from
//! the freshly resolved object and are always quoted; nothing is concatenated
//! from display text.

use super::postgres_catalog::{PgBase, PgObject};
use super::{quote_identifier, ObjectAction, ObjectCapabilities, ObjectScope, ScopeShape};
use crate::connections::model::Engine;
use crate::metadata::model::NodeId;
use crate::metadata::model::{KeyGroup, MetadataKind};

fn q(name: &str) -> String {
    quote_identifier(&Engine::PostgreSql, name)
}

fn qualified(schema: &str, name: &str) -> String {
    format!("{}.{}", q(schema), q(name))
}

fn schema_of(scope: &ObjectScope) -> Result<&str, String> {
    scope
        .namespace
        .as_deref()
        .ok_or_else(|| "The object has no schema.".to_string())
}

/// The quoted, schema-qualified name of a schema-level object or relation.
fn target(base: &PgBase) -> Result<String, String> {
    Ok(qualified(schema_of(&base.scope)?, &base.identity.name))
}

/// The table a trigger, constraint, key or index belongs to.
fn owner_table(base: &PgBase) -> Result<String, String> {
    let relation = base
        .scope
        .relation
        .as_deref()
        .ok_or_else(|| "The object has no owning table.".to_string())?;
    Ok(qualified(schema_of(&base.scope)?, relation))
}

fn comment_lines(text: &str) -> String {
    text.lines()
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

/// A script that is entirely comments: the alternatives are commented out, so
/// running the tab changes nothing until the reader chooses one and edits its
/// placeholders. The current definition follows for reference.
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

/// A documented starter for a new object of `kind` inside `scope`. The
/// placeholders are obvious and must be edited before the script is run.
pub fn create(scope: &ObjectScope, kind: MetadataKind) -> Result<String, String> {
    let shape = scope.shape().ok_or(WRONG_SCOPE)?;
    let needs = match kind {
        MetadataKind::Function
        | MetadataKind::Procedure
        | MetadataKind::Sequence
        | MetadataKind::Enum
        | MetadataKind::Domain
        | MetadataKind::CompositeType
        | MetadataKind::RangeType
        | MetadataKind::Table
        | MetadataKind::View
        | MetadataKind::MaterializedView
        | MetadataKind::ForeignTable => ScopeShape::Schema,
        MetadataKind::Trigger
        | MetadataKind::Constraint
        | MetadataKind::Key
        | MetadataKind::ForeignKey
        | MetadataKind::Index => ScopeShape::Relation,
        MetadataKind::Extension => ScopeShape::Database,
        MetadataKind::Role => ScopeShape::Server,
        _ => return Err(WRONG_SCOPE.into()),
    };
    if shape != needs {
        return Err(WRONG_SCOPE.into());
    }
    let schema = scope.namespace.as_deref().unwrap_or_default();
    let name = |placeholder: &str| qualified(schema, placeholder);
    let table = || qualified(schema, scope.relation.as_deref().unwrap_or_default());
    let owner = if shape == ScopeShape::Relation {
        table()
    } else {
        String::new()
    };
    let text = match kind {
        MetadataKind::Function => format!(
            "-- Creates a function in {}. Edit the placeholders, then run this tab.\n\
CREATE FUNCTION {}(value integer)\n\
RETURNS integer\n\
LANGUAGE sql\n\
IMMUTABLE\n\
AS $$ SELECT value $$;\n",
            q(schema),
            name("new_function")
        ),
        MetadataKind::Procedure => format!(
            "-- Creates a procedure in {}. Edit the placeholders, then run this tab.\n\
CREATE PROCEDURE {}(value integer)\n\
LANGUAGE sql\n\
AS $$ SELECT value $$;\n",
            q(schema),
            name("new_procedure")
        ),
        MetadataKind::Sequence => format!(
            "-- Creates a sequence in {}. Edit the placeholders, then run this tab.\n\
CREATE SEQUENCE {}\n  AS bigint\n  START WITH 1\n  INCREMENT BY 1\n  CACHE 1;\n",
            q(schema),
            name("new_sequence")
        ),
        MetadataKind::Enum => format!(
            "-- Creates an enum type in {}. Replace the labels, then run this tab.\n\
CREATE TYPE {} AS ENUM ('first', 'second');\n",
            q(schema),
            name("new_enum")
        ),
        MetadataKind::Domain => format!(
            "-- Creates a domain in {}. Replace the base type and check, then run this tab.\n\
CREATE DOMAIN {} AS integer\n  CHECK (VALUE > 0);\n",
            q(schema),
            name("new_domain")
        ),
        MetadataKind::CompositeType => format!(
            "-- Creates a composite type in {}. Replace the attributes, then run this tab.\n\
CREATE TYPE {} AS (\n  first_field integer,\n  second_field text\n);\n",
            q(schema),
            name("new_composite")
        ),
        MetadataKind::RangeType => format!(
            "-- Creates a range type in {}. Replace the subtype, then run this tab.\n\
CREATE TYPE {} AS RANGE (\n  SUBTYPE = integer\n);\n",
            q(schema),
            name("new_range")
        ),
        MetadataKind::Table => format!(
            "-- Creates a table in {}. Replace the columns, then run this tab.\n\
CREATE TABLE {} (\n  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY\n);\n",
            q(schema),
            name("new_table")
        ),
        MetadataKind::View => format!(
            "-- Creates a view in {}. Replace the query, then run this tab.\n\
CREATE VIEW {} AS\nSELECT 1 AS value;\n",
            q(schema),
            name("new_view")
        ),
        MetadataKind::MaterializedView => format!(
            "-- Creates a materialized view in {}. Replace the query, then run this tab.\n\
CREATE MATERIALIZED VIEW {} AS\nSELECT 1 AS value;\n",
            q(schema),
            name("new_materialized_view")
        ),
        MetadataKind::ForeignTable => format!(
            "-- Creates a foreign table in {}. Name an existing foreign server and replace the columns.\n\
CREATE FOREIGN TABLE {} (\n  id integer\n)\nSERVER {};\n",
            q(schema),
            name("new_foreign_table"),
            q("server_name")
        ),
        MetadataKind::Trigger => format!(
            "-- Creates a trigger on {owner}. Name an existing trigger function (it must return trigger).\n\
CREATE TRIGGER {}\nBEFORE INSERT ON {owner}\nFOR EACH ROW\nEXECUTE FUNCTION {}();\n",
            q("new_trigger"),
            name("trigger_function_name")
        ),
        MetadataKind::Constraint => format!(
            "-- Adds a check constraint to {owner}. Replace the condition, then run this tab.\n\
ALTER TABLE {owner} ADD CONSTRAINT {} CHECK (column_name IS NOT NULL);\n",
            q("new_constraint")
        ),
        MetadataKind::Key => format!(
            "-- Adds a unique key to {owner}. Replace the column list; use PRIMARY KEY instead of UNIQUE for a primary key.\n\
ALTER TABLE {owner} ADD CONSTRAINT {} UNIQUE (column_name);\n",
            q("new_key")
        ),
        MetadataKind::ForeignKey => format!(
            "-- Adds a foreign key to {owner}. Replace the columns and the referenced table.\n\
ALTER TABLE {owner} ADD CONSTRAINT {} FOREIGN KEY (column_name)\n  REFERENCES {} (id);\n",
            q("new_foreign_key"),
            name("referenced_table")
        ),
        MetadataKind::Index => format!(
            "-- Creates an index on {owner}. Replace the column list, then run this tab.\n\
CREATE INDEX {} ON {owner} (column_name);\n",
            q("new_index")
        ),
        MetadataKind::Extension => format!(
            "-- Installs an extension in this database. Available ones:\n\
-- SELECT name, default_version FROM pg_available_extensions ORDER BY name;\n\
CREATE EXTENSION {};\n",
            q("extension_name")
        ),
        MetadataKind::Role => format!(
            "-- Creates a role that cannot log in. Add LOGIN and a password option to make a login role.\n\
CREATE ROLE {} NOLOGIN;\n",
            q("new_role")
        ),
        _ => return Err(WRONG_SCOPE.into()),
    };
    Ok(text)
}

/// The statement that removes exactly this object. It never adds CASCADE:
/// a dependent object makes the statement fail rather than disappear.
pub fn drop_sql(object: &PgObject) -> Result<String, String> {
    let statement = match object {
        PgObject::Routine(base) => {
            let keyword = if base.identity.kind == MetadataKind::Procedure {
                "PROCEDURE"
            } else {
                "FUNCTION"
            };
            format!(
                "DROP {keyword} {}({});",
                target(base)?,
                base.identity.signature.as_deref().unwrap_or_default()
            )
        }
        PgObject::Sequence {
            identity_owned: true,
            ..
        } => {
            return Err(
                "This sequence belongs to an identity column. Change or drop the column with ALTER TABLE instead."
                    .into(),
            )
        }
        PgObject::Sequence { base, .. } => format!("DROP SEQUENCE {};", target(base)?),
        PgObject::Type(base) => {
            let keyword = if base.identity.kind == MetadataKind::Domain {
                "DOMAIN"
            } else {
                "TYPE"
            };
            format!("DROP {keyword} {};", target(base)?)
        }
        PgObject::Trigger { base, .. } => format!(
            "DROP TRIGGER {} ON {};",
            q(&base.identity.name),
            owner_table(base)?
        ),
        PgObject::Constraint { base, .. } => format!(
            "ALTER TABLE {} DROP CONSTRAINT {};",
            owner_table(base)?,
            q(&base.identity.name)
        ),
        PgObject::Extension(base) => format!("DROP EXTENSION {};", q(&base.identity.name)),
        PgObject::Role(base) => format!("DROP ROLE {};", q(&base.identity.name)),
        PgObject::Relation { base, .. } => {
            let keyword = match base.identity.kind {
                MetadataKind::View => "VIEW",
                MetadataKind::MaterializedView => "MATERIALIZED VIEW",
                MetadataKind::ForeignTable => "FOREIGN TABLE",
                _ => "TABLE",
            };
            format!("DROP {keyword} {};", target(base)?)
        }
        PgObject::Entry {
            base,
            group,
            constraint,
        } => match (group, constraint) {
            (KeyGroup::Indexes, Some(owner)) => format!(
                "-- This index belongs to constraint {}; dropping the constraint drops the index.\n\
ALTER TABLE {} DROP CONSTRAINT {};",
                q(owner),
                owner_table(base)?,
                q(owner)
            ),
            (KeyGroup::Indexes, None) => format!(
                "DROP INDEX {};",
                qualified(schema_of(&base.scope)?, &base.identity.name)
            ),
            _ => format!(
                "ALTER TABLE {} DROP CONSTRAINT {};",
                owner_table(base)?,
                q(&base.identity.name)
            ),
        },
    };
    Ok(format!("{statement}\n"))
}

/// Split a definition into the lines of its first statement and the rest.
fn first_statement(definition: &str) -> (Vec<String>, Vec<String>) {
    let mut statement = Vec::new();
    let mut rest = Vec::new();
    let mut done = false;
    for line in definition.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("--") || trimmed.is_empty() {
            continue;
        }
        if done {
            rest.push(trimmed.to_string());
            continue;
        }
        statement.push(line.trim_end().to_string());
        if trimmed.ends_with(';') {
            done = true;
        }
    }
    (statement, rest)
}

/// Replacement DDL for objects the server can replace in place, and an ALTER
/// template for the rest. Edit never drops and recreates an object.
pub fn edit(object: &PgObject, definition: &str) -> Result<String, String> {
    match object {
        PgObject::Routine(_) => Ok(format!(
            "-- Edit the routine below and run it to replace it. Its argument types must stay the same.\n{definition}"
        )),
        PgObject::Relation { base, relkind } => relation_edit(base, relkind, definition),
        PgObject::Sequence {
            identity_owned: true,
            ..
        } => Err(
            "This sequence belongs to an identity column. Change it with ALTER TABLE ... ALTER COLUMN instead."
                .into(),
        ),
        PgObject::Sequence { base, .. } => sequence_edit(base, definition),
        PgObject::Type(base) => type_edit(base, definition),
        PgObject::Trigger { base, .. } => trigger_edit(base, definition),
        PgObject::Constraint { base, .. } => {
            let table = owner_table(base)?;
            let name = q(&base.identity.name);
            Ok(template(
                "Constraint changes use these ALTER TABLE forms; a definition is replaced by adding the new\nconstraint and then dropping this one in a script you write yourself.\nUncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER TABLE {table} RENAME CONSTRAINT {name} TO {};", q("new_name")),
                    format!("ALTER TABLE {table} VALIDATE CONSTRAINT {name};"),
                ],
                definition,
            ))
        }
        PgObject::Extension(base) => {
            let name = q(&base.identity.name);
            Ok(template(
                "Uncomment one alternative and replace its placeholders.",
                &[
                    format!("ALTER EXTENSION {name} UPDATE;"),
                    format!("ALTER EXTENSION {name} UPDATE TO 'new_version';"),
                    format!("ALTER EXTENSION {name} SET SCHEMA {};", q("new_schema")),
                ],
                definition,
            ))
        }
        PgObject::Role(base) => role_edit(base, definition),
        PgObject::Entry {
            base,
            group,
            constraint,
        } => {
            if *group == KeyGroup::Indexes {
                let index = qualified(schema_of(&base.scope)?, &base.identity.name);
                let note = match constraint {
                    Some(owner) => format!(
                        "This index belongs to constraint {}. Renaming the index renames that constraint too.\n",
                        q(owner)
                    ),
                    None => String::new(),
                };
                return Ok(template(
                    &format!("{note}Uncomment one alternative and replace its placeholders."),
                    &[
                        format!("ALTER INDEX {index} RENAME TO {};", q("new_name")),
                        format!("ALTER INDEX {index} SET (fillfactor = 90);"),
                        format!("ALTER INDEX {index} SET TABLESPACE {};", q("tablespace_name")),
                    ],
                    definition,
                ));
            }
            let table = owner_table(base)?;
            let name = q(&base.identity.name);
            let mut alternatives = vec![format!(
                "ALTER TABLE {table} RENAME CONSTRAINT {name} TO {};",
                q("new_name")
            )];
            if *group == KeyGroup::ForeignKeys {
                alternatives.push(format!("ALTER TABLE {table} VALIDATE CONSTRAINT {name};"));
            }
            Ok(template(
                "Uncomment one alternative and replace its placeholders.",
                &alternatives,
                definition,
            ))
        }
    }
}

fn relation_edit(base: &PgBase, relkind: &str, definition: &str) -> Result<String, String> {
    let name = target(base)?;
    match relkind {
        "v" => {
            let replaced = definition
                .strip_prefix("CREATE VIEW")
                .map(|rest| format!("CREATE OR REPLACE VIEW{rest}"))
                .ok_or("The view definition could not be read as a CREATE VIEW statement.")?;
            Ok(format!(
                "-- Edit the query below and run it to replace the view. Existing columns must keep their names and types.\n{replaced}"
            ))
        }
        "m" => Ok(template(
            "A materialized view's query cannot be replaced in place.\nUncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER MATERIALIZED VIEW {name} RENAME TO {};", q("new_name")),
                format!("ALTER MATERIALIZED VIEW {name} RENAME COLUMN {} TO {};", q("old_column"), q("new_column")),
                format!("ALTER MATERIALIZED VIEW {name} OWNER TO {};", q("new_owner")),
                format!("ALTER MATERIALIZED VIEW {name} SET SCHEMA {};", q("new_schema")),
                format!("REFRESH MATERIALIZED VIEW {name};"),
            ],
            definition,
        )),
        "f" => Ok(template(
            "Uncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER FOREIGN TABLE {name} ADD COLUMN {} integer;", q("new_column")),
                format!("ALTER FOREIGN TABLE {name} OPTIONS (SET filename '/path/to/file');"),
                format!("ALTER FOREIGN TABLE {name} RENAME TO {};", q("new_name")),
                format!("ALTER FOREIGN TABLE {name} OWNER TO {};", q("new_owner")),
            ],
            definition,
        )),
        _ => Ok(template(
            "Uncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER TABLE {name} ADD COLUMN {} integer;", q("new_column")),
                format!("ALTER TABLE {name} DROP COLUMN {};", q("column_name")),
                format!("ALTER TABLE {name} RENAME COLUMN {} TO {};", q("old_column"), q("new_column")),
                format!("ALTER TABLE {name} ALTER COLUMN {} TYPE bigint;", q("column_name")),
                format!("ALTER TABLE {name} RENAME TO {};", q("new_name")),
                format!("ALTER TABLE {name} OWNER TO {};", q("new_owner")),
                format!("ALTER TABLE {name} SET SCHEMA {};", q("new_schema")),
            ],
            definition,
        )),
    }
}

fn type_edit(base: &PgBase, definition: &str) -> Result<String, String> {
    let name = target(base)?;
    Ok(match base.identity.kind {
        MetadataKind::Enum => template(
            "Enum labels can be added or renamed, but never removed.\nReplace the placeholders in one alternative, uncomment it, and run this tab.",
            &[
                format!("ALTER TYPE {name} ADD VALUE 'new_label';"),
                format!("ALTER TYPE {name} ADD VALUE 'new_label' BEFORE 'existing_label';"),
                format!("ALTER TYPE {name} RENAME VALUE 'old_label' TO 'new_label';"),
                format!("ALTER TYPE {name} RENAME TO {};", q("new_name")),
            ],
            definition,
        ),
        MetadataKind::Domain => template(
            "Uncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER DOMAIN {name} SET DEFAULT 0;"),
                format!("ALTER DOMAIN {name} DROP DEFAULT;"),
                format!("ALTER DOMAIN {name} SET NOT NULL;"),
                format!("ALTER DOMAIN {name} DROP NOT NULL;"),
                format!("ALTER DOMAIN {name} ADD CONSTRAINT {} CHECK (VALUE > 0);", q("new_check")),
                format!("ALTER DOMAIN {name} DROP CONSTRAINT {};", q("existing_check")),
                format!("ALTER DOMAIN {name} RENAME TO {};", q("new_name")),
            ],
            definition,
        ),
        MetadataKind::CompositeType => template(
            "Uncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER TYPE {name} ADD ATTRIBUTE {} integer;", q("new_attribute")),
                format!("ALTER TYPE {name} DROP ATTRIBUTE {};", q("attribute_name")),
                format!("ALTER TYPE {name} ALTER ATTRIBUTE {} TYPE bigint;", q("attribute_name")),
                format!("ALTER TYPE {name} RENAME ATTRIBUTE {} TO {};", q("old_name"), q("new_name")),
                format!("ALTER TYPE {name} RENAME TO {};", q("new_name")),
            ],
            definition,
        ),
        _ => template(
            "A range type's subtype and functions are fixed when it is created.\nUncomment one alternative and replace its placeholders.",
            &[
                format!("ALTER TYPE {name} RENAME TO {};", q("new_name")),
                format!("ALTER TYPE {name} OWNER TO {};", q("new_owner")),
                format!("ALTER TYPE {name} SET SCHEMA {};", q("new_schema")),
            ],
            definition,
        ),
    })
}

fn trigger_edit(base: &PgBase, definition: &str) -> Result<String, String> {
    let table = owner_table(base)?;
    let name = q(&base.identity.name);
    let switches = format!(
        "-- ALTER TABLE {table} DISABLE TRIGGER {name};\n-- ALTER TABLE {table} ENABLE TRIGGER {name};\n"
    );
    if base.version < 140_000 {
        return Ok(format!(
            "{}{switches}--\n-- This server cannot replace a trigger in place; change one with the alternatives above.\n{}\n",
            comment_lines("Uncomment one alternative."),
            comment_lines(definition.trim_end())
        ));
    }
    let replaced = if let Some(rest) = definition.strip_prefix("CREATE CONSTRAINT TRIGGER") {
        format!("CREATE OR REPLACE CONSTRAINT TRIGGER{rest}")
    } else if let Some(rest) = definition.strip_prefix("CREATE TRIGGER") {
        format!("CREATE OR REPLACE TRIGGER{rest}")
    } else {
        return Err(
            "The trigger definition could not be read as a CREATE TRIGGER statement.".into(),
        );
    };
    Ok(format!(
        "-- Edit the trigger below and run it to replace it.\n{replaced}\n\
-- Enable or disable it instead by running one of these:\n{switches}"
    ))
}

fn sequence_edit(base: &PgBase, definition: &str) -> Result<String, String> {
    let name = target(base)?;
    let (statement, rest) = first_statement(definition);
    let mut restart = None;
    let mut lines = Vec::new();
    for (index, line) in statement.iter().enumerate() {
        let trimmed = line.trim();
        if index == 0 {
            lines.push(format!(
                "ALTER SEQUENCE {}",
                trimmed.trim_start_matches("CREATE SEQUENCE ").trim()
            ));
        } else if let Some(value) = trimmed.strip_prefix("START WITH ") {
            restart = Some(value.trim_end_matches(';').to_string());
        } else {
            lines.push(format!("  {trimmed}"));
        }
    }
    // A removed START WITH line may have carried the closing semicolon.
    if let Some(last) = lines.last_mut() {
        if !last.ends_with(';') {
            last.push(';');
        }
    }
    let mut out = String::from(
        "-- Re-asserts the sequence's current settings. Edit the values you want to change, then run this tab.\n",
    );
    out.push_str(&lines.join("\n"));
    out.push('\n');
    out.push_str("--\n-- Alternatives (uncomment one and run it as a separate statement):\n");
    if let Some(value) = restart {
        out.push_str(&format!("-- ALTER SEQUENCE {name} RESTART WITH {value};\n"));
    }
    out.push_str(&format!(
        "-- ALTER SEQUENCE {name} OWNED BY {}.{}.{};\n-- ALTER SEQUENCE {name} OWNED BY NONE;\n-- ALTER SEQUENCE {name} RENAME TO {};\n",
        q(schema_of(&base.scope)?),
        q("table_name"),
        q("column_name"),
        q("new_name")
    ));
    if !rest.is_empty() {
        out.push_str("--\n-- Current ownership:\n");
        out.push_str(&comment_lines(&rest.join("\n")));
        out.push('\n');
    }
    Ok(out)
}

fn role_edit(base: &PgBase, definition: &str) -> Result<String, String> {
    let name = q(&base.identity.name);
    let (statement, rest) = first_statement(definition);
    let mut lines = Vec::new();
    for (index, line) in statement.iter().enumerate() {
        let trimmed = line.trim();
        if index == 0 {
            lines.push(format!(
                "ALTER ROLE {}",
                trimmed.trim_start_matches("CREATE ROLE ").trim()
            ));
        } else {
            lines.push(format!("  {trimmed}"));
        }
    }
    let mut out = String::from(
        "-- Re-asserts the role's current attributes. Edit them, then run this tab.\n\
-- Passwords are never read; set one with ALTER ROLE ... PASSWORD in a script you write yourself.\n",
    );
    out.push_str(&lines.join("\n"));
    out.push('\n');
    out.push_str("--\n-- Membership (uncomment one and run it as a separate statement):\n");
    out.push_str(&format!("-- GRANT {} TO {name};\n", q("group_role")));
    for line in &rest {
        // GRANT "group" TO "member" ... -> REVOKE "group" FROM "member"
        if let Some(body) = line.strip_prefix("GRANT ") {
            if let Some((group, tail)) = body.split_once(" TO ") {
                let member = tail.split([' ', ';']).next().unwrap_or_default();
                out.push_str(&format!("-- REVOKE {group} FROM {member};\n"));
            }
        }
    }
    Ok(out)
}

/// The owning scope and kind a Create request means. A group names one of its
/// kinds (the Types group offers two); a schema names which relation to make;
/// a table names which of its dependent objects to add.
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
            Ok((scope.clone(), choose(group.kinds())?))
        }
        NodeId::Namespace {
            database: Some(database),
            namespace,
        } => Ok((
            ObjectScope::schema(database, namespace),
            choose(&[
                MetadataKind::Table,
                MetadataKind::View,
                MetadataKind::MaterializedView,
                MetadataKind::ForeignTable,
            ])?,
        )),
        NodeId::Database { database } => Ok((
            ObjectScope::database(database),
            choose(&[MetadataKind::Extension])?,
        )),
        NodeId::Relation {
            database: Some(database),
            namespace,
            relation,
        } => Ok((
            ObjectScope::relation(database, namespace, relation),
            choose(&[
                MetadataKind::Trigger,
                MetadataKind::Constraint,
                MetadataKind::Key,
                MetadataKind::ForeignKey,
                MetadataKind::Index,
            ])?,
        )),
        NodeId::Group {
            database: Some(database),
            namespace,
            relation,
            group,
        } => Ok((
            ObjectScope::relation(database, namespace, relation),
            choose(&[group.entry_kind()])?,
        )),
        _ => Err("Nothing can be created here.".into()),
    }
}

/// What a relation's menu may offer. Which dependent objects it can hold
/// depends on its kind; the table-data editor's eligibility is unchanged.
pub fn relation_capabilities(relkind: &str) -> ObjectCapabilities {
    let create_kinds = match relkind {
        "r" | "p" => vec![
            MetadataKind::Trigger,
            MetadataKind::Constraint,
            MetadataKind::Key,
            MetadataKind::ForeignKey,
            MetadataKind::Index,
        ],
        "v" => vec![MetadataKind::Trigger],
        "m" => vec![MetadataKind::Index],
        _ => Vec::new(),
    };
    ObjectCapabilities {
        create_kinds,
        show_ddl: true,
        edit_sql: true,
        drop_sql: true,
    }
}

fn kind_label(kind: MetadataKind) -> &'static str {
    match kind {
        MetadataKind::Function => "function",
        MetadataKind::Procedure => "procedure",
        MetadataKind::Sequence => "sequence",
        MetadataKind::Enum => "enum",
        MetadataKind::Domain => "domain",
        MetadataKind::CompositeType => "composite type",
        MetadataKind::RangeType => "range type",
        MetadataKind::Trigger => "trigger",
        MetadataKind::Constraint => "constraint",
        MetadataKind::Extension => "extension",
        MetadataKind::Role => "role",
        MetadataKind::User => "user",
        MetadataKind::Dictionary => "dictionary",
        MetadataKind::MaterializedView => "materialized view",
        MetadataKind::ForeignTable => "foreign table",
        MetadataKind::Table => "table",
        MetadataKind::View => "view",
        MetadataKind::Key => "key",
        MetadataKind::ForeignKey => "foreign key",
        MetadataKind::Index => "index",
        _ => "object",
    }
}

/// The console tab's name for a prepared script.
pub fn title(action: ObjectAction, kind: MetadataKind, name: Option<&str>) -> String {
    let verb = match action {
        ObjectAction::Create => "Create",
        ObjectAction::Edit => "Edit",
        ObjectAction::Drop => "Drop",
    };
    match name {
        Some(name) => format!("{verb} {} {name}", kind_label(kind)),
        None => format!("{verb} {}", kind_label(kind)),
    }
}
