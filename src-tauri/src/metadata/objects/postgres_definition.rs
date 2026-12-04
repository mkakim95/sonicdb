//! Server definitions of PostgreSQL objects, read on demand and never cached.
//! Native deparsers produce routines, triggers, constraints and indexes; every
//! other definition is rebuilt from exact catalog attributes with quoted
//! identifiers. The reads share one repeatable-read snapshot with an empty
//! search path, so a definition is internally consistent and qualifies every
//! dependency regardless of the metadata connection's own search_path.

use super::postgres_actions::comment_lines;
use super::postgres_catalog::{PgBase, PgObject};
use super::{quote_identifier, quote_literal};
use crate::connections::model::Engine;
use crate::metadata::model::{KeyGroup, MetadataKind};
use crate::metadata::postgres::{catalog_error, DDL_SQL, QUERY_TIMEOUT};
use tokio_postgres::{types::ToSql, Client, Row};

const GONE: &str = "The object no longer exists or cannot be read.";

const FUNCTION_SQL: &str = "SELECT pg_catalog.pg_get_functiondef($1::pg_catalog.oid)";
const TRIGGER_SQL: &str = "SELECT pg_catalog.pg_get_triggerdef(g.oid, true), g.tgenabled::text \
FROM pg_catalog.pg_trigger g WHERE g.oid = $1::pg_catalog.oid";
const CONSTRAINT_SQL: &str = "SELECT pg_catalog.pg_get_constraintdef(k.oid, true) \
FROM pg_catalog.pg_constraint k WHERE k.oid = $1::pg_catalog.oid";
const INDEX_SQL: &str = "SELECT pg_catalog.pg_get_indexdef($1::pg_catalog.oid), \
(SELECT pg_catalog.pg_get_constraintdef(k.oid, true) FROM pg_catalog.pg_constraint k \
WHERE k.conindid = $1::pg_catalog.oid AND k.contype IN ('p','u','x') LIMIT 1)";
const SEQUENCE_SQL: &str = "SELECT pg_catalog.format_type(s.seqtypid, NULL), s.seqstart::text, \
s.seqincrement::text, s.seqmin::text, s.seqmax::text, s.seqcache::text, s.seqcycle \
FROM pg_catalog.pg_sequence s WHERE s.seqrelid = $1::pg_catalog.oid";
/// The table column that owns a sequence: `a` is OWNED BY, `i` an identity.
const SEQUENCE_OWNER_SQL: &str =
    "SELECT d.deptype::text, n.nspname::text, c.relname::text, a.attname::text \
FROM pg_catalog.pg_depend d \
JOIN pg_catalog.pg_class c ON c.oid = d.refobjid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid \
WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = $1::pg_catalog.oid \
AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.deptype IN ('a','i') LIMIT 1";
const ENUM_SQL: &str = "SELECT e.enumlabel::text FROM pg_catalog.pg_enum e \
WHERE e.enumtypid = $1::pg_catalog.oid ORDER BY e.enumsortorder";
const DOMAIN_SQL: &str =
    "SELECT pg_catalog.format_type(t.typbasetype, t.typtypmod), t.typnotnull, \
pg_catalog.pg_get_expr(t.typdefaultbin, 0), cn.nspname::text, co.collname::text \
FROM pg_catalog.pg_type t \
JOIN pg_catalog.pg_type bt ON bt.oid = t.typbasetype \
LEFT JOIN pg_catalog.pg_collation co ON co.oid = t.typcollation \
AND t.typcollation <> 0 AND t.typcollation <> bt.typcollation \
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace \
WHERE t.oid = $1::pg_catalog.oid";
const DOMAIN_CHECKS_SQL: &str =
    "SELECT k.conname::text, pg_catalog.pg_get_constraintdef(k.oid, true), k.convalidated \
FROM pg_catalog.pg_constraint k WHERE k.contypid = $1::pg_catalog.oid AND k.contype = 'c' \
ORDER BY k.conname";
const COMPOSITE_SQL: &str =
    "SELECT a.attname::text, pg_catalog.format_type(a.atttypid, a.atttypmod), \
cn.nspname::text, co.collname::text \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_type t ON t.oid = $1::pg_catalog.oid \
JOIN pg_catalog.pg_type at ON at.oid = a.atttypid \
LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation \
AND a.attcollation <> 0 AND a.attcollation <> at.typcollation \
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace \
WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum";
const RANGE_SQL: &str = "SELECT pg_catalog.format_type(r.rngsubtype, NULL), \
opn.nspname::text, opc.opcname::text, opc.opcdefault, \
con.nspname::text, co.collname::text, \
CASE WHEN r.rngcanonical <> 0 THEN r.rngcanonical::pg_catalog.regproc::text END, \
CASE WHEN r.rngsubdiff <> 0 THEN r.rngsubdiff::pg_catalog.regproc::text END, \
mn.nspname::text, mt.typname::text \
FROM pg_catalog.pg_range r \
JOIN pg_catalog.pg_opclass opc ON opc.oid = r.rngsubopc \
JOIN pg_catalog.pg_namespace opn ON opn.oid = opc.opcnamespace \
LEFT JOIN pg_catalog.pg_collation co ON co.oid = r.rngcollation AND r.rngcollation <> 0 \
LEFT JOIN pg_catalog.pg_namespace con ON con.oid = co.collnamespace \
JOIN pg_catalog.pg_type mt ON mt.oid = r.rngmultitypid \
JOIN pg_catalog.pg_namespace mn ON mn.oid = mt.typnamespace \
WHERE r.rngtypid = $1::pg_catalog.oid";
const LEGACY_RANGE_SQL: &str = "SELECT pg_catalog.format_type(r.rngsubtype, NULL), \
opn.nspname::text, opc.opcname::text, opc.opcdefault, \
con.nspname::text, co.collname::text, \
CASE WHEN r.rngcanonical <> 0 THEN r.rngcanonical::pg_catalog.regproc::text END, \
CASE WHEN r.rngsubdiff <> 0 THEN r.rngsubdiff::pg_catalog.regproc::text END, \
NULL::text, NULL::text \
FROM pg_catalog.pg_range r \
JOIN pg_catalog.pg_opclass opc ON opc.oid = r.rngsubopc \
JOIN pg_catalog.pg_namespace opn ON opn.oid = opc.opcnamespace \
LEFT JOIN pg_catalog.pg_collation co ON co.oid = r.rngcollation AND r.rngcollation <> 0 \
LEFT JOIN pg_catalog.pg_namespace con ON con.oid = co.collnamespace \
WHERE r.rngtypid = $1::pg_catalog.oid";
const EXTENSION_SQL: &str = "SELECT e.extversion, n.nspname::text \
FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace \
WHERE e.oid = $1::pg_catalog.oid";
const ROLE_SQL: &str = "SELECT r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, \
r.rolcanlogin, r.rolreplication, r.rolbypassrls, r.rolconnlimit, r.rolvaliduntil::text \
FROM pg_catalog.pg_roles r WHERE r.oid = $1::pg_catalog.oid";
/// Direct memberships only, with the options PostgreSQL 16 records per grant.
const MEMBERSHIPS_SQL: &str =
    "SELECT g.rolname::text, m.admin_option, m.inherit_option, m.set_option \
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid \
WHERE m.member = $1::pg_catalog.oid ORDER BY g.rolname";
const LEGACY_MEMBERSHIPS_SQL: &str = "SELECT g.rolname::text, m.admin_option, true, true \
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid \
WHERE m.member = $1::pg_catalog.oid ORDER BY g.rolname";

/// Direct role membership names and options, kept separate from rendered SQL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PgMembership {
    pub group: String,
    pub admin: bool,
    pub inherit: bool,
    pub set: bool,
}

/// SQL and catalog data needed by Edit, read from one metadata snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PgDefinition {
    pub sql: String,
    pub role_memberships: Vec<PgMembership>,
}

fn membership_grant(member: &str, membership: &PgMembership, version: u32) -> String {
    if version < 160_000 {
        return format!(
            "GRANT {} TO {}{};\n",
            q(&membership.group),
            q(member),
            if membership.admin {
                " WITH ADMIN OPTION"
            } else {
                ""
            }
        );
    }
    format!(
        "GRANT {} TO {} WITH ADMIN {}, INHERIT {}, SET {};\n",
        q(&membership.group),
        q(member),
        if membership.admin { "TRUE" } else { "FALSE" },
        if membership.inherit { "TRUE" } else { "FALSE" },
        if membership.set { "TRUE" } else { "FALSE" },
    )
}

fn domain_checks(name: &str, mut lines: Vec<String>, checks: &[(String, String, bool)]) -> String {
    let mut deferred = String::new();
    for (constraint, definition, validated) in checks {
        if *validated {
            lines.push(format!("  CONSTRAINT {} {definition}", q(constraint)));
        } else {
            // NOT VALID is legal only in ALTER DOMAIN. The native deparser
            // includes it; retain that exact definition and validation state.
            deferred.push_str(&format!(
                "ALTER DOMAIN {name} ADD CONSTRAINT {} {definition};\n",
                q(constraint)
            ));
        }
    }
    format!("{};\n{deferred}", lines.join("\n"))
}

fn q(name: &str) -> String {
    quote_identifier(&Engine::PostgreSql, name)
}

fn qualified(schema: &str, name: &str) -> String {
    format!("{}.{}", q(schema), q(name))
}

async fn rows(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, String> {
    tokio::time::timeout(QUERY_TIMEOUT, client.query(sql, params))
        .await
        .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
        .map_err(catalog_error)
}

async fn one(
    client: &Client,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Row, String> {
    rows(client, sql, params)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| GONE.to_string())
}

fn schema_of(base: &PgBase) -> Result<&str, String> {
    base.scope
        .namespace
        .as_deref()
        .ok_or_else(|| "The object has no schema.".to_string())
}

/// Read the definition of a resolved object as executable SQL, with comments
/// that name anything the server does not let SonicDB reconstruct.
pub async fn read(client: &Client, object: &PgObject) -> Result<String, String> {
    Ok(read_for_edit(client, object).await?.sql)
}

/// Read the SQL and structured membership values together for Edit SQL.
pub async fn read_for_edit(client: &Client, object: &PgObject) -> Result<PgDefinition, String> {
    tokio::time::timeout(
        QUERY_TIMEOUT,
        client.batch_execute(
            "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ; SET LOCAL search_path = pg_catalog",
        ),
    )
    .await
    .map_err(|_| "Reading object metadata from PostgreSQL timed out.")?
    .map_err(catalog_error)?;
    let mut role_memberships = Vec::new();
    let result = definition(client, object, &mut role_memberships).await;
    // Whatever happened, the snapshot ends here. A failure to roll back is
    // reported by the next statement on this connection, which the caller
    // discards after any error.
    let _ = client.batch_execute("ROLLBACK").await;
    result.map(|sql| PgDefinition {
        sql,
        role_memberships,
    })
}

async fn definition(
    client: &Client,
    object: &PgObject,
    memberships: &mut Vec<PgMembership>,
) -> Result<String, String> {
    let oid = object.oid();
    match object {
        PgObject::Routine(_) => {
            let row = one(client, FUNCTION_SQL, &[&oid]).await?;
            let text: String = row.try_get(0).map_err(catalog_error)?;
            Ok(format!("{};\n", text.trim_end()))
        }
        PgObject::Relation { base, .. } => {
            let row = one(
                client,
                DDL_SQL,
                &[&schema_of(base)?.to_string(), &base.identity.name, &1i64],
            )
            .await?;
            let text: String = row.try_get(0).map_err(catalog_error)?;
            Ok(format!("{}\n", text.trim_end()))
        }
        PgObject::Sequence {
            base,
            identity_owned,
        } => sequence(client, base, oid, *identity_owned).await,
        PgObject::Type(base) => type_definition(client, base, oid).await,
        PgObject::Trigger { .. } => {
            let row = one(client, TRIGGER_SQL, &[&oid]).await?;
            let text: String = row.try_get(0).map_err(catalog_error)?;
            let enabled: String = row.try_get(1).map_err(catalog_error)?;
            let note = if enabled == "D" {
                "-- This trigger is currently disabled.\n"
            } else {
                ""
            };
            Ok(format!("{note}{};\n", text.trim_end()))
        }
        PgObject::Constraint { base, .. } => {
            let row = one(client, CONSTRAINT_SQL, &[&oid]).await?;
            let text: String = row.try_get(0).map_err(catalog_error)?;
            Ok(add_constraint(base, &text))
        }
        PgObject::Extension(base) => {
            let row = one(client, EXTENSION_SQL, &[&oid]).await?;
            let version: String = row.try_get(0).map_err(catalog_error)?;
            let schema: String = row.try_get(1).map_err(catalog_error)?;
            Ok(format!(
                "CREATE EXTENSION IF NOT EXISTS {} WITH SCHEMA {} VERSION {};\n",
                q(&base.identity.name),
                q(&schema),
                quote_literal(&version)
            ))
        }
        PgObject::Role(base) => role(client, base, oid, memberships).await,
        PgObject::Entry {
            base,
            group,
            constraint,
        } => {
            if *group == KeyGroup::Indexes {
                let row = one(client, INDEX_SQL, &[&oid]).await?;
                let index: String = row.try_get(0).map_err(catalog_error)?;
                let owner: Option<String> = row.try_get(1).map_err(catalog_error)?;
                return Ok(match (constraint, owner) {
                    (Some(name), Some(def)) => {
                        constraint_index_definition(base, name, &def, &index)
                    }
                    _ => format!("{};\n", index.trim_end()),
                });
            }
            let row = one(client, CONSTRAINT_SQL, &[&oid]).await?;
            let text: String = row.try_get(0).map_err(catalog_error)?;
            Ok(add_constraint(base, &text))
        }
    }
}

fn constraint_index_definition(base: &PgBase, name: &str, definition: &str, index: &str) -> String {
    format!(
        "{}\n{}\n--\n{}\n",
        comment_lines(&format!("This index belongs to constraint {}, which creates it. Run the constraint's\ndefinition rather than the CREATE INDEX statement below.", q(name))),
        add_constraint_named(base, name, definition).trim_end(),
        comment_lines(&format!("{};", index.trim_end())),
    )
}

fn identity_sequence_note(column_path: &str) -> String {
    format!("{}\n", comment_lines(&format!("This sequence belongs to the identity column {column_path}. Recreate or drop it\nby changing that column with ALTER TABLE, not as a separate sequence.")))
}

fn add_constraint(base: &PgBase, definition: &str) -> String {
    add_constraint_named(base, &base.identity.name, definition)
}

fn add_constraint_named(base: &PgBase, constraint_name: &str, definition: &str) -> String {
    let relation = base.scope.relation.as_deref().unwrap_or_default();
    format!(
        "ALTER TABLE {} ADD CONSTRAINT {} {};\n",
        qualified(
            base.scope.namespace.as_deref().unwrap_or_default(),
            relation
        ),
        q(constraint_name),
        definition.trim_end()
    )
}

async fn sequence(
    client: &Client,
    base: &PgBase,
    oid: u32,
    identity_owned: bool,
) -> Result<String, String> {
    // Configuration only: reading a sequence's position would be the one
    // thing that could disturb it, and nothing here calls nextval.
    let row = one(client, SEQUENCE_SQL, &[&oid]).await?;
    let data_type: String = row.try_get(0).map_err(catalog_error)?;
    let text =
        |index: usize| -> Result<String, String> { row.try_get(index).map_err(catalog_error) };
    let cycle: bool = row.try_get(6).map_err(catalog_error)?;
    let name = qualified(schema_of(base)?, &base.identity.name);
    let mut out = format!(
        "CREATE SEQUENCE {name}\n  AS {data_type}\n  START WITH {}\n  INCREMENT BY {}\n  MINVALUE {}\n  MAXVALUE {}\n  CACHE {}\n  {};\n",
        text(1)?,
        text(2)?,
        text(3)?,
        text(4)?,
        text(5)?,
        if cycle { "CYCLE" } else { "NO CYCLE" }
    );
    if let Some(owner) = rows(client, SEQUENCE_OWNER_SQL, &[&oid]).await?.first() {
        let kind: String = owner.try_get(0).map_err(catalog_error)?;
        let schema: String = owner.try_get(1).map_err(catalog_error)?;
        let table: String = owner.try_get(2).map_err(catalog_error)?;
        let column: String = owner.try_get(3).map_err(catalog_error)?;
        let column_path = format!("{}.{}.{}", q(&schema), q(&table), q(&column));
        if identity_owned || kind == "i" {
            out.push_str(&identity_sequence_note(&column_path));
        } else {
            out.push_str(&format!("ALTER SEQUENCE {name} OWNED BY {column_path};\n"));
        }
    }
    Ok(out)
}

async fn type_definition(client: &Client, base: &PgBase, oid: u32) -> Result<String, String> {
    let name = qualified(schema_of(base)?, &base.identity.name);
    match base.identity.kind {
        MetadataKind::Enum => {
            let labels = rows(client, ENUM_SQL, &[&oid]).await?;
            let mut quoted = Vec::with_capacity(labels.len());
            for row in &labels {
                let label: String = row.try_get(0).map_err(catalog_error)?;
                quoted.push(quote_literal(&label));
            }
            Ok(format!(
                "CREATE TYPE {name} AS ENUM ({});\n",
                quoted.join(", ")
            ))
        }
        MetadataKind::Domain => {
            let row = one(client, DOMAIN_SQL, &[&oid]).await?;
            let base_type: String = row.try_get(0).map_err(catalog_error)?;
            let not_null: bool = row.try_get(1).map_err(catalog_error)?;
            let default: Option<String> = row.try_get(2).map_err(catalog_error)?;
            let collation_schema: Option<String> = row.try_get(3).map_err(catalog_error)?;
            let collation: Option<String> = row.try_get(4).map_err(catalog_error)?;
            let mut lines = vec![format!("CREATE DOMAIN {name} AS {base_type}")];
            if let (Some(schema), Some(collation)) = (collation_schema, collation) {
                lines.push(format!("  COLLATE {}", qualified(&schema, &collation)));
            }
            if let Some(default) = default {
                lines.push(format!("  DEFAULT {default}"));
            }
            if not_null {
                lines.push("  NOT NULL".into());
            }
            let mut checks = Vec::new();
            for check in rows(client, DOMAIN_CHECKS_SQL, &[&oid]).await? {
                let constraint: String = check.try_get(0).map_err(catalog_error)?;
                let definition: String = check.try_get(1).map_err(catalog_error)?;
                let validated: bool = check.try_get(2).map_err(catalog_error)?;
                checks.push((constraint, definition, validated));
            }
            Ok(domain_checks(&name, lines, &checks))
        }
        MetadataKind::CompositeType => {
            let attributes = rows(client, COMPOSITE_SQL, &[&oid]).await?;
            let mut lines = Vec::with_capacity(attributes.len());
            for row in &attributes {
                let attribute: String = row.try_get(0).map_err(catalog_error)?;
                let data_type: String = row.try_get(1).map_err(catalog_error)?;
                let collation_schema: Option<String> = row.try_get(2).map_err(catalog_error)?;
                let collation: Option<String> = row.try_get(3).map_err(catalog_error)?;
                let collate = match (collation_schema, collation) {
                    (Some(schema), Some(collation)) => {
                        format!(" COLLATE {}", qualified(&schema, &collation))
                    }
                    _ => String::new(),
                };
                lines.push(format!("  {} {data_type}{collate}", q(&attribute)));
            }
            Ok(format!(
                "CREATE TYPE {name} AS (\n{}\n);\n",
                lines.join(",\n")
            ))
        }
        _ => {
            let range_sql = if base.version >= 140_000 {
                RANGE_SQL
            } else {
                LEGACY_RANGE_SQL
            };
            let row = one(client, range_sql, &[&oid]).await?;
            let subtype: String = row.try_get(0).map_err(catalog_error)?;
            let opclass_schema: String = row.try_get(1).map_err(catalog_error)?;
            let opclass: String = row.try_get(2).map_err(catalog_error)?;
            let default_opclass: bool = row.try_get(3).map_err(catalog_error)?;
            let collation_schema: Option<String> = row.try_get(4).map_err(catalog_error)?;
            let collation: Option<String> = row.try_get(5).map_err(catalog_error)?;
            let canonical: Option<String> = row.try_get(6).map_err(catalog_error)?;
            let subdiff: Option<String> = row.try_get(7).map_err(catalog_error)?;
            let multirange_schema: Option<String> = row.try_get(8).map_err(catalog_error)?;
            let multirange: Option<String> = row.try_get(9).map_err(catalog_error)?;
            let mut options = vec![format!("  SUBTYPE = {subtype}")];
            if !default_opclass {
                options.push(format!(
                    "  SUBTYPE_OPCLASS = {}",
                    qualified(&opclass_schema, &opclass)
                ));
            }
            if let (Some(schema), Some(collation)) = (collation_schema, collation) {
                options.push(format!("  COLLATION = {}", qualified(&schema, &collation)));
            }
            if let Some(canonical) = canonical {
                options.push(format!("  CANONICAL = {canonical}"));
            }
            if let Some(subdiff) = subdiff {
                options.push(format!("  SUBTYPE_DIFF = {subdiff}"));
            }
            if let (Some(multirange_schema), Some(multirange)) = (multirange_schema, multirange) {
                options.push(format!(
                    "  MULTIRANGE_TYPE_NAME = {}",
                    qualified(&multirange_schema, &multirange)
                ));
            }
            Ok(format!(
                "CREATE TYPE {name} AS RANGE (\n{}\n);\n",
                options.join(",\n")
            ))
        }
    }
}

async fn role(
    client: &Client,
    base: &PgBase,
    oid: u32,
    memberships: &mut Vec<PgMembership>,
) -> Result<String, String> {
    let row = one(client, ROLE_SQL, &[&oid]).await?;
    let flag =
        |index: usize, yes: &'static str, no: &'static str| -> Result<&'static str, String> {
            let value: bool = row.try_get(index).map_err(catalog_error)?;
            Ok(if value { yes } else { no })
        };
    let limit: i32 = row.try_get(7).map_err(catalog_error)?;
    let until: Option<String> = row.try_get(8).map_err(catalog_error)?;
    let name = q(&base.identity.name);
    let mut attributes = vec![
        flag(0, "SUPERUSER", "NOSUPERUSER")?.to_string(),
        flag(1, "INHERIT", "NOINHERIT")?.to_string(),
        flag(2, "CREATEROLE", "NOCREATEROLE")?.to_string(),
        flag(3, "CREATEDB", "NOCREATEDB")?.to_string(),
        flag(4, "LOGIN", "NOLOGIN")?.to_string(),
        flag(5, "REPLICATION", "NOREPLICATION")?.to_string(),
        flag(6, "BYPASSRLS", "NOBYPASSRLS")?.to_string(),
        format!("CONNECTION LIMIT {limit}"),
    ];
    if let Some(until) = until {
        attributes.push(format!("VALID UNTIL {}", quote_literal(&until)));
    }
    let mut out = String::from(
        "-- Role attributes and direct memberships. Passwords and password hashes are never read,\n\
-- and object privileges are not part of a role: grant those with GRANT statements.\n",
    );
    out.push_str(&format!(
        "CREATE ROLE {name} WITH\n  {};\n",
        attributes.join("\n  ")
    ));
    let sql = if base.version >= 160_000 {
        MEMBERSHIPS_SQL
    } else {
        LEGACY_MEMBERSHIPS_SQL
    };
    for membership in rows(client, sql, &[&oid]).await? {
        let group: String = membership.try_get(0).map_err(catalog_error)?;
        let admin: bool = membership.try_get(1).map_err(catalog_error)?;
        let inherit: bool = membership.try_get(2).map_err(catalog_error)?;
        let set: bool = membership.try_get(3).map_err(catalog_error)?;
        let membership = PgMembership {
            group,
            admin,
            inherit,
            set,
        };
        out.push_str(&membership_grant(
            &base.identity.name,
            &membership,
            base.version,
        ));
        memberships.push(membership);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statements_are_fixed_text_with_bound_object_ids() {
        for sql in [
            FUNCTION_SQL,
            TRIGGER_SQL,
            CONSTRAINT_SQL,
            INDEX_SQL,
            SEQUENCE_SQL,
            SEQUENCE_OWNER_SQL,
            ENUM_SQL,
            DOMAIN_SQL,
            DOMAIN_CHECKS_SQL,
            COMPOSITE_SQL,
            RANGE_SQL,
            EXTENSION_SQL,
            ROLE_SQL,
            MEMBERSHIPS_SQL,
            LEGACY_MEMBERSHIPS_SQL,
        ] {
            assert!(!sql.contains('{') && !sql.contains('}'), "{sql}");
            assert!(sql.contains("$1::pg_catalog.oid"), "{sql}");
        }
    }

    #[test]
    fn nothing_here_reads_a_secret_or_moves_a_sequence() {
        let everything = [ROLE_SQL, MEMBERSHIPS_SQL, SEQUENCE_SQL, SEQUENCE_OWNER_SQL].join(" ");
        for forbidden in [
            "pg_authid",
            "rolpassword",
            "nextval",
            "setval",
            "last_value",
            "is_called",
            "pg_sequence_last_value",
        ] {
            assert!(!everything.contains(forbidden), "{forbidden}");
        }
    }
}

#[cfg(test)]
mod postgres_regression_tests {
    use super::*;

    #[test]
    fn sequence_identity_notes_contain_every_logical_line() {
        for separator in ["\n", "\r\n", "\r"] {
            let note = identity_sequence_note(&format!(
                "\"public\".\"events{separator}SELECT 99;\".\"id\""
            ));
            for line in note.split(['\n', '\r']).filter(|line| !line.is_empty()) {
                assert!(line.starts_with("--"), "{line:?} in {note:?}");
            }
        }
    }

    #[test]
    fn constraint_index_notes_contain_every_logical_line() {
        for separator in ["\n", "\r\n", "\r"] {
            let base = PgBase {
                scope: super::super::ObjectScope::relation("db", "public", "events"),
                identity: super::super::ObjectIdentity {
                    kind: MetadataKind::Index,
                    name: "idx".into(),
                    signature: None,
                },
                oid: 1,
                version: 160_000,
            };
            let name = format!("key{separator}SELECT 99;");
            let index = format!("CREATE INDEX \"idx{separator}SELECT 98;\" ON public.events(id)");
            let sql = constraint_index_definition(&base, &name, "UNIQUE (id)", &index);
            let (note, rest) = sql.split_once("\nALTER TABLE ").unwrap();
            for text in [note, rest.split_once("\n--\n").unwrap().1] {
                for line in text.split(['\n', '\r']).filter(|line| !line.is_empty()) {
                    assert!(line.starts_with("--"), "{line:?} in {sql:?}");
                }
            }
        }
    }
    #[test]
    fn legacy_membership_grants_use_only_legacy_admin_option() {
        for (admin, expected) in [
            (false, "GRANT \"a TO b\" TO \"team member\";\n"),
            (
                true,
                "GRANT \"a TO b\" TO \"team member\" WITH ADMIN OPTION;\n",
            ),
        ] {
            let membership = PgMembership {
                group: "a TO b".into(),
                admin,
                inherit: true,
                set: true,
            };
            assert_eq!(
                membership_grant("team member", &membership, 150_000),
                expected
            );
        }
    }

    #[test]
    fn domain_unvalidated_checks_are_added_after_create_domain() {
        let name = "\"public\".\"amount\"";
        let sql = domain_checks(
            name,
            vec!["CREATE DOMAIN \"public\".\"amount\" AS integer".into()],
            &[
                ("positive".into(), "CHECK (VALUE > 0)".into(), true),
                (
                    "bounded".into(),
                    "CHECK (VALUE < 100) NOT VALID".into(),
                    false,
                ),
            ],
        );
        assert_eq!(sql, "CREATE DOMAIN \"public\".\"amount\" AS integer\n  CONSTRAINT \"positive\" CHECK (VALUE > 0);\nALTER DOMAIN \"public\".\"amount\" ADD CONSTRAINT \"bounded\" CHECK (VALUE < 100) NOT VALID;\n");
    }
}

#[cfg(test)]
#[path = "postgres_regression_tests.rs"]
mod live_postgres_regression_tests;
