//! SQL that creates, edits and drops PostgreSQL objects. Every function here
//! only builds text: nothing is executed, and the script is opened in an
//! ordinary console where Run keeps its usual safety checks. Names come from
//! the freshly resolved object and are always quoted; nothing is concatenated
//! from display text.

use super::postgres_catalog::{PgBase, PgObject};
use super::postgres_definition::{PgDefinition, PgMembership};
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

pub(super) fn comment_lines(text: &str) -> String {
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
            "{}\n\
CREATE FUNCTION {}(value integer)\n\
RETURNS integer\n\
LANGUAGE sql\n\
IMMUTABLE\n\
AS $$ SELECT value $$;\n",
            comment_lines(&format!("Creates a function in {}. Edit the placeholders, then run this tab.", q(schema))),
            name("new_function")
        ),
        MetadataKind::Procedure => format!(
            "{}\n\
CREATE PROCEDURE {}(value integer)\n\
LANGUAGE sql\n\
AS $$ SELECT value $$;\n",
            comment_lines(&format!("Creates a procedure in {}. Edit the placeholders, then run this tab.", q(schema))),
            name("new_procedure")
        ),
        MetadataKind::Sequence => format!(
            "{}\n\
CREATE SEQUENCE {}\n  AS bigint\n  START WITH 1\n  INCREMENT BY 1\n  CACHE 1;\n",
            comment_lines(&format!("Creates a sequence in {}. Edit the placeholders, then run this tab.", q(schema))),
            name("new_sequence")
        ),
        MetadataKind::Enum => format!(
            "{}\n\
CREATE TYPE {} AS ENUM ('first', 'second');\n",
            comment_lines(&format!("Creates an enum type in {}. Replace the labels, then run this tab.", q(schema))),
            name("new_enum")
        ),
        MetadataKind::Domain => format!(
            "{}\n\
CREATE DOMAIN {} AS integer\n  CHECK (VALUE > 0);\n",
            comment_lines(&format!("Creates a domain in {}. Replace the base type and check, then run this tab.", q(schema))),
            name("new_domain")
        ),
        MetadataKind::CompositeType => format!(
            "{}\n\
CREATE TYPE {} AS (\n  first_field integer,\n  second_field text\n);\n",
            comment_lines(&format!("Creates a composite type in {}. Replace the attributes, then run this tab.", q(schema))),
            name("new_composite")
        ),
        MetadataKind::RangeType => format!(
            "{}\n\
CREATE TYPE {} AS RANGE (\n  SUBTYPE = integer\n);\n",
            comment_lines(&format!("Creates a range type in {}. Replace the subtype, then run this tab.", q(schema))),
            name("new_range")
        ),
        MetadataKind::Table => format!(
            "{}\n\
CREATE TABLE {} (\n  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY\n);\n",
            comment_lines(&format!("Creates a table in {}. Replace the columns, then run this tab.", q(schema))),
            name("new_table")
        ),
        MetadataKind::View => format!(
            "{}\n\
CREATE VIEW {} AS\nSELECT 1 AS value;\n",
            comment_lines(&format!("Creates a view in {}. Replace the query, then run this tab.", q(schema))),
            name("new_view")
        ),
        MetadataKind::MaterializedView => format!(
            "{}\n\
CREATE MATERIALIZED VIEW {} AS\nSELECT 1 AS value;\n",
            comment_lines(&format!("Creates a materialized view in {}. Replace the query, then run this tab.", q(schema))),
            name("new_materialized_view")
        ),
        MetadataKind::ForeignTable => format!(
            "{}\n\
CREATE FOREIGN TABLE {} (\n  id integer\n)\nSERVER {};\n",
            comment_lines(&format!("Creates a foreign table in {}. Name an existing foreign server and replace the columns.", q(schema))),
            name("new_foreign_table"),
            q("server_name")
        ),
        MetadataKind::Trigger => format!(
            "{}\n\
CREATE TRIGGER {}\nBEFORE INSERT ON {owner}\nFOR EACH STATEMENT\nEXECUTE FUNCTION {}();\n",
            comment_lines(&format!("Creates a trigger on {owner}. Name an existing trigger function (it must return trigger).")),
            q("new_trigger"),
            name("trigger_function_name")
        ),
        MetadataKind::Constraint => format!(
            "{}\n\
ALTER TABLE {owner} ADD CONSTRAINT {} CHECK (column_name IS NOT NULL);\n",
            comment_lines(&format!("Adds a check constraint to {owner}. Replace the condition, then run this tab.")),
            q("new_constraint")
        ),
        MetadataKind::Key => format!(
            "{}\n\
ALTER TABLE {owner} ADD CONSTRAINT {} UNIQUE (column_name);\n",
            comment_lines(&format!("Adds a unique key to {owner}. Replace the column list; use PRIMARY KEY instead of UNIQUE for a primary key.")),
            q("new_key")
        ),
        MetadataKind::ForeignKey => format!(
            "{}\n\
ALTER TABLE {owner} ADD CONSTRAINT {} FOREIGN KEY (column_name)\n  REFERENCES {} (id);\n",
            comment_lines(&format!("Adds a foreign key to {owner}. Replace the columns and the referenced table.")),
            q("new_foreign_key"),
            name("referenced_table")
        ),
        MetadataKind::Index => format!(
            "{}\n\
CREATE INDEX {} ON {owner} (column_name);\n",
            comment_lines(&format!("Creates an index on {owner}. Replace the column list, then run this tab.")),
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
                "{}\nALTER TABLE {} DROP CONSTRAINT {};",
                comment_lines(&format!("This index belongs to constraint {}; dropping the constraint drops the index.", q(owner))),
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

/// Split a SQL definition at the end of its first statement without splitting
/// quoted identifiers or string literals that contain newlines, `--`, or `;`.
fn split_first_statement(definition: &str) -> Option<(&str, &str)> {
    let mut statement = definition.trim_start();
    while statement.starts_with("--") {
        let (_, rest) = statement.split_once('\n').unwrap_or((statement, ""));
        statement = rest.trim_start();
    }
    let mut quote = None;
    let mut chars = statement.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if let Some(delimiter) = quote {
            if ch == delimiter {
                if chars.peek().is_some_and(|(_, next)| *next == delimiter) {
                    chars.next();
                } else {
                    quote = None;
                }
            } else if delimiter == '\'' && ch == '\\' {
                chars.next();
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch == '-' && chars.peek().is_some_and(|(_, next)| *next == '-') {
            for (_, c) in chars.by_ref() {
                if c == '\n' {
                    break;
                }
            }
        } else if ch == ';' {
            return Some((&statement[..index + 1], statement[index + 1..].trim()));
        }
    }
    None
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
        PgObject::Role(base) => role_edit(base, definition, &[]),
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

/// Prepare Edit SQL using the structured catalog values from the same snapshot.
pub fn edit_definition(object: &PgObject, definition: &PgDefinition) -> Result<String, String> {
    match object {
        PgObject::Role(base) => role_edit(base, &definition.sql, &definition.role_memberships),
        _ => edit(object, &definition.sql),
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
    let alternatives = vec![
        format!(
            "ALTER TRIGGER {name} ON {table} RENAME TO {};",
            q("new_name")
        ),
        format!("ALTER TABLE {table} DISABLE TRIGGER {name};"),
        format!("ALTER TABLE {table} ENABLE TRIGGER {name};"),
    ];
    // Status annotations precede the native statement and stay visible in Edit.
    let mut statement = definition.trim_start();
    let mut annotations = String::new();
    while statement.starts_with("--") {
        let (line, rest) = statement.split_once('\n').unwrap_or((statement, ""));
        annotations.push_str(line);
        annotations.push('\n');
        statement = rest.trim_start();
    }
    if base.version < 140_000 || statement.starts_with("CREATE CONSTRAINT TRIGGER") {
        return Ok(template(
            "This trigger cannot be replaced in place. Uncomment one ALTER alternative and edit its placeholders.",
            &alternatives,
            definition,
        ));
    }
    let rest = statement
        .strip_prefix("CREATE TRIGGER")
        .ok_or("The trigger definition could not be read as a CREATE TRIGGER statement.")?;
    // CREATE OR REPLACE resets a disabled trigger to the normal enabled state.
    let restore_state = if annotations
        .lines()
        .any(|line| line == "-- This trigger is currently disabled.")
    {
        format!("ALTER TABLE {table} DISABLE TRIGGER {name};\n")
    } else {
        String::new()
    };
    Ok(format!(
        "-- Edit the trigger below and run it to replace it.\n{annotations}CREATE OR REPLACE TRIGGER{rest}\n{restore_state}\
-- Enable or disable it instead by running one of these:\n{}\n",
        alternatives[1..].iter().map(|sql| comment_lines(sql)).collect::<Vec<_>>().join("\n")
    ))
}

fn sequence_edit(base: &PgBase, definition: &str) -> Result<String, String> {
    let name = target(base)?;
    let (statement, rest) = split_first_statement(definition)
        .ok_or("The sequence definition could not be read as a CREATE SEQUENCE statement.")?;
    let body = statement
        .strip_prefix("CREATE SEQUENCE ")
        .ok_or("The sequence definition could not be read as a CREATE SEQUENCE statement.")?;
    // Advance past the quoted/qualified sequence name so newlines or clauses
    // inside the identifier itself are never rewritten.
    let mut quote = false;
    let mut name_end = 0;
    let mut chars = body.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if quote {
            if ch == '"' {
                if chars.peek().is_some_and(|(_, next)| *next == '"') {
                    chars.next();
                } else {
                    quote = false;
                }
            }
        } else if ch == '"' {
            quote = true;
        } else if ch.is_ascii_whitespace() || ch == ';' {
            name_end = index;
            break;
        }
    }
    if name_end == 0 {
        name_end = body.len();
    }
    let header_name = &body[..name_end];
    let clauses = &body[name_end..];
    let mut restart = None;
    let mut lines = vec![format!("ALTER SEQUENCE {header_name}")];
    for line in clauses.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("--") {
            continue;
        }
        if let Some(value) = trimmed.strip_prefix("START WITH ") {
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
        out.push_str(&comment_lines(&format!(
            "ALTER SEQUENCE {name} RESTART WITH {value};"
        )));
        out.push('\n');
    }
    out.push_str(&comment_lines(&format!(
        "ALTER SEQUENCE {name} OWNED BY {}.{}.{};\nALTER SEQUENCE {name} OWNED BY NONE;\nALTER SEQUENCE {name} RENAME TO {};",
        q(schema_of(&base.scope)?), q("table_name"), q("column_name"), q("new_name")
    )));
    out.push('\n');
    if !rest.is_empty() {
        out.push_str("--\n-- Current ownership:\n");
        out.push_str(&comment_lines(rest));
        out.push('\n');
    }
    Ok(out)
}

/// Extract the generated role attribute statement without splitting quoted
/// names or timestamp literals on newlines, spaces, or semicolons.
fn role_statement(definition: &str) -> Result<&str, String> {
    let mut statement = definition.trim_start();
    while statement.starts_with("--") {
        let (_, rest) = statement.split_once('\n').unwrap_or((statement, ""));
        statement = rest.trim_start();
    }
    let mut quote = None;
    let mut chars = statement.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if let Some(delimiter) = quote {
            if ch == delimiter {
                if chars.peek().is_some_and(|(_, next)| *next == delimiter) {
                    chars.next();
                } else {
                    quote = None;
                }
            } else if delimiter == '\'' && ch == '\\' {
                // Catalog string literals containing backslashes use E'...'.
                chars.next();
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch == ';' {
            return Ok(&statement[..index + 1]);
        }
    }
    Err("The role definition could not be read as a CREATE ROLE statement.".into())
}

fn role_edit(
    base: &PgBase,
    definition: &str,
    memberships: &[PgMembership],
) -> Result<String, String> {
    let name = q(&base.identity.name);
    let statement = role_statement(definition)?;
    let attributes = statement
        .strip_prefix("CREATE ROLE")
        .ok_or("The role definition could not be read as a CREATE ROLE statement.")?;
    let mut out = String::from(
        "-- Re-asserts the role's current attributes. Edit them, then run this tab.\n\
-- Passwords are never read; set one with ALTER ROLE ... PASSWORD in a script you write yourself.\n",
    );
    out.push_str(&format!("ALTER ROLE{attributes}\n"));
    out.push_str("--\n-- Membership (uncomment one and run it as a separate statement):\n");
    out.push_str(&comment_lines(&format!(
        "GRANT {} TO {name};",
        q("group_role")
    )));
    out.push('\n');
    for membership in memberships {
        out.push_str(&comment_lines(&format!(
            "REVOKE {} FROM {name};",
            q(&membership.group)
        )));
        out.push('\n');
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
pub fn relation_capabilities(relkind: &str, is_partition: bool) -> ObjectCapabilities {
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
        design_table: matches!(relkind, "r" | "p") && !is_partition,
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

#[cfg(test)]
mod postgres_regression_tests {
    use super::super::ObjectIdentity;
    use super::*;

    fn base(kind: MetadataKind, scope: ObjectScope, name: &str, version: u32) -> PgBase {
        PgBase {
            scope,
            identity: ObjectIdentity {
                kind,
                name: name.into(),
                signature: None,
            },
            oid: 1,
            version,
        }
    }

    fn trigger_base() -> PgBase {
        base(
            MetadataKind::Trigger,
            ObjectScope::relation("db", "public", "events"),
            "validate",
            160_000,
        )
    }

    fn assert_commented(text: &str) {
        for line in text.split(['\n', '\r']).filter(|line| !line.is_empty()) {
            assert!(
                line.starts_with("--"),
                "Uncommented metadata line: {line:?} in {text:?}"
            );
        }
    }

    #[test]
    fn create_comments_contain_multiline_schema_and_owner_names() {
        for separator in ["\n", "\r\n", "\r"] {
            let schema = format!("safe{separator}SELECT 99;");
            let relation = format!("events{separator}SELECT 98;");
            for kind in [
                MetadataKind::Function,
                MetadataKind::Procedure,
                MetadataKind::Sequence,
                MetadataKind::Enum,
                MetadataKind::Domain,
                MetadataKind::CompositeType,
                MetadataKind::RangeType,
                MetadataKind::Table,
                MetadataKind::View,
                MetadataKind::MaterializedView,
                MetadataKind::ForeignTable,
            ] {
                let sql = create(&ObjectScope::schema("db", &schema), kind).unwrap();
                let header = sql.split_once("\nCREATE ").unwrap().0;
                assert_commented(header);
            }
            for kind in [
                MetadataKind::Trigger,
                MetadataKind::Constraint,
                MetadataKind::Key,
                MetadataKind::ForeignKey,
                MetadataKind::Index,
            ] {
                let sql = create(&ObjectScope::relation("db", &schema, &relation), kind).unwrap();
                let header = sql
                    .split_once("\nCREATE ")
                    .or_else(|| sql.split_once("\nALTER "))
                    .unwrap()
                    .0;
                assert_commented(header);
            }
        }
    }

    #[test]
    fn comment_templates_contain_bare_carriage_returns_in_names_and_definitions() {
        let object = PgObject::Type(base(
            MetadataKind::Enum,
            ObjectScope::schema("db", "public\rSELECT 99;"),
            "status\rSELECT 98;",
            160_000,
        ));
        let sql = edit(&object, "CREATE TYPE x AS ENUM ('ok');\rSELECT 97;").unwrap();
        assert_commented(&sql);
    }

    #[test]
    fn drop_constraint_owned_index_keeps_multiline_constraint_note_commented() {
        for separator in ["\n", "\r\n", "\r"] {
            let owner = format!("key{separator}SELECT 99;");
            let object = PgObject::Entry {
                base: base(
                    MetadataKind::Index,
                    ObjectScope::relation("db", "public", "events"),
                    "idx",
                    160_000,
                ),
                group: KeyGroup::Indexes,
                constraint: Some(owner),
            };
            let sql = drop_sql(&object).unwrap();
            assert_commented(sql.split_once("\nALTER TABLE ").unwrap().0);
        }
    }

    #[test]
    fn disabled_trigger_edit_keeps_status_annotation_and_replaces_statement() {
        let sql = trigger_edit(&trigger_base(), "-- This trigger is currently disabled.\nCREATE TRIGGER validate BEFORE INSERT ON public.events FOR EACH ROW EXECUTE FUNCTION public.f();\n").unwrap();
        assert!(
            sql.contains("-- This trigger is currently disabled."),
            "{sql}"
        );
        assert!(sql.contains("CREATE OR REPLACE TRIGGER validate"), "{sql}");
        assert!(
            sql.lines()
                .any(|line| line
                    == "ALTER TABLE \"public\".\"events\" DISABLE TRIGGER \"validate\";"),
            "Replacing a disabled trigger must restore its disabled state: {sql}"
        );
        assert!(
            sql.contains("-- ALTER TABLE \"public\".\"events\" ENABLE TRIGGER \"validate\";"),
            "{sql}"
        );
    }

    #[test]
    fn constraint_trigger_edit_uses_commented_alter_alternatives() {
        let sql = trigger_edit(&trigger_base(), "CREATE CONSTRAINT TRIGGER validate AFTER INSERT ON public.events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.f();\n").unwrap();
        assert_commented(&sql);
        assert!(
            sql.contains(
                "ALTER TRIGGER \"validate\" ON \"public\".\"events\" RENAME TO \"new_name\";"
            ),
            "{sql}"
        );
        assert!(
            !sql.contains("CREATE OR REPLACE CONSTRAINT TRIGGER"),
            "{sql}"
        );
    }

    #[test]
    fn trigger_starter_supports_views_with_a_statement_trigger() {
        let sql = create(
            &ObjectScope::relation("db", "public", "event_view"),
            MetadataKind::Trigger,
        )
        .unwrap();
        assert!(
            sql.contains("BEFORE INSERT ON \"public\".\"event_view\"\nFOR EACH STATEMENT"),
            "{sql}"
        );
    }

    #[test]
    fn quoted_membership_names_remain_complete_in_revoke_alternatives() {
        let role = base(
            MetadataKind::Role,
            ObjectScope::server(),
            "team member",
            160_000,
        );
        let sql = role_edit(&role, "CREATE ROLE \"team member\" NOLOGIN;\nGRANT \"a TO b\" TO \"team member\";\nGRANT \"quote\"\"group\" TO \"team member\" WITH ADMIN TRUE;\n", &[
            PgMembership { group: "a TO b".into(), admin: false, inherit: true, set: true },
            PgMembership { group: "quote\"group".into(), admin: true, inherit: true, set: true },
        ]).unwrap();
        assert!(
            sql.contains("-- REVOKE \"a TO b\" FROM \"team member\";"),
            "{sql}"
        );
        assert!(
            sql.contains("-- REVOKE \"quote\"\"group\" FROM \"team member\";"),
            "{sql}"
        );
    }

    #[test]
    fn role_edit_preserves_multiline_quoted_names_with_statement_delimiters() {
        let role = base(
            MetadataKind::Role,
            ObjectScope::server(),
            "team;\n -- member",
            160_000,
        );
        let sql = role_edit(&role,
            "-- Role attributes.\nCREATE ROLE \"team;\n -- member\" WITH\n  NOLOGIN\n  VALID UNTIL '2026-10-06';\nGRANT \"group\" TO \"team;\n -- member\";\n", &[]).unwrap();
        assert!(
            sql.contains(
                "ALTER ROLE \"team;\n -- member\" WITH\n  NOLOGIN\n  VALID UNTIL '2026-10-06';"
            ),
            "{sql}"
        );
        assert!(!sql.contains("\nGRANT "), "{sql}");
    }
    #[test]
    fn trigger_switches_keep_multiline_owner_names_commented() {
        let mut base = trigger_base();
        base.scope.relation = Some("events\rSELECT 99;".into());
        base.identity.name = "validate\nSELECT 98;".into();
        base.version = 130_000;
        assert_commented(&trigger_edit(&base, "CREATE TRIGGER validate;").unwrap());
    }

    #[test]
    fn sequence_alternatives_keep_multiline_names_commented() {
        let base = base(
            MetadataKind::Sequence,
            ObjectScope::schema("db", "public\rSELECT 99;"),
            "counter\nSELECT 98;",
            160_000,
        );
        let sql = sequence_edit(
            &base,
            "CREATE SEQUENCE \"public\".\"counter\"\n START WITH 1\n INCREMENT BY 1;\n",
        )
        .unwrap();
        let alternatives = sql
            .split_once("-- Alternatives")
            .unwrap()
            .1
            .split_once('\n')
            .unwrap()
            .1;
        assert_commented(alternatives);
    }
    #[test]
    fn only_ordinary_and_partitioned_tables_open_in_the_designer() {
        for (relkind, designable) in [
            ("r", true),
            ("p", true),
            ("v", false),
            ("m", false),
            ("f", false),
        ] {
            assert_eq!(
                relation_capabilities(relkind, false).design_table,
                designable,
                "{relkind}"
            );
        }
    }
    #[test]
    fn partitions_do_not_offer_the_table_designer() {
        assert!(!relation_capabilities("r", true).design_table);
        assert!(!relation_capabilities("p", true).design_table);
        assert!(relation_capabilities("p", false).design_table);
    }

    #[test]
    fn sequence_edit_preserves_multiline_quoted_sequence_name() {
        let seq = base(
            MetadataKind::Sequence,
            ObjectScope::schema("db", "public"),
            "line1;\nSTART WITH 9",
            160_000,
        );
        let sql = sequence_edit(
            &seq,
            "CREATE SEQUENCE \"public\".\"line1;\nSTART WITH 9\"\n  START WITH 1\n  INCREMENT BY 1;\nALTER SEQUENCE \"public\".\"line1;\nSTART WITH 9\" OWNED BY \"public\".\"t\".\"id\";\n",
        )
        .unwrap();
        assert!(
            sql.contains("ALTER SEQUENCE \"public\".\"line1;\nSTART WITH 9\"\n  INCREMENT BY 1;"),
            "{sql}"
        );
        assert!(sql.contains("RESTART WITH 1;"), "{sql}");
        assert!(!sql.contains("RESTART WITH 9;"), "{sql}");
    }
}
