# Table Designer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create and modify PostgreSQL and ClickHouse tables in a dialog that edits columns, types, defaults, keys, foreign keys, checks and indexes, previews the exact SQL, and hands it to an ordinary console to run.

**Architecture:** Rust reads one table's structure fresh from the catalog and returns it as a typed IPC value with per-item `editable` flags. A pure TypeScript layer turns that structure into an editable draft, validates it, and generates CREATE or ALTER scripts by diffing draft against structure, keyed by stable item identities so renames stay renames. The dialog only produces text: **Open in Console** and **Execute** open a new console tab whose ordinary Run path keeps read-only enforcement, the dangerous-SQL confirmation, history, cancellation and tree invalidation. Golden fixtures bridge both sides: Rust writes the structure JSON that Vitest edits, and Vitest writes the SQL that Rust executes on disposable servers.

**Tech Stack:** Rust, tokio-postgres, reqwest, Tauri 2, ts-rs, Vue 3, TypeScript, Vitest, Playwright WebKit, disposable PostgreSQL 16 and ClickHouse 26.3 in Docker. No new runtime dependency.

**Spec:** [Visual table creation and modification](../specs/2026-10-05-table-designer-design.md).

## Global Constraints

- All product UI text, accessible labels, comments, docs and test names are English (`AGENTS.md`). Cyrillic appears only as fixture data.
- No new runtime dependency.
- The designer never executes SQL itself. Execute opens a console tab and runs it through `useQueryExecution().runQuery(tabId, true)`; read-only refusal, `query_safety` confirmation, history, cancellation, Messages and `touches_schema` invalidation stay as they are.
- A table is never dropped and recreated. `DROP … CASCADE` is never emitted.
- Every identifier is quoted with `quoteIdentifier`; comments are escaped literals (`literal` for PostgreSQL, `clickhouseString` for ClickHouse).
- Structure reads are uncached, on the metadata connection (`MetadataManager`), with bound parameters, never on an editor session. They are allowed on read-only profiles; the designer menus are not offered there.
- PostgreSQL 12 or later must not fail a read: catalog columns added in 15 (`indnullsnotdistinct`, `confdelsetcols`) are chosen by `server_version_num`. Live acceptance runs on PostgreSQL 16 and ClickHouse 26.3.
- Designable: PostgreSQL `relkind` `r` and `p` that are not partitions; ClickHouse engines whose name ends in `MergeTree`.
- The discardable metadata cache moves from schema version 6 to 7; nothing else migrates.
- macOS is the only validated platform. Report deterministic checks, live database checks and native-app checks separately.

## Review Focus

- A pure rename of a column, key, foreign key, check or index must produce only `RENAME` statements, never a drop and add of the keys and indexes that use the column; pinned in Tasks 5 and 10.
- Free text in a type, default, expression, predicate, collation, codec or engine clause that contains `;`, a comment, or an unbalanced quote or bracket must be refused before any SQL is shown; pinned in Task 3.
- A table that changed on the server, or a profile whose route changed, between opening the dialog and pressing Execute must open nothing and say why; pinned in Task 8.
- A PostgreSQL name longer than 63 bytes — 32 Cyrillic letters are 64 — must be refused rather than silently truncated by the server; pinned in Task 3.
- A dialog opened on any fixture table and applied without edits must produce zero statements, including identity, generated, collated, expression-indexed and partially indexed columns; pinned in Tasks 5 and 10.

## Files and responsibility boundaries

| Files | Responsibility |
| --- | --- |
| `docs/architecture/ADR/ADR-009-table-designer.md` | The decision that admits a visual table designer |
| `src-tauri/src/metadata/structure/mod.rs` | `TableStructure` and its parts, ts-rs exports |
| `src-tauri/src/metadata/structure/postgres.rs` | Fixed PostgreSQL catalog queries and the reader |
| `src-tauri/src/metadata/structure/clickhouse.rs` | ClickHouse system-table queries and the reader |
| `src-tauri/src/metadata/structure/tests.rs` | Query text, version choice and mapping regressions |
| `src-tauri/src/metadata/structure/live_tests.rs` | Reader acceptance and golden structure JSON |
| `src-tauri/src/metadata/{mod,postgres,clickhouse}.rs`, `src-tauri/src/lib.rs` | Commands and catalog delegation |
| `src-tauri/src/metadata/objects/{mod,postgres_actions,clickhouse}.rs` | `designTable` capability |
| `src-tauri/src/metadata/cache.rs` | Cache schema version 7 |
| `src-tauri/src/metadata/wiring_tests.rs` | Golden scripts run through `execute_query` |
| `src-tauri/src/queries/safety.rs`, `src/queries/safety.ts` | `alterDrop` confirmation |
| `src/designer/model.ts` | Draft types, draft from structure, blank draft, edits |
| `src/designer/validate.ts` | Problems that block SQL |
| `src/designer/script.ts` | `DesignScript` and `DesignWarning` |
| `src/designer/postgresSql.ts`, `src/designer/clickhouseSql.ts` | CREATE and ALTER generation per engine |
| `src/designer/generate.ts` | Engine and mode dispatch |
| `src/designer/useTableDesigner.ts` | Dialog state, load, stale checks, hand-off |
| `src/designer/entry.ts` | Menu id to dialog mode |
| `src/components/TableDesigner.vue` and `Designer*.vue`, `ColumnListPicker.vue` | The dialog |
| `src/styles/table-designer.css` | Dialog layout |
| `src/metadata/{types,api,tree,objectActions}.ts` | API, capability and menu items |
| `src/components/SchemaExplorer.vue`, `src/App.vue` | Opening the dialog; running a handed-off script |
| `tests/designer-*.test.ts`, `tests/use-table-designer.test.ts`, `tests/designerFixtures.ts` | Deterministic frontend tests and golden helper |
| `tests/ui/table-designer.spec.ts` | WebKit acceptance |
| `tests/fixtures/designer/*` | Engine fixtures, golden structure JSON and golden SQL |

---

# Phase A — PostgreSQL

## Task 1: Decision record and the PostgreSQL structure reader

**Files:**
- Create: `docs/architecture/ADR/ADR-009-table-designer.md`
- Modify: `docs/architecture/README.md`, `docs/architecture/ADR/ADR-001-core-architecture.md:127`
- Create: `src-tauri/src/metadata/structure/{mod.rs,postgres.rs,tests.rs,live_tests.rs}`
- Modify: `src-tauri/src/metadata/mod.rs` (module declaration), `src-tauri/src/metadata/postgres.rs` (`query` visibility, `table_structure`), `src-tauri/src/metadata/objects/postgres_catalog.rs:596` (`server_version` visibility)
- Create: `tests/fixtures/designer/postgres.sql`, `tests/fixtures/designer/postgres-orders.json`
- Modify: `.prettierignore`

**Interfaces:**
- Produces: `structure::TableStructure` and its parts below; `structure::postgres::read(client: &tokio_postgres::Client, database: &str, namespace: &str, relation: &str) -> Result<TableStructure, String>`; `structure::postgres::{keys_sql, foreign_keys_sql, indexes_sql}(version: u32) -> &'static str`; `PostgresCatalog::table_structure(&mut self, id: &NodeId) -> Result<TableStructure, String>`; live helpers `structure::live_tests::{postgres_fixture, relation, golden}`.

- [x] **Step 1: Record the decision**

Write `docs/architecture/ADR/ADR-009-table-designer.md`:

```markdown
# ADR-009: A table designer that produces SQL

- **Status:** Accepted
- **Date:** 2026-10-05

## Context

ADR-001 excluded a visual table designer. Daily use against DataGrip showed the cost: SonicDB shows a table's DDL, but every change to a table is written by hand, while DataGrip edits columns, types, defaults, constraints and indexes in a dialog that previews its SQL. The roadmap's Scope Rule admits work prompted by observed friction, so this decision changes that boundary explicitly.

## Decision

SonicDB offers New Table on a PostgreSQL schema or a ClickHouse database, and Modify Table on a PostgreSQL ordinary or partitioned table that is not a partition, and on a ClickHouse MergeTree-family table. The backend reads the table's structure fresh from the catalog. The frontend diffs the edited draft against it and produces CREATE or ALTER statements. The dialog never runs SQL: it hands the script to a new console tab, optionally running it there through the ordinary Run path, so read-only enforcement, the dangerous-SQL confirmation, history, cancellation and tree invalidation are unchanged. Items the form cannot express exactly are shown by their server definition and can only be renamed or dropped. A table is never dropped and recreated, and `DROP … CASCADE` is never emitted.

## Consequences

The designer is not schema migration tooling, a schema diff or an ER editor; those stay excluded. PostgreSQL scripts run as one implicit transaction; ClickHouse scripts run statement by statement and can stop half applied, which the dialog states before running. `ALTER TABLE … DROP` of a column or partition now needs confirmation everywhere, not only in the designer.
```

Add `- [ADR-009 Table Designer](ADR/ADR-009-table-designer.md)` to `docs/architecture/README.md` after ADR-008. In ADR-001 replace the line `- visual table designer;` with `- visual table designer (admitted by ADR-009 on 2026-10-05);`.

- [x] **Step 2: Write the failing query and mapping tests**

Create `src-tauri/src/metadata/structure/tests.rs`:

```rust
use super::postgres::{
    foreign_keys_sql, indexes_sql, keys_sql, CHECKS_SQL, COLUMNS_SQL, CONSTRAINTS_SQL,
    FOREIGN_KEYS_SQL, FOREIGN_KEYS_SQL_BEFORE_15, INDEXES_SQL, INDEXES_SQL_BEFORE_15, KEYS_SQL,
    KEYS_SQL_BEFORE_15, TABLE_SQL,
};
use super::{ForeignKeyAction, IndexPart};

#[test]
fn catalog_columns_from_postgresql_15_are_read_only_from_15() {
    assert_eq!(keys_sql(150000), KEYS_SQL);
    assert_eq!(keys_sql(149999), KEYS_SQL_BEFORE_15);
    assert_eq!(foreign_keys_sql(160004), FOREIGN_KEYS_SQL);
    assert_eq!(foreign_keys_sql(120000), FOREIGN_KEYS_SQL_BEFORE_15);
    assert_eq!(indexes_sql(150000), INDEXES_SQL);
    assert_eq!(indexes_sql(140010), INDEXES_SQL_BEFORE_15);
    for old in [KEYS_SQL_BEFORE_15, INDEXES_SQL_BEFORE_15] {
        assert!(!old.contains("indnullsnotdistinct"));
    }
    assert!(!FOREIGN_KEYS_SQL_BEFORE_15.contains("confdelsetcols"));
    assert!(KEYS_SQL.contains("indnullsnotdistinct"));
    assert!(FOREIGN_KEYS_SQL.contains("confdelsetcols"));
}

#[test]
fn every_statement_binds_its_variable_parts() {
    for sql in [
        TABLE_SQL, COLUMNS_SQL, KEYS_SQL, FOREIGN_KEYS_SQL, CHECKS_SQL, CONSTRAINTS_SQL, INDEXES_SQL,
    ] {
        assert!(sql.contains("$1"), "{sql}");
        assert!(!sql.contains('{') && !sql.contains("format!"), "{sql}");
    }
    assert!(TABLE_SQL.contains("$2"));
}

#[test]
fn foreign_key_actions_follow_pg_constraint_codes() {
    let read = |code| ForeignKeyAction::from_postgres(code).unwrap();
    assert_eq!(read("a"), ForeignKeyAction::NoAction);
    assert_eq!(read("r"), ForeignKeyAction::Restrict);
    assert_eq!(read("c"), ForeignKeyAction::Cascade);
    assert_eq!(read("n"), ForeignKeyAction::SetNull);
    assert_eq!(read("d"), ForeignKeyAction::SetDefault);
    assert!(ForeignKeyAction::from_postgres("x").is_err());
}

#[test]
fn an_index_part_is_a_column_or_an_expression_on_the_wire() {
    assert_eq!(
        serde_json::to_string(&IndexPart::Column("Status".into())).unwrap(),
        r#"{"column":"Status"}"#
    );
    assert_eq!(
        serde_json::to_string(&IndexPart::Expression("lower(\"Status\")".into())).unwrap(),
        r#"{"expression":"lower(\"Status\")"}"#
    );
}
```

- [x] **Step 3: Run the tests to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::structure`
Expected: compile error, `structure` module not found.

- [x] **Step 4: Write the model**

Add `pub(crate) mod structure;` to `src-tauri/src/metadata/mod.rs` next to `pub(crate) mod objects;`. Create `src-tauri/src/metadata/structure/mod.rs`:

```rust
//! A table's structure as the table designer edits it. Read fresh from the
//! catalog on every request and never cached: a designer must diff against
//! the table as it is now. Text is exactly what the server's own deparsers
//! print, so an untouched item compares equal and produces no SQL.

use crate::connections::model::Engine;
use serde::Serialize;

#[cfg(test)]
pub(crate) mod live_tests;
pub(crate) mod postgres;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum IdentityKind {
    Always,
    ByDefault,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ForeignKeyAction {
    NoAction,
    Restrict,
    Cascade,
    SetNull,
    SetDefault,
}

impl ForeignKeyAction {
    /// `pg_constraint.confupdtype` and `confdeltype`.
    pub fn from_postgres(code: &str) -> Result<Self, String> {
        Ok(match code {
            "a" => Self::NoAction,
            "r" => Self::Restrict,
            "c" => Self::Cascade,
            "n" => Self::SetNull,
            "d" => Self::SetDefault,
            _ => return Err("PostgreSQL reported an unknown foreign key action.".into()),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureColumn {
    pub name: String,
    /// `format_type` on PostgreSQL, `system.columns.type` on ClickHouse.
    pub data_type: String,
    /// PostgreSQL only; a ClickHouse column says `Nullable(…)` in its type.
    pub not_null: bool,
    /// ClickHouse: DEFAULT, MATERIALIZED, ALIAS or EPHEMERAL. PostgreSQL: None.
    pub default_kind: Option<String>,
    pub default_expression: Option<String>,
    pub identity: Option<IdentityKind>,
    /// A PostgreSQL stored generated column's expression.
    pub generated: Option<String>,
    /// A PostgreSQL collation that differs from the type's, already quoted.
    pub collation: Option<String>,
    pub comment: Option<String>,
    /// The inside of a ClickHouse `CODEC(…)`.
    pub codec: Option<String>,
    /// Why the server will not let this column be renamed, retyped or dropped.
    pub locked: Option<String>,
}

/// A primary key or a unique key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureKey {
    pub name: String,
    pub primary: bool,
    pub columns: Vec<String>,
    pub definition: String,
    /// False when the key has options the designer cannot express.
    pub editable: bool,
    /// A foreign key elsewhere depends on this key's index.
    pub referenced: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureForeignKey {
    pub name: String,
    pub columns: Vec<String>,
    pub target_namespace: String,
    pub target_table: String,
    pub target_columns: Vec<String>,
    pub on_update: ForeignKeyAction,
    pub on_delete: ForeignKeyAction,
    pub deferrable: bool,
    pub initially_deferred: bool,
    pub definition: String,
    pub editable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureCheck {
    pub name: String,
    pub expression: String,
    pub definition: String,
    pub editable: bool,
}

/// A constraint shown by its definition alone: exclusion constraints and
/// constraint triggers. It can be renamed or dropped, never edited.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureConstraint {
    pub name: String,
    pub definition: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum IndexPart {
    Column(String),
    Expression(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureIndex {
    pub name: String,
    pub unique: bool,
    /// PostgreSQL access method, or a ClickHouse skipping index's TYPE.
    pub method: String,
    pub parts: Vec<IndexPart>,
    pub predicate: Option<String>,
    /// ClickHouse GRANULARITY.
    pub granularity: Option<u32>,
    pub definition: String,
    pub editable: bool,
}

/// What a ClickHouse table's engine clause holds. Shown, not edited.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseTable {
    pub engine_name: String,
    pub engine_clause: String,
    pub sorting_key: String,
    pub primary_key: String,
    pub partition_key: String,
    pub sampling_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TableStructure {
    pub engine: Engine,
    /// The database a console must connect to. ClickHouse: the namespace.
    pub database: String,
    pub namespace: String,
    pub name: String,
    pub comment: Option<String>,
    /// PostgreSQL ALTER needs ownership; ClickHouse checks rights per statement.
    pub owned: bool,
    pub columns: Vec<StructureColumn>,
    pub keys: Vec<StructureKey>,
    pub foreign_keys: Vec<StructureForeignKey>,
    pub checks: Vec<StructureCheck>,
    pub constraints: Vec<StructureConstraint>,
    pub indexes: Vec<StructureIndex>,
    /// `pg_get_partkeydef` of a partitioned parent.
    pub partition_key: Option<String>,
    pub clickhouse: Option<ClickHouseTable>,
}
```

- [x] **Step 5: Write the PostgreSQL queries and reader**

Change `async fn query(` in `src-tauri/src/metadata/postgres.rs` to `pub(in crate::metadata) async fn query(` and `async fn server_version(` in `objects/postgres_catalog.rs` to `pub(in crate::metadata) async fn server_version(`. Create `src-tauri/src/metadata/structure/postgres.rs`:

```rust
//! One PostgreSQL table as the designer edits it. Every variable part is a
//! bound parameter; every expression comes from PostgreSQL's own deparsers.
//! Catalog columns that PostgreSQL 15 added are read only from 15 on.

use super::{
    ForeignKeyAction, IdentityKind, IndexPart, StructureCheck, StructureColumn,
    StructureConstraint, StructureForeignKey, StructureIndex, StructureKey, TableStructure,
};
use crate::connections::model::Engine;
use crate::metadata::objects::postgres_catalog::server_version;
use crate::metadata::postgres::query;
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
pub const CONSTRAINTS_SQL: &str = "SELECT k.conname::text, pg_catalog.pg_get_constraintdef(k.oid, true) \
FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = $1 AND k.contype IN ('x','t') AND k.conparentid = 0 ORDER BY k.conname";

/// Indexes no constraint owns. An index is editable only when the form can
/// express all of it: no INCLUDE, storage options, ordering options or
/// operator class other than the default, and no collation beyond the key's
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
            "(i.indnatts = i.indnkeyatts AND ic.reloptions IS NULL",
            $nulls,
            " AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(i.indoption::int2[]) o WHERE o <> 0)",
            " AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(i.indclass::oid[]) oc ",
            "JOIN pg_catalog.pg_opclass op ON op.oid = oc WHERE NOT op.opcdefault)",
            " AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(i.indcollation::oid[], i.indkey::int2[]) WITH ORDINALITY x(coll, attnum, ord) ",
            "LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.attnum AND x.attnum > 0 ",
            "WHERE x.ord <= i.indnkeyatts AND x.coll <> 0 ",
            "AND x.coll <> CASE WHEN x.attnum = 0 THEN 100 ELSE a.attcollation END)) ",
            "FROM pg_catalog.pg_index i ",
            "JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid ",
            "JOIN pg_catalog.pg_am am ON am.oid = ic.relam ",
            "WHERE i.indrelid = $1 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k ",
            "WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid) ",
            "ORDER BY ic.relname"
        )
    };
}
pub const INDEXES_SQL: &str = indexes_sql!(" AND NOT i.indnullsnotdistinct");
pub const INDEXES_SQL_BEFORE_15: &str = indexes_sql!("");

const PG15: u32 = 150000;
pub fn keys_sql(version: u32) -> &'static str {
    if version >= PG15 { KEYS_SQL } else { KEYS_SQL_BEFORE_15 }
}
pub fn foreign_keys_sql(version: u32) -> &'static str {
    if version >= PG15 { FOREIGN_KEYS_SQL } else { FOREIGN_KEYS_SQL_BEFORE_15 }
}
pub fn indexes_sql(version: u32) -> &'static str {
    if version >= PG15 { INDEXES_SQL } else { INDEXES_SQL_BEFORE_15 }
}

const NOT_DESIGNABLE: &str =
    "Only ordinary and partitioned tables can be opened in the table designer.";

pub async fn read(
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
    let oid: u32 = table.get(0);
    let relkind: String = table.get(1);
    if relkind != "r" && relkind != "p" {
        return Err(NOT_DESIGNABLE.into());
    }
    if table.get::<_, bool>(2) {
        return Err("This table is a partition. Modify its partitioned parent instead.".into());
    }
    let columns = query(client, COLUMNS_SQL, &[&oid])
        .await?
        .into_iter()
        .map(|row| StructureColumn {
            name: row.get(0),
            data_type: row.get(1),
            not_null: row.get(2),
            default_kind: None,
            default_expression: row.get(3),
            identity: match row.get::<_, String>(4).as_str() {
                "a" => Some(IdentityKind::Always),
                "d" => Some(IdentityKind::ByDefault),
                _ => None,
            },
            generated: row.get(5),
            collation: row.get(6),
            comment: row.get(7),
            codec: None,
            locked: row
                .get::<_, bool>(8)
                .then(|| "This column is inherited from a parent table.".to_string()),
        })
        .collect();
    let keys = query(client, keys_sql(version), &[&oid])
        .await?
        .into_iter()
        .map(|row| StructureKey {
            name: row.get(0),
            primary: row.get(1),
            columns: row.get(2),
            definition: row.get(3),
            editable: row.get(4),
            referenced: row.get(5),
        })
        .collect();
    let mut foreign_keys = Vec::new();
    for row in query(client, foreign_keys_sql(version), &[&oid]).await? {
        foreign_keys.push(StructureForeignKey {
            name: row.get(0),
            columns: row.get(1),
            target_namespace: row.get(2),
            target_table: row.get(3),
            target_columns: row.get(4),
            on_update: ForeignKeyAction::from_postgres(&row.get::<_, String>(5))?,
            on_delete: ForeignKeyAction::from_postgres(&row.get::<_, String>(6))?,
            deferrable: row.get(7),
            initially_deferred: row.get(8),
            definition: row.get(9),
            editable: row.get(10),
        });
    }
    let checks = query(client, CHECKS_SQL, &[&oid])
        .await?
        .into_iter()
        .map(|row| StructureCheck {
            name: row.get(0),
            expression: row.get(1),
            definition: row.get(2),
            editable: row.get(3),
        })
        .collect();
    let constraints = query(client, CONSTRAINTS_SQL, &[&oid])
        .await?
        .into_iter()
        .map(|row| StructureConstraint {
            name: row.get(0),
            definition: row.get(1),
        })
        .collect();
    let indexes = query(client, indexes_sql(version), &[&oid])
        .await?
        .into_iter()
        .map(|row| {
            let names: Vec<String> = row.get(3);
            let expressions: Vec<String> = row.get(4);
            StructureIndex {
                name: row.get(0),
                unique: row.get(1),
                method: row.get(2),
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
                predicate: row.get(5),
                granularity: None,
                definition: row.get(6),
                editable: row.get(7),
            }
        })
        .collect();
    Ok(TableStructure {
        engine: Engine::PostgreSql,
        database: database.to_string(),
        namespace: namespace.to_string(),
        name: relation.to_string(),
        comment: table.get(3),
        owned: table.get(4),
        columns,
        keys,
        foreign_keys,
        checks,
        constraints,
        indexes,
        partition_key: table.get(5),
        clickhouse: None,
    })
}
```

Add to `impl PostgresCatalog` in `src-tauri/src/metadata/postgres.rs`, next to `relation`:

```rust
    /// One table's structure for the designer, read uncached in its own database.
    pub async fn table_structure(
        &mut self,
        id: &NodeId,
    ) -> Result<super::structure::TableStructure, String> {
        let NodeId::Relation { database, namespace, relation } = id else {
            return Err("Only a table can be opened in the table designer.".into());
        };
        let name = database.clone().unwrap_or_else(|| self.draft.database.clone());
        let client = self.client(database.as_deref()).await?;
        super::structure::postgres::read(client, &name, namespace, relation).await
    }
```

- [x] **Step 6: Run the deterministic tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::structure`
Expected: 4 passed (live tests are ignored).

- [x] **Step 7: Write the PostgreSQL fixture and the failing live tests**

Create `tests/fixtures/designer/postgres.sql`:

```sql
DROP SCHEMA IF EXISTS designer_fixture CASCADE;
CREATE SCHEMA designer_fixture;
CREATE TABLE designer_fixture.customers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email text NOT NULL
);
CREATE TABLE designer_fixture.orders (
    id bigint GENERATED BY DEFAULT AS IDENTITY,
    customer_id bigint NOT NULL,
    "Status" text DEFAULT 'new' NOT NULL,
    total numeric(12,2) DEFAULT 0 NOT NULL,
    note text COLLATE "C",
    created_at timestamptz DEFAULT now() NOT NULL,
    total_cents bigint GENERATED ALWAYS AS ((total * 100)::bigint) STORED,
    "заметка" varchar(40),
    CONSTRAINT orders_pkey PRIMARY KEY (id),
    CONSTRAINT orders_total_check CHECK (total >= 0),
    CONSTRAINT orders_customer_fkey FOREIGN KEY (customer_id)
        REFERENCES designer_fixture.customers (id) ON DELETE CASCADE,
    CONSTRAINT orders_note_unique UNIQUE (note) DEFERRABLE
);
COMMENT ON TABLE designer_fixture.orders IS 'Customer orders';
COMMENT ON COLUMN designer_fixture.orders.total IS 'Gross, it''s in EUR';
CREATE INDEX orders_created_idx ON designer_fixture.orders (created_at);
CREATE INDEX orders_status_lower_idx ON designer_fixture.orders (lower("Status")) WHERE total > 0;
CREATE INDEX orders_note_pattern_idx ON designer_fixture.orders (note text_pattern_ops);
CREATE TABLE designer_fixture.order_lines (
    order_id bigint REFERENCES designer_fixture.orders (id),
    line integer NOT NULL
);
CREATE TABLE designer_fixture.bookings (
    during tstzrange NOT NULL,
    EXCLUDE USING gist (during WITH &&)
);
CREATE TABLE designer_fixture.events (id bigint NOT NULL, at date NOT NULL) PARTITION BY RANGE (at);
CREATE TABLE designer_fixture.events_2026 PARTITION OF designer_fixture.events
    FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE VIEW designer_fixture.order_view AS SELECT id FROM designer_fixture.orders;
```

Add the line `tests/fixtures/designer` to `.prettierignore`: the Rust writer owns the JSON layout. Create `src-tauri/src/metadata/structure/live_tests.rs`:

```rust
//! The designer's reading of real tables on disposable servers. Run with
//! `bash scripts/test-connections-live.sh --server live_designer_`. Set
//! SONICDB_UPDATE_DESIGNER_FIXTURES=1 to rewrite a golden file, then review
//! its diff by hand before committing it.

use super::{IdentityKind, IndexPart, TableStructure};
use crate::connections::model::{ConnectionDraft, TlsMode};
use crate::metadata::model::NodeId;
use crate::metadata::postgres::PostgresCatalog;

const POSTGRES_FIXTURE: &str = include_str!("../../../../tests/fixtures/designer/postgres.sql");
const PASSWORD: &str = "sonicdb-test-only";
pub(crate) const DATABASE: &str = "sonicdb";

pub(crate) fn postgres_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT").unwrap().parse().unwrap();
    draft.username = "sonicdb".into();
    draft.database = DATABASE.into();
    draft.tls_mode = TlsMode::Disable;
    draft
}

pub(crate) async fn postgres_fixture() -> PostgresCatalog {
    let mut catalog = PostgresCatalog::connect(&postgres_draft(), PASSWORD).await.unwrap();
    catalog.client(None).await.unwrap().batch_execute(POSTGRES_FIXTURE).await.unwrap();
    catalog
}

pub(crate) fn relation(name: &str) -> NodeId {
    NodeId::Relation {
        database: Some(DATABASE.into()),
        namespace: "designer_fixture".into(),
        relation: name.into(),
    }
}

/// Compare with a committed golden file, or rewrite it when asked to.
pub(crate) fn golden(name: &str, structure: &TableStructure) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/designer")
        .join(name);
    let actual = serde_json::to_string_pretty(structure).unwrap() + "\n";
    if std::env::var_os("SONICDB_UPDATE_DESIGNER_FIXTURES").is_some() {
        std::fs::write(&path, &actual).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(actual, expected, "{name} differs; rewrite it with SONICDB_UPDATE_DESIGNER_FIXTURES=1 and review the diff");
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_reads_columns_keys_and_indexes_exactly() {
    let mut catalog = postgres_fixture().await;
    let orders = catalog.table_structure(&relation("orders")).await.unwrap();
    let names: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        ["id", "customer_id", "Status", "total", "note", "created_at", "total_cents", "заметка"]
    );
    let column = |name: &str| orders.columns.iter().find(|c| c.name == name).unwrap();
    assert_eq!(column("id").identity, Some(IdentityKind::ByDefault));
    assert_eq!(column("id").default_expression, None);
    assert_eq!(column("Status").default_expression.as_deref(), Some("'new'::text"));
    assert_eq!(column("note").collation.as_deref(), Some("pg_catalog.\"C\""));
    assert!(column("total_cents").generated.is_some());
    assert_eq!(column("total_cents").default_expression, None);
    assert_eq!(column("total").comment.as_deref(), Some("Gross, it's in EUR"));
    assert_eq!(column("заметка").data_type, "character varying(40)");
    assert_eq!(orders.comment.as_deref(), Some("Customer orders"));
    assert!(orders.owned);

    let key = |name: &str| orders.keys.iter().find(|k| k.name == name).unwrap();
    assert!(key("orders_pkey").primary && key("orders_pkey").editable);
    assert!(key("orders_pkey").referenced, "order_lines references it");
    assert!(!key("orders_note_unique").editable, "DEFERRABLE is not expressible");
    assert_eq!(orders.foreign_keys[0].on_delete, super::ForeignKeyAction::Cascade);
    assert!(orders.foreign_keys[0].editable);
    assert_eq!(orders.checks[0].name, "orders_total_check");

    let index = |name: &str| orders.indexes.iter().find(|i| i.name == name).unwrap();
    assert_eq!(index("orders_created_idx").parts, [IndexPart::Column("created_at".into())]);
    assert!(index("orders_created_idx").editable);
    assert!(matches!(&index("orders_status_lower_idx").parts[..], [IndexPart::Expression(_)]));
    assert!(index("orders_status_lower_idx").predicate.is_some());
    assert!(index("orders_status_lower_idx").editable);
    assert!(!index("orders_note_pattern_idx").editable, "an operator class is not expressible");
    assert!(orders.indexes.iter().all(|i| i.name != "orders_pkey"), "constraint indexes are keys");
    golden("postgres-orders.json", &orders);

    let bookings = catalog.table_structure(&relation("bookings")).await.unwrap();
    assert_eq!(bookings.constraints.len(), 1);
    let events = catalog.table_structure(&relation("events")).await.unwrap();
    assert_eq!(events.partition_key.as_deref(), Some("RANGE (at)"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_refuses_partitions_views_and_missing_tables() {
    let mut catalog = postgres_fixture().await;
    for (name, expected) in [
        ("events_2026", "partition"),
        ("order_view", "ordinary and partitioned tables"),
        ("no_such_table", "no longer exists"),
    ] {
        let error = catalog.table_structure(&relation(name)).await.unwrap_err();
        assert!(error.contains(expected), "{name}: {error}");
    }
}
```

- [x] **Step 8: Run the live tests to see the golden file missing, then write it**

Run: `bash scripts/test-connections-live.sh --server live_designer_postgres`
Expected: the first test fails at `golden` because `postgres-orders.json` does not exist; the refusal test passes.

Run: `SONICDB_UPDATE_DESIGNER_FIXTURES=1 bash scripts/test-connections-live.sh --server live_designer_postgres_reads`
Then read `tests/fixtures/designer/postgres-orders.json` by hand against the fixture: eight columns in order, `keys` with `orders_pkey` first, editable flags as asserted, `partitionKey` null.

Run: `bash scripts/test-connections-live.sh --server live_designer_postgres`
Expected: 2 passed.

- [x] **Step 9: Commit**

```bash
git add .prettierignore docs/architecture src-tauri/src/metadata tests/fixtures/designer
git commit -m "feat: read PostgreSQL table structure for the table designer"
```

## Task 2: Structure commands, the designTable capability and the frontend API

**Files:**
- Modify: `src-tauri/src/metadata/mod.rs` (manager methods, commands), `src-tauri/src/lib.rs` (registration), `src-tauri/src/metadata/structure/postgres.rs` (types query)
- Modify: `src-tauri/src/metadata/objects/mod.rs` (`ObjectCapabilities.design_table`), `objects/postgres_actions.rs` (`relation_capabilities`), every `ObjectCapabilities { … }` literal
- Modify: `src-tauri/src/metadata/cache.rs` (version 7)
- Modify: `src-tauri/src/metadata/wiring_tests.rs`
- Generated: `src/ipc/generated/*`
- Modify: `src/metadata/{types,api,tree}.ts`, typed `MetadataApi` fakes under `tests/`

**Interfaces:**
- Consumes: Task 1's `TableStructure`, `PostgresCatalog::table_structure`.
- Produces: commands `metadata_table_structure(profileId: string, nodeId: string): TableStructure` and `metadata_column_types(profileId: string, database: string): string[]`; `ObjectCapabilities.designTable: boolean`; `MetadataApi.tableStructure(profileId, nodeId)`, `MetadataApi.columnTypes(profileId, database)`; `SchemaTree.tableStructure`, `SchemaTree.columnTypes`, `SchemaTree.listing(profileId: string, parentId: string): Promise<MetadataNode[]>`.

- [x] **Step 1: Write the failing backend tests**

Append to `src-tauri/src/metadata/wiring_tests.rs`:

```rust
#[tokio::test]
async fn table_structure_refuses_a_node_that_is_not_a_table_before_any_network_access() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = saved_profile(&app, offline_draft(Engine::PostgreSql, true)).await;
    let schema = NodeId::Namespace { database: Some("shop".into()), namespace: "public".into() }.encode();
    for node in [schema, "not a node id".to_string()] {
        let error = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            super::metadata_table_structure(app.clone(), app.state(), profile.clone(), node),
        )
        .await
        .expect("a refusal must not wait on the network")
        .unwrap_err();
        assert!(!error.contains("reach"), "{error}");
    }
    // A table on a read-only profile is read like Show DDL: it fails here only
    // because nothing listens on the port.
    let table = NodeId::Relation {
        database: Some("shop".into()),
        namespace: "public".into(),
        relation: "orders".into(),
    }
    .encode();
    let error = super::metadata_table_structure(app.clone(), app.state(), profile, table)
        .await
        .unwrap_err();
    assert!(!error.contains("read-only"), "{error}");
}
```

Append to the `tests` module in `src-tauri/src/metadata/objects/postgres_actions.rs`:

```rust
    #[test]
    fn only_ordinary_and_partitioned_tables_open_in_the_designer() {
        for (relkind, designable) in [("r", true), ("p", true), ("v", false), ("m", false), ("f", false)] {
            assert_eq!(relation_capabilities(relkind).design_table, designable, "{relkind}");
        }
    }
```

In `src-tauri/src/metadata/cache.rs`, change the existing old-schema test that sets `user_version` to 5 so it sets 6, proving a version-6 cache is rebuilt.

- [x] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::`
Expected: compile errors for `metadata_table_structure` and `design_table`.

- [x] **Step 3: Implement the capability, the cache version and the commands**

In `objects/mod.rs` add to `ObjectCapabilities`, after `drop_sql`:

```rust
    /// Whether New/Modify Table may open this node in the table designer.
    #[serde(default)]
    pub design_table: bool,
```

Set `design_table: false` in every other `ObjectCapabilities { … }` literal (`grep -rn "ObjectCapabilities {" src-tauri/src`), including `objects::clickhouse::relation_capabilities()`: ClickHouse tables are not designable until Task 9. In `postgres_actions::relation_capabilities` set `design_table: matches!(relkind, "r" | "p")`. In `cache.rs` set `SCHEMA_VERSION` to 7 and the `PRAGMA user_version = 6;` literal to `7`.

Add to `structure/postgres.rs`:

```rust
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
```

Add `PostgresCatalog::column_types(&mut self, database: &str)` that calls it on `self.client(Some(database))`. In `metadata/mod.rs` add, after `relation`:

```rust
    /// One table's structure for the designer, read uncached. A node that is
    /// not a table is refused before a connection is leased. Read-only
    /// profiles may read it, as they may read DDL.
    pub async fn table_structure<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
    ) -> Result<structure::TableStructure, String> {
        crate::connections::model::validate_id(&profile)?;
        let id = model::NodeId::parse(&node)?;
        if !matches!(id, model::NodeId::Relation { .. }) {
            return Err("Only a table can be opened in the table designer.".into());
        }
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.table_structure(&id).await,
                Some(Catalog::ClickHouse(_)) => {
                    Err("The ClickHouse table designer is not available yet.".into())
                }
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }

    /// Type names the server offers, for the designer's suggestions.
    pub async fn column_types<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        database: String,
    ) -> Result<Vec<String>, String> {
        crate::connections::model::validate_id(&profile)?;
        self.until_disconnected(&profile, async {
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.column_types(&database).await,
                Some(Catalog::ClickHouse(_)) => Ok(Vec::new()),
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }
```

Add the commands beside `metadata_relation`:

```rust
/// One table's structure for the table designer, read fresh.
#[tauri::command]
pub async fn metadata_table_structure<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
) -> Result<structure::TableStructure, String> {
    state.inner().clone().table_structure(app, profile_id, node_id).await
}

/// Type names for the table designer's suggestions.
#[tauri::command]
pub async fn metadata_column_types<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    database: String,
) -> Result<Vec<String>, String> {
    state.inner().clone().column_types(app, profile_id, database).await
}
```

Register both in `src-tauri/src/lib.rs` after `metadata::metadata_relation,`.

- [x] **Step 4: Run the backend tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::`
Expected: all pass, including the cache rebuild from version 6.

- [x] **Step 5: Regenerate the IPC contract and extend the frontend API**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings` then `node scripts/generate-ipc.mjs`. Review the new files (`TableStructure.ts`, `StructureColumn.ts`, `StructureKey.ts`, `StructureForeignKey.ts`, `StructureCheck.ts`, `StructureConstraint.ts`, `StructureIndex.ts`, `IndexPart.ts`, `IdentityKind.ts`, `ForeignKeyAction.ts`, `ClickHouseTable.ts`, `Warning.ts` unchanged) and the two new entries in `src/ipc/generated/commands.ts`.

In `src/metadata/types.ts` add `designTable: boolean;` to `ObjectCapabilities`, add `import type { TableStructure } from "../ipc/generated/TableStructure";` and these members to `MetadataApi`:

```ts
  /** One table's structure for the designer, read fresh from the server. */
  tableStructure(profileId: string, nodeId: string): Promise<TableStructure>;
  /** Type names the server offers, for the designer's suggestions. */
  columnTypes(profileId: string, database: string): Promise<string[]>;
```

In `src/metadata/api.ts` implement them with `invoke("metadata_table_structure", { profileId, nodeId })` and `invoke("metadata_column_types", { profileId, database })`, each behind `if (!isTauri()) desktopOnly();`. In `src/metadata/tree.ts` add to `SchemaTree`:

```ts
  /** A table's structure for the designer; never cached. */
  tableStructure(profileId: string, id: string): Promise<TableStructure> {
    return this.api.tableStructure(profileId, id);
  }

  columnTypes(profileId: string, database: string): Promise<string[]> {
    return this.api.columnTypes(profileId, database);
  }

  /** One level's nodes without opening it in the tree, for suggestions. */
  async listing(profileId: string, parentId: string): Promise<MetadataNode[]> {
    return (await this.api.children(profileId, parentId, false)).nodes;
  }
```

Find every typed fake with `grep -rln "objectSql" tests` and give each `tableStructure: () => Promise.reject(new Error("unused"))` and `columnTypes: async () => []`. Add `designTable: false` to every capabilities literal in `tests/` (`grep -rn "dropSql:" tests`).

- [x] **Step 6: Run the frontend contract tests**

Run: `node scripts/check.mjs --ipc && npm run test -- tests/ipc-contract.test.ts tests/ipc-arguments.test.ts tests/metadata-tree.test.ts tests/database-objects.test.ts && npm run typecheck:tests`
Expected: all pass.

- [x] **Step 7: Commit**

```bash
git add src-tauri/src src/ipc/generated src/metadata tests
git commit -m "feat: serve table structure and the designTable capability over IPC"
```

## Task 3: The draft model and its validation

**Files:**
- Create: `src/designer/model.ts`, `src/designer/validate.ts`
- Create: `tests/designer-model.test.ts`, `tests/designer-validate.test.ts`, `tests/designerFixtures.ts`

**Interfaces:**
- Consumes: generated `TableStructure`, `IdentityKind`, `ForeignKeyAction`; `builtinsFor` from `src/editor/sqlBuiltins.ts`.
- Produces (model.ts): `DefaultKind`, `ColumnDraft`, `KeyDraft`, `ForeignKeyDraft`, `CheckDraft`, `IndexPartDraft`, `IndexDraft`, `ConstraintDraft`, `ClickHouseDraft`, `TableDraft`; `draftFromStructure(structure: TableStructure): TableDraft`; `blankDraft(engine: Engine, database: string, namespace: string): TableDraft`; `addColumn(draft): ColumnDraft`; `removeColumn(draft, uid: number): void`; `restoreColumn(draft, uid): void`; `moveColumn(draft, uid, delta: -1 | 1): void`; `canMoveColumn(draft, uid, delta): boolean`; `addKey(draft, primary: boolean): KeyDraft`; `addForeignKey(draft): ForeignKeyDraft`; `addCheck(draft): CheckDraft`; `addIndex(draft): IndexDraft`; `removeItem(draft, list: ItemList, uid): void`; `restoreItem(draft, list, uid): void`; `columnName(draft, uid): string`; `fallbackTypes(engine): string[]`; `type ItemList = "keys" | "foreignKeys" | "checks" | "indexes" | "constraints"`.
- Produces (validate.ts): `DesignProblem { field: string; message: string }`; `validateDraft(draft: TableDraft, original: TableStructure | null): DesignProblem[]`; `expressionProblem(text: string, engine: Engine): string | null`.
- Produces (designerFixtures.ts): `designerFixture(name: string): string`, `designerStructure(name: string): TableStructure`, `expectGolden(name: string, actual: string): void`.

- [x] **Step 1: Write the golden helper**

Create `tests/designerFixtures.ts`:

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";
import type { TableStructure } from "../src/ipc/generated/TableStructure";

const url = (name: string) =>
  new URL(`./fixtures/designer/${name}`, import.meta.url);

export const designerFixture = (name: string) =>
  readFileSync(url(name), "utf8");

/** Structure JSON written by the Rust live tests against a real server. */
export const designerStructure = (name: string): TableStructure =>
  JSON.parse(designerFixture(name)) as TableStructure;

/**
 * Compare generated SQL with a committed script the Rust live tests execute.
 * SONICDB_UPDATE_DESIGNER_FIXTURES=1 rewrites it; review that diff by hand.
 */
export function expectGolden(name: string, actual: string) {
  if (process.env.SONICDB_UPDATE_DESIGNER_FIXTURES) {
    writeFileSync(url(name), actual);
    return;
  }
  expect(actual).toBe(designerFixture(name));
}
```

- [x] **Step 2: Write the failing model tests**

Create `tests/designer-model.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  addColumn,
  addIndex,
  blankDraft,
  canMoveColumn,
  columnName,
  draftFromStructure,
  removeColumn,
  removeItem,
} from "../src/designer/model";
import { designerStructure } from "./designerFixtures";

const orders = () => draftFromStructure(designerStructure("postgres-orders.json"));
const column = (draft: ReturnType<typeof orders>, name: string) =>
  draft.columns.find((item) => item.original === name)!;

describe("a draft read from the server", () => {
  it("refers to columns by identity, so a rename keeps every reference", () => {
    const draft = orders();
    const status = column(draft, "Status");
    status.name = "state";
    const index = draft.indexes.find((item) => item.name === "orders_created_idx")!;
    expect(index.parts).toEqual([{ column: column(draft, "created_at").uid }]);
    const key = draft.keys.find((item) => item.primary)!;
    expect(key.columns.map((uid) => columnName(draft, uid))).toEqual(["id"]);
    expect(columnName(draft, status.uid)).toBe("state");
  });

  it("keeps an expression part as text and server values unchanged", () => {
    const draft = orders();
    const lower = draft.indexes.find((item) => item.name === "orders_status_lower_idx")!;
    expect(lower.parts).toHaveLength(1);
    expect("expression" in lower.parts[0]!).toBe(true);
    expect(column(draft, "Status").defaultExpression).toBe("'new'::text");
    expect(column(draft, "id").identity).toBe("byDefault");
  });

  it("marks an existing column dropped with the keys and indexes that use it", () => {
    const draft = orders();
    removeColumn(draft, column(draft, "note").uid);
    expect(column(draft, "note").dropped).toBe(true);
    expect(draft.keys.find((item) => item.name === "orders_note_unique")!.dropped).toBe(true);
    expect(draft.indexes.find((item) => item.name === "orders_note_pattern_idx")!.dropped).toBe(true);
    expect(draft.keys.find((item) => item.primary)!.dropped).toBe(false);
  });

  it("removes a new item outright instead of marking it", () => {
    const draft = orders();
    const added = addColumn(draft);
    const index = addIndex(draft);
    index.parts = [{ column: added.uid }];
    removeColumn(draft, added.uid);
    expect(draft.columns.some((item) => item.uid === added.uid)).toBe(false);
    expect(index.parts).toEqual([]);
    removeItem(draft, "indexes", index.uid);
    expect(draft.indexes.some((item) => item.uid === index.uid)).toBe(false);
  });

  it("moves only new PostgreSQL columns, and only among new ones", () => {
    const draft = orders();
    const first = addColumn(draft);
    const second = addColumn(draft);
    expect(canMoveColumn(draft, second.uid, -1)).toBe(true);
    expect(canMoveColumn(draft, first.uid, -1)).toBe(false);
    expect(canMoveColumn(draft, column(draft, "note").uid, 1)).toBe(false);
  });
});

describe("a blank draft", () => {
  it("starts PostgreSQL with an identity primary key and ClickHouse with ORDER BY id", () => {
    const pg = blankDraft("postgresql", "sonicdb", "public");
    expect(pg.columns[0]).toMatchObject({ name: "id", dataType: "bigint", identity: "always", notNull: true });
    expect(pg.keys[0]).toMatchObject({ primary: true, columns: [pg.columns[0]!.uid] });
    const ch = blankDraft("clickhouse", "analytics", "analytics");
    expect(ch.columns[0]).toMatchObject({ name: "id", dataType: "UInt64" });
    expect(ch.clickhouse).toMatchObject({ engine: "MergeTree", orderBy: "id" });
    expect(ch.keys).toEqual([]);
  });
});
```

- [x] **Step 3: Write the failing validation tests**

Create `tests/designer-validate.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { addColumn, addForeignKey, addKey, blankDraft, draftFromStructure } from "../src/designer/model";
import { expressionProblem, validateDraft } from "../src/designer/validate";
import { designerStructure } from "./designerFixtures";

const fresh = () => {
  const draft = blankDraft("postgresql", "sonicdb", "public");
  draft.name = "invoices";
  return draft;
};
const messages = (draft: ReturnType<typeof fresh>) =>
  validateDraft(draft, null).map((problem) => `${problem.field}: ${problem.message}`);

describe("expression text", () => {
  it.each([
    ["1; DROP TABLE users", "semicolon"],
    ["now() -- tomorrow", "Comments"],
    ["now() /* tomorrow */", "Comments"],
    ["'open", "quote"],
    ["lower(name", "Brackets"],
    ["(a))", "Brackets"],
    ["$$body", "dollar"],
  ])("refuses %s", (text, reason) => {
    expect(expressionProblem(text, "postgresql")).toContain(reason);
  });

  it.each([
    "'it''s ; fine'",
    "E'a\\'b'",
    '"weird;name" + 1',
    "$tag$ -- ; $tag$",
    "numeric(12,2)",
    "ARRAY[1, 2]",
  ])("accepts %s", (text) => {
    expect(expressionProblem(text, "postgresql")).toBeNull();
  });

  it("knows ClickHouse backticks, backslash escapes and # comments", () => {
    expect(expressionProblem("`a;b` + 1", "clickhouse")).toBeNull();
    expect(expressionProblem("'a\\'b'", "clickhouse")).toBeNull();
    expect(expressionProblem("1 # note", "clickhouse")).toContain("Comments");
  });
});

describe("a draft", () => {
  it("is valid as a named blank table", () => {
    expect(messages(fresh())).toEqual([]);
  });

  it("refuses PostgreSQL names the server would truncate", () => {
    const draft = fresh();
    draft.name = "т".repeat(32);
    expect(messages(draft)).toEqual([
      "name: PostgreSQL limits names to 63 bytes; this one is 64 and would be cut short.",
    ]);
  });

  it("refuses empty and duplicate column names", () => {
    const draft = fresh();
    addColumn(draft).name = "id";
    addColumn(draft);
    expect(messages(draft).join("\n")).toMatch(/Another column is named "id"/);
    expect(messages(draft).join("\n")).toMatch(/Name the column/);
  });

  it("refuses an identity that is not an integer or also has a default", () => {
    const draft = fresh();
    draft.columns[0]!.dataType = "text";
    draft.columns[0]!.defaultExpression = "'x'";
    const text = messages(draft).join("\n");
    expect(text).toMatch(/identity column needs smallint, integer or bigint/);
    expect(text).toMatch(/identity column cannot also have a default/);
  });

  it("refuses two primary keys, an empty key and mismatched foreign key columns", () => {
    const draft = fresh();
    addKey(draft, true);
    const fk = addForeignKey(draft);
    fk.columns = [draft.columns[0]!.uid];
    fk.targetTable = "orders";
    fk.targetColumns = ["id", "customer_id"];
    const text = messages(draft).join("\n");
    expect(text).toMatch(/only one primary key/);
    expect(text).toMatch(/Choose at least one column/);
    expect(text).toMatch(/1 column but references 2/);
  });

  it("refuses changes the server cannot make to existing columns", () => {
    const original = designerStructure("postgres-orders.json");
    const draft = draftFromStructure(original);
    draft.columns.find((item) => item.original === "total_cents")!.generated = "total";
    expect(validateDraft(draft, original).map((problem) => problem.message)).toContain(
      "PostgreSQL cannot change a generated column's expression here. Drop the column and add it again.",
    );
  });
});
```

- [x] **Step 4: Run them to see them fail**

Run: `npm run test -- tests/designer-model.test.ts tests/designer-validate.test.ts`
Expected: FAIL, cannot resolve `../src/designer/model`.

- [x] **Step 5: Implement the model**

Create `src/designer/model.ts`:

```ts
import type { Engine } from "../connections/types";
import { builtinsFor } from "../editor/sqlBuiltins";
import type { ForeignKeyAction } from "../ipc/generated/ForeignKeyAction";
import type { IdentityKind } from "../ipc/generated/IdentityKind";
import type { TableStructure } from "../ipc/generated/TableStructure";

export type { ForeignKeyAction, IdentityKind, TableStructure };

/**
 * The table designer's model, free of Vue and of IPC. Every item has a uid
 * that stays put while the dialog is open; keys, foreign keys and indexes
 * refer to columns by uid, so renaming a column never touches them. An item
 * read from the server keeps its server name in `original` and is marked
 * `dropped` rather than removed, so the script can say what goes away.
 */
export type DefaultKind = "DEFAULT" | "MATERIALIZED" | "ALIAS" | "EPHEMERAL";

interface Item {
  uid: number;
  original: string | null;
  name: string;
  dropped: boolean;
}
export interface ColumnDraft extends Item {
  dataType: string;
  notNull: boolean;
  defaultKind: DefaultKind;
  defaultExpression: string;
  identity: IdentityKind | null;
  generated: string;
  collation: string;
  comment: string;
  codec: string;
  /** PostgreSQL `USING` for a type change; empty is an implicit cast. */
  using: string;
  locked: string | null;
}
export interface KeyDraft extends Item {
  primary: boolean;
  columns: number[];
  definition: string;
  editable: boolean;
  referenced: boolean;
}
export interface ForeignKeyDraft extends Item {
  columns: number[];
  targetNamespace: string;
  targetTable: string;
  targetColumns: string[];
  onUpdate: ForeignKeyAction;
  onDelete: ForeignKeyAction;
  deferrable: boolean;
  initiallyDeferred: boolean;
  definition: string;
  editable: boolean;
}
export interface CheckDraft extends Item {
  expression: string;
  definition: string;
  editable: boolean;
}
export type IndexPartDraft = { column: number } | { expression: string };
export interface IndexDraft extends Item {
  unique: boolean;
  /** PostgreSQL access method, or a ClickHouse skipping index TYPE. */
  method: string;
  parts: IndexPartDraft[];
  predicate: string;
  granularity: number;
  /** ClickHouse: build the new index for rows already stored. */
  materialize: boolean;
  definition: string;
  editable: boolean;
}
export interface ConstraintDraft extends Item {
  definition: string;
}
export interface ClickHouseDraft {
  engine: string;
  orderBy: string;
  partitionBy: string;
  primaryKey: string;
  sampleBy: string;
  ttl: string;
  settings: string;
}
export interface TableDraft {
  engine: Engine;
  database: string;
  namespace: string;
  originalName: string | null;
  name: string;
  comment: string;
  columns: ColumnDraft[];
  keys: KeyDraft[];
  foreignKeys: ForeignKeyDraft[];
  checks: CheckDraft[];
  indexes: IndexDraft[];
  constraints: ConstraintDraft[];
  /** Used only when creating a ClickHouse table. */
  clickhouse: ClickHouseDraft;
  /** A clause shown and never changed: a partition key, an engine clause. */
  fixed: string | null;
  nextUid: number;
}
export type ItemList = "keys" | "foreignKeys" | "checks" | "indexes" | "constraints";

const POSTGRES_TYPES = [
  "bigint", "integer", "smallint", "numeric", "real", "double precision",
  "boolean", "text", "character varying", "character", "uuid", "date",
  "time without time zone", "timestamp without time zone",
  "timestamp with time zone", "interval", "jsonb", "json", "bytea", "inet",
];

/** Suggestions until the server's own list arrives, or when it cannot. */
export function fallbackTypes(engine: Engine): string[] {
  return engine === "clickhouse" ? [...builtinsFor("clickhouse").types] : POSTGRES_TYPES;
}

function emptyDraft(engine: Engine, database: string, namespace: string): TableDraft {
  return {
    engine, database, namespace, originalName: null, name: "", comment: "",
    columns: [], keys: [], foreignKeys: [], checks: [], indexes: [], constraints: [],
    clickhouse: { engine: "MergeTree", orderBy: "", partitionBy: "", primaryKey: "", sampleBy: "", ttl: "", settings: "" },
    fixed: null, nextUid: 1,
  };
}

const uid = (draft: TableDraft) => draft.nextUid++;

export function addColumn(draft: TableDraft): ColumnDraft {
  const column: ColumnDraft = {
    uid: uid(draft), original: null, name: "", dropped: false,
    dataType: draft.engine === "clickhouse" ? "String" : "text",
    notNull: false, defaultKind: "DEFAULT", defaultExpression: "", identity: null,
    generated: "", collation: "", comment: "", codec: "", using: "", locked: null,
  };
  draft.columns.push(column);
  return column;
}

export function addKey(draft: TableDraft, primary: boolean): KeyDraft {
  const key: KeyDraft = { uid: uid(draft), original: null, name: "", dropped: false, primary, columns: [], definition: "", editable: true, referenced: false };
  draft.keys.push(key);
  return key;
}

export function addForeignKey(draft: TableDraft): ForeignKeyDraft {
  const fk: ForeignKeyDraft = {
    uid: uid(draft), original: null, name: "", dropped: false, columns: [],
    targetNamespace: draft.namespace, targetTable: "", targetColumns: [],
    onUpdate: "noAction", onDelete: "noAction", deferrable: false,
    initiallyDeferred: false, definition: "", editable: true,
  };
  draft.foreignKeys.push(fk);
  return fk;
}

export function addCheck(draft: TableDraft): CheckDraft {
  const check: CheckDraft = { uid: uid(draft), original: null, name: "", dropped: false, expression: "", definition: "", editable: true };
  draft.checks.push(check);
  return check;
}

export function addIndex(draft: TableDraft): IndexDraft {
  const clickhouse = draft.engine === "clickhouse";
  const index: IndexDraft = {
    uid: uid(draft), original: null, name: "", dropped: false, unique: false,
    method: clickhouse ? "minmax" : "btree",
    parts: clickhouse ? [{ expression: "" }] : [], predicate: "",
    granularity: 1, materialize: false, definition: "", editable: true,
  };
  draft.indexes.push(index);
  return index;
}

export function blankDraft(engine: Engine, database: string, namespace: string): TableDraft {
  const draft = emptyDraft(engine, database, namespace);
  const id = addColumn(draft);
  id.name = "id";
  if (engine === "clickhouse") {
    id.dataType = "UInt64";
    draft.clickhouse.orderBy = "id";
  } else {
    id.dataType = "bigint";
    id.identity = "always";
    id.notNull = true;
    addKey(draft, true).columns = [id.uid];
  }
  return draft;
}

export function draftFromStructure(structure: TableStructure): TableDraft {
  const draft = emptyDraft(structure.engine, structure.database, structure.namespace);
  draft.originalName = structure.name;
  draft.name = structure.name;
  draft.comment = structure.comment ?? "";
  for (const column of structure.columns)
    draft.columns.push({
      uid: uid(draft), original: column.name, name: column.name, dropped: false,
      dataType: column.dataType, notNull: column.notNull,
      defaultKind: (column.defaultKind ?? "DEFAULT") as DefaultKind,
      defaultExpression: column.defaultExpression ?? "",
      identity: column.identity, generated: column.generated ?? "",
      collation: column.collation ?? "", comment: column.comment ?? "",
      codec: column.codec ?? "", using: "", locked: column.locked,
    });
  const ref = (name: string) => draft.columns.find((item) => item.original === name)?.uid ?? -1;
  for (const key of structure.keys)
    draft.keys.push({ uid: uid(draft), original: key.name, name: key.name, dropped: false, primary: key.primary, columns: key.columns.map(ref), definition: key.definition, editable: key.editable, referenced: key.referenced });
  for (const fk of structure.foreignKeys)
    draft.foreignKeys.push({
      uid: uid(draft), original: fk.name, name: fk.name, dropped: false,
      columns: fk.columns.map(ref), targetNamespace: fk.targetNamespace,
      targetTable: fk.targetTable, targetColumns: [...fk.targetColumns],
      onUpdate: fk.onUpdate, onDelete: fk.onDelete, deferrable: fk.deferrable,
      initiallyDeferred: fk.initiallyDeferred, definition: fk.definition, editable: fk.editable,
    });
  for (const check of structure.checks)
    draft.checks.push({ uid: uid(draft), original: check.name, name: check.name, dropped: false, expression: check.expression, definition: check.definition, editable: check.editable });
  for (const constraint of structure.constraints)
    draft.constraints.push({ uid: uid(draft), original: constraint.name, name: constraint.name, dropped: false, definition: constraint.definition });
  for (const index of structure.indexes)
    draft.indexes.push({
      uid: uid(draft), original: index.name, name: index.name, dropped: false,
      unique: index.unique, method: index.method,
      parts: index.parts.map((part) => ("column" in part ? { column: ref(part.column) } : { expression: part.expression })),
      predicate: index.predicate ?? "", granularity: index.granularity ?? 1,
      materialize: false, definition: index.definition, editable: index.editable,
    });
  draft.fixed = structure.clickhouse?.engineClause ?? (structure.partitionKey ? `PARTITION BY ${structure.partitionKey}` : null);
  return draft;
}

export const columnName = (draft: TableDraft, uid: number) =>
  draft.columns.find((item) => item.uid === uid)?.name ?? "";

const usesColumn = (item: KeyDraft | ForeignKeyDraft | IndexDraft, uid: number) =>
  "parts" in item
    ? item.parts.some((part) => "column" in part && part.column === uid)
    : item.columns.includes(uid);

/**
 * A new column goes, and leaves the new items that named it; an existing one
 * is marked dropped along with the keys, foreign keys and indexes using it,
 * which PostgreSQL would drop with it anyway — the script says so explicitly.
 */
export function removeColumn(draft: TableDraft, uid: number) {
  const column = draft.columns.find((item) => item.uid === uid);
  if (!column) return;
  for (const list of [draft.keys, draft.foreignKeys, draft.indexes] as (KeyDraft | ForeignKeyDraft | IndexDraft)[][])
    for (const item of list) {
      if (!usesColumn(item, uid)) continue;
      if (item.original !== null) item.dropped = true;
      else if ("parts" in item) item.parts = item.parts.filter((part) => !("column" in part && part.column === uid));
      else item.columns = item.columns.filter((value) => value !== uid);
    }
  if (column.original === null) draft.columns.splice(draft.columns.indexOf(column), 1);
  else column.dropped = true;
}

export function restoreColumn(draft: TableDraft, uid: number) {
  const column = draft.columns.find((item) => item.uid === uid);
  if (column) column.dropped = false;
}

export function removeItem(draft: TableDraft, list: ItemList, uid: number) {
  const items = draft[list] as Item[];
  const item = items.find((entry) => entry.uid === uid);
  if (!item) return;
  if (item.original === null) items.splice(items.indexOf(item), 1);
  else item.dropped = true;
}

export function restoreItem(draft: TableDraft, list: ItemList, uid: number) {
  const item = (draft[list] as Item[]).find((entry) => entry.uid === uid);
  if (item) item.dropped = false;
}

/**
 * While creating, any column moves. PostgreSQL appends added columns, so in
 * a modify dialog a new column moves only among new ones; a ClickHouse
 * column can be added anywhere, but existing ones stay where they are.
 */
export function canMoveColumn(draft: TableDraft, uid: number, delta: -1 | 1): boolean {
  const index = draft.columns.findIndex((item) => item.uid === uid);
  const neighbour = draft.columns[index + delta];
  if (index < 0 || !neighbour) return false;
  if (draft.originalName === null) return true;
  if (draft.columns[index]!.original !== null) return false;
  return draft.engine === "clickhouse" || neighbour.original === null;
}

export function moveColumn(draft: TableDraft, uid: number, delta: -1 | 1) {
  if (!canMoveColumn(draft, uid, delta)) return;
  const index = draft.columns.findIndex((item) => item.uid === uid);
  const [column] = draft.columns.splice(index, 1);
  draft.columns.splice(index + delta, 0, column!);
}
```

- [x] **Step 6: Implement validation**

Create `src/designer/validate.ts`:

```ts
import type { Engine } from "../connections/types";
import type { TableStructure } from "../ipc/generated/TableStructure";
import type { TableDraft } from "./model";

/** A reason the dialog shows no SQL, tied to the field that holds it. */
export interface DesignProblem {
  field: string;
  message: string;
}

const PG_NAME_BYTES = 63;
const INTEGER = /^(smallint|integer|bigint|int|int2|int4|int8)$/i;
const METHOD = /^[a-z_][a-z0-9_]*$/i;

/** Where a quote that opens at `start` closes, or -1. */
function closing(text: string, start: number, engine: Engine): number {
  const quote = text[start]!;
  const escapes =
    engine === "clickhouse" || (quote === "'" && /[eE]$/.test(text.slice(0, start)));
  for (let i = start + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] !== quote) continue;
    if (text[i + 1] === quote) {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * Why a fragment cannot be inserted as one SQL expression, or null. It must
 * not end the statement, start a comment, or leave a quote or bracket open:
 * any of those would make the statement mean something other than the form.
 */
export function expressionProblem(text: string, engine: Engine): string | null {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === "'" || c === '"' || (engine === "clickhouse" && c === "`")) {
      const end = closing(text, i, engine);
      if (end < 0) return "A quote is not closed.";
      i = end;
      continue;
    }
    if (engine === "postgresql" && c === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))?.[0];
      if (tag) {
        const end = text.indexOf(tag, i + tag.length);
        if (end < 0) return "A dollar-quoted string is not closed.";
        i = end + tag.length - 1;
        continue;
      }
    }
    if ((c === "-" && next === "-") || (c === "/" && next === "*") || (engine === "clickhouse" && c === "#"))
      return "Comments are not allowed here.";
    if (c === ";") return "A semicolon would end the statement here.";
    if (c === "(") open.push(")");
    else if (c === "[") open.push("]");
    else if ((c === ")" || c === "]") && open.pop() !== c) return "Brackets are not balanced.";
  }
  return open.length ? "Brackets are not balanced." : null;
}

export function validateDraft(draft: TableDraft, original: TableStructure | null): DesignProblem[] {
  const problems: DesignProblem[] = [];
  const add = (field: string, message: string) => problems.push({ field, message });
  const pg = draft.engine === "postgresql";
  const named = (field: string, name: string, what: string) => {
    if (!name.trim()) return add(field, `Name the ${what}.`);
    if (name !== name.trim()) return add(field, "Remove the spaces around the name.");
    const bytes = new TextEncoder().encode(name).length;
    if (pg && bytes > PG_NAME_BYTES)
      add(field, `PostgreSQL limits names to ${PG_NAME_BYTES} bytes; this one is ${bytes} and would be cut short.`);
  };
  const expression = (field: string, text: string, required = false) => {
    if (!text.trim()) {
      if (required) add(field, "This cannot be empty.");
      return;
    }
    const problem = expressionProblem(text, draft.engine);
    if (problem) add(field, problem);
  };

  named("name", draft.name, "table");
  const columns = draft.columns.filter((item) => !item.dropped);
  if (!columns.length) add("columns", "A table needs at least one column.");
  const seen = new Set<string>();
  for (const column of draft.columns) {
    const field = `columns.${column.uid}`;
    const before = original?.columns.find((item) => item.name === column.original);
    if (column.locked && before && (column.dropped || column.name !== before.name || column.dataType.trim() !== before.dataType))
      add(field, column.locked);
    if (column.dropped) continue;
    named(`${field}.name`, column.name, "column");
    if (seen.has(column.name)) add(`${field}.name`, `Another column is named "${column.name}".`);
    seen.add(column.name);
    expression(`${field}.dataType`, column.dataType, true);
    expression(`${field}.defaultExpression`, column.defaultExpression);
    expression(`${field}.generated`, column.generated);
    expression(`${field}.collation`, column.collation);
    expression(`${field}.using`, column.using);
    expression(`${field}.codec`, column.codec);
    if (column.identity && !INTEGER.test(column.dataType.trim()))
      add(`${field}.identity`, "An identity column needs smallint, integer or bigint.");
    if (column.identity && (column.defaultExpression.trim() || column.generated.trim()))
      add(`${field}.identity`, "An identity column cannot also have a default or a generated expression.");
    if (column.generated.trim() && column.defaultExpression.trim())
      add(`${field}.generated`, "A generated column cannot also have a default.");
    if (pg && before && column.generated.trim() !== (before.generated ?? ""))
      add(`${field}.generated`, "PostgreSQL cannot change a generated column's expression here. Drop the column and add it again.");
  }

  const live = (uid: number) => draft.columns.some((item) => item.uid === uid && !item.dropped);
  const names = new Set<string>();
  const constraintName = (field: string, name: string) => {
    if (!name) return;
    named(field, name, "constraint");
    if (names.has(name)) add(field, `Another key, constraint or index is named "${name}".`);
    names.add(name);
  };
  const keys = draft.keys.filter((item) => !item.dropped);
  if (keys.filter((item) => item.primary).length > 1) add("keys", "A table can have only one primary key.");
  for (const key of keys) {
    constraintName(`keys.${key.uid}.name`, key.name);
    if (!key.editable) continue;
    if (!key.columns.length) add(`keys.${key.uid}.columns`, "Choose at least one column.");
    if (key.columns.some((uid) => !live(uid))) add(`keys.${key.uid}.columns`, "The key uses a column that is being dropped.");
  }
  for (const fk of draft.foreignKeys.filter((item) => !item.dropped)) {
    const field = `foreignKeys.${fk.uid}`;
    constraintName(`${field}.name`, fk.name);
    if (!fk.editable) continue;
    if (!fk.columns.length) add(`${field}.columns`, "Choose at least one column.");
    if (fk.columns.some((uid) => !live(uid))) add(`${field}.columns`, "The foreign key uses a column that is being dropped.");
    if (!fk.targetTable.trim()) add(`${field}.targetTable`, "Choose the referenced table.");
    if (fk.columns.length !== fk.targetColumns.length)
      add(`${field}.targetColumns`, `The foreign key has ${fk.columns.length} column${fk.columns.length === 1 ? "" : "s"} but references ${fk.targetColumns.length}.`);
  }
  for (const check of draft.checks.filter((item) => !item.dropped)) {
    constraintName(`checks.${check.uid}.name`, check.name);
    if (check.editable) expression(`checks.${check.uid}.expression`, check.expression, true);
  }
  for (const constraint of draft.constraints.filter((item) => !item.dropped))
    constraintName(`constraints.${constraint.uid}.name`, constraint.name);
  for (const index of draft.indexes.filter((item) => !item.dropped)) {
    const field = `indexes.${index.uid}`;
    constraintName(`${field}.name`, index.name);
    if (!pg && !index.name) add(`${field}.name`, "Name the index.");
    if (!index.editable) continue;
    if (!index.parts.length) add(`${field}.parts`, "Choose at least one column or expression.");
    for (const part of index.parts)
      if ("column" in part) {
        if (!live(part.column)) add(`${field}.parts`, "The index uses a column that is being dropped.");
      } else expression(`${field}.parts`, part.expression, true);
    expression(`${field}.predicate`, index.predicate);
    if (pg ? !METHOD.test(index.method) : !index.method.trim()) add(`${field}.method`, "Choose the index method.");
    if (!pg) expression(`${field}.method`, index.method);
    if (!pg && (!Number.isInteger(index.granularity) || index.granularity < 1))
      add(`${field}.granularity`, "Granularity is a whole number from 1.");
  }

  if (!pg && original === null) {
    const options = draft.clickhouse;
    expression("clickhouse.engine", options.engine, true);
    if (/MergeTree/.test(options.engine) && !options.orderBy.trim())
      add("clickhouse.orderBy", "A MergeTree table needs ORDER BY; use tuple() for no order.");
    for (const key of ["orderBy", "partitionBy", "primaryKey", "sampleBy", "ttl", "settings"] as const)
      expression(`clickhouse.${key}`, options[key]);
  }
  return problems;
}
```

- [x] **Step 7: Run the tests**

Run: `npm run test -- tests/designer-model.test.ts tests/designer-validate.test.ts`
Expected: PASS. Then `npm run format && npm run typecheck:tests`.

- [x] **Step 8: Commit**

```bash
git add src/designer tests/designer-model.test.ts tests/designer-validate.test.ts tests/designerFixtures.ts
git commit -m "feat: model and validate table designer drafts"
```

## Task 4: PostgreSQL CREATE TABLE scripts

**Files:**
- Create: `src/designer/script.ts`, `src/designer/postgresSql.ts`, `src/designer/generate.ts`
- Create: `tests/designer-postgres-sql.test.ts`
- Create: `tests/fixtures/designer/postgres-create.sql`, `tests/fixtures/designer/postgres-invoices.json`
- Modify: `src-tauri/src/metadata/wiring_tests.rs`

**Interfaces:**
- Consumes: Task 3's model and validation; `quoteIdentifier` (`src/metadata/tableData.ts`); `literal` (`src/queries/tableEdits.ts`).
- Produces: `WarningKind`, `DesignWarning { kind: WarningKind; message: string }`, `DesignScript { statements: string[]; sql: string; warnings: DesignWarning[] }`, `script(statements: string[], warnings: DesignWarning[]): DesignScript` in `script.ts`; `createPostgresTable(draft: TableDraft): DesignScript` and helpers `columnDefinition`, `keyClause`, `foreignKeyClause`, `checkClause`, `createIndex` in `postgresSql.ts`; `designScript(original: TableStructure | null, draft: TableDraft): DesignScript` in `generate.ts`. Rust: `run_designer_script(app, profile, sql) -> QueryStatus`.

- [x] **Step 1: Write the failing golden test**

Create `tests/designer-postgres-sql.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addKey,
  blankDraft,
} from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { expectGolden } from "./designerFixtures";

/** The draft behind postgres-create.sql, which the Rust live test runs. */
export function invoicesDraft() {
  const draft = blankDraft("postgresql", "sonicdb", "designer_fixture");
  draft.name = "invoices";
  draft.comment = "Issued invoices";
  draft.keys[0]!.name = "invoices_pkey";
  const number = addColumn(draft);
  Object.assign(number, { name: "number", dataType: "text", notNull: true });
  const issued = addColumn(draft);
  Object.assign(issued, { name: "issued_on", dataType: "date", notNull: true, defaultExpression: "CURRENT_DATE" });
  const order = addColumn(draft);
  Object.assign(order, { name: "order_id", dataType: "bigint" });
  Object.assign(addKey(draft, false), { name: "invoices_number_key", columns: [number.uid] });
  Object.assign(addForeignKey(draft), {
    name: "invoices_order_fkey", columns: [order.uid], targetTable: "orders",
    targetColumns: ["id"], onDelete: "setNull",
  });
  Object.assign(addCheck(draft), { name: "invoices_issued_check", expression: "issued_on > '2000-01-01'" });
  Object.assign(addIndex(draft), { name: "invoices_issued_idx", parts: [{ column: issued.uid }] });
  return draft;
}

describe("CREATE TABLE on PostgreSQL", () => {
  it("writes the golden script", () => {
    const script = designScript(null, invoicesDraft());
    expect(script.warnings).toEqual([]);
    expectGolden("postgres-create.sql", script.sql);
  });

  it("omits NOT NULL on identity columns and names nothing the user left unnamed", () => {
    const draft = blankDraft("postgresql", "sonicdb", "public");
    draft.name = "t";
    expect(designScript(null, draft).sql).toBe(
      'CREATE TABLE "public"."t" (\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    PRIMARY KEY ("id")\n);\n',
    );
  });
});
```

Write the expected golden by hand as `tests/fixtures/designer/postgres-create.sql`:

```sql
CREATE TABLE "designer_fixture"."invoices" (
    "id" bigint GENERATED ALWAYS AS IDENTITY,
    "number" text NOT NULL,
    "issued_on" date DEFAULT CURRENT_DATE NOT NULL,
    "order_id" bigint,
    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoices_number_key" UNIQUE ("number"),
    CONSTRAINT "invoices_order_fkey" FOREIGN KEY ("order_id") REFERENCES "designer_fixture"."orders" ("id") ON DELETE SET NULL,
    CONSTRAINT "invoices_issued_check" CHECK (issued_on > '2000-01-01')
);
CREATE INDEX "invoices_issued_idx" ON "designer_fixture"."invoices" USING btree ("issued_on");
COMMENT ON TABLE "designer_fixture"."invoices" IS E'Issued invoices';
```

- [x] **Step 2: Run it to see it fail**

Run: `npm run test -- tests/designer-postgres-sql.test.ts`
Expected: FAIL, cannot resolve `../src/designer/generate`.

- [x] **Step 3: Implement the script type and CREATE generation**

Create `src/designer/script.ts`:

```ts
/** Why a change deserves a second look before it runs. */
export type WarningKind =
  | "dropColumn"
  | "typeChange"
  | "setNotNull"
  | "addNotNull"
  | "rebuildIndex"
  | "dropReferencedKey"
  | "notOwner"
  | "mutation"
  | "nonAtomic";

export interface DesignWarning {
  kind: WarningKind;
  message: string;
}

/** The statements a draft becomes, each ending in `;`, and the warnings. */
export interface DesignScript {
  statements: string[];
  sql: string;
  warnings: DesignWarning[];
}

export function script(statements: string[], warnings: DesignWarning[]): DesignScript {
  return {
    statements,
    sql: statements.length ? `${statements.join("\n")}\n` : "",
    warnings,
  };
}
```

Create `src/designer/postgresSql.ts` with the CREATE half (Task 5 adds `alterPostgresTable` here):

```ts
import { quoteIdentifier } from "../metadata/tableData";
import { literal } from "../queries/tableEdits";
import {
  columnName,
  type CheckDraft,
  type ColumnDraft,
  type ForeignKeyAction,
  type ForeignKeyDraft,
  type IndexDraft,
  type KeyDraft,
  type TableDraft,
} from "./model";
import { script, type DesignScript } from "./script";

export const q = (name: string) => quoteIdentifier("postgresql", name);
export const commentLiteral = (text: string) => (text ? literal({ text }) : "NULL");

const ACTIONS: Record<ForeignKeyAction, string> = {
  noAction: "NO ACTION",
  restrict: "RESTRICT",
  cascade: "CASCADE",
  setNull: "SET NULL",
  setDefault: "SET DEFAULT",
};

export const identityClause = (column: ColumnDraft) =>
  `GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;

/** A column as CREATE TABLE and ADD COLUMN spell it. */
export function columnDefinition(column: ColumnDraft): string {
  const parts = [q(column.name), column.dataType.trim()];
  if (column.collation.trim()) parts.push(`COLLATE ${column.collation.trim()}`);
  if (column.identity) parts.push(identityClause(column));
  else if (column.generated.trim()) parts.push(`GENERATED ALWAYS AS (${column.generated.trim()}) STORED`);
  else if (column.defaultExpression.trim()) parts.push(`DEFAULT ${column.defaultExpression.trim()}`);
  // An identity column is NOT NULL already; saying so again is noise.
  if (column.notNull && !column.identity) parts.push("NOT NULL");
  return parts.join(" ");
}

const named = (name: string) => (name ? `CONSTRAINT ${q(name)} ` : "");
const columnList = (draft: TableDraft, uids: number[]) =>
  uids.map((uid) => q(columnName(draft, uid))).join(", ");

export const keyClause = (draft: TableDraft, key: KeyDraft) =>
  `${named(key.name)}${key.primary ? "PRIMARY KEY" : "UNIQUE"} (${columnList(draft, key.columns)})`;

export function foreignKeyClause(draft: TableDraft, fk: ForeignKeyDraft): string {
  let clause = `${named(fk.name)}FOREIGN KEY (${columnList(draft, fk.columns)}) REFERENCES ${q(fk.targetNamespace)}.${q(fk.targetTable)} (${fk.targetColumns.map(q).join(", ")})`;
  if (fk.onUpdate !== "noAction") clause += ` ON UPDATE ${ACTIONS[fk.onUpdate]}`;
  if (fk.onDelete !== "noAction") clause += ` ON DELETE ${ACTIONS[fk.onDelete]}`;
  if (fk.deferrable) clause += fk.initiallyDeferred ? " DEFERRABLE INITIALLY DEFERRED" : " DEFERRABLE";
  return clause;
}

export const checkClause = (check: CheckDraft) =>
  `${named(check.name)}CHECK (${check.expression.trim()})`;

/** An expression part is always parenthesized, which PostgreSQL accepts for any expression. */
export function createIndex(draft: TableDraft, table: string, index: IndexDraft): string {
  const parts = index.parts
    .map((part) => ("column" in part ? q(columnName(draft, part.column)) : `(${part.expression.trim()})`))
    .join(", ");
  const name = index.name ? `${q(index.name)} ` : "";
  const where = index.predicate.trim() ? ` WHERE ${index.predicate.trim()}` : "";
  return `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${name}ON ${table} USING ${index.method} (${parts})${where};`;
}

const live = <T extends { dropped: boolean }>(items: T[]) => items.filter((item) => !item.dropped);

export function createPostgresTable(draft: TableDraft): DesignScript {
  const table = `${q(draft.namespace)}.${q(draft.name)}`;
  const lines = [
    ...live(draft.columns).map(columnDefinition),
    ...live(draft.keys).map((key) => keyClause(draft, key)),
    ...live(draft.foreignKeys).map((fk) => foreignKeyClause(draft, fk)),
    ...live(draft.checks).map(checkClause),
  ];
  const statements = [`CREATE TABLE ${table} (\n${lines.map((line) => `    ${line}`).join(",\n")}\n);`];
  for (const index of live(draft.indexes)) statements.push(createIndex(draft, table, index));
  if (draft.comment) statements.push(`COMMENT ON TABLE ${table} IS ${commentLiteral(draft.comment)};`);
  for (const column of live(draft.columns))
    if (column.comment)
      statements.push(`COMMENT ON COLUMN ${table}.${q(column.name)} IS ${commentLiteral(column.comment)};`);
  return script(statements, []);
}
```

Create `src/designer/generate.ts`:

```ts
import type { TableStructure } from "../ipc/generated/TableStructure";
import type { TableDraft } from "./model";
import { createPostgresTable } from "./postgresSql";
import type { DesignScript } from "./script";

/** CREATE when there is no table yet, ALTER against the structure read. */
export function designScript(original: TableStructure | null, draft: TableDraft): DesignScript {
  if (draft.engine === "clickhouse") throw new Error("The ClickHouse table designer is not available yet.");
  if (original) throw new Error("Modifying a PostgreSQL table is not available yet.");
  return createPostgresTable(draft);
}
```

- [x] **Step 4: Run the deterministic tests**

Run: `npm run test -- tests/designer-postgres-sql.test.ts`
Expected: both tests PASS.

- [x] **Step 5: Write the live test that runs the golden script through the console path**

Append to `src-tauri/src/metadata/wiring_tests.rs`:

```rust
const DESIGNER_FIXTURE: &str = include_str!("../../../tests/fixtures/designer/postgres.sql");

/// A designer script as the console would run it: one submission, confirmed.
async fn run_designer_script(
    app: &tauri::AppHandle<tauri::test::MockRuntime>,
    profile: &str,
    sql: &str,
) -> crate::queries::model::QueryStatus {
    crate::queries::execute_query(
        app.clone(),
        app.state(),
        "designer-tab".into(),
        profile.to_string(),
        uuid::Uuid::new_v4().to_string(),
        sql.to_string(),
        None,
        None,
        Some(true),
    )
    .await
    .unwrap_or_else(|error| panic!("{sql}: {error}"))
    .status
}

async fn designer_profile(app: &tauri::AppHandle<tauri::test::MockRuntime>) -> String {
    let profile = crate::connections::save_connection(
        app.clone(),
        app.state(),
        live_draft(),
        PasswordChange::Replace { value: "sonicdb-test-only".into() },
        None,
    )
    .await
    .unwrap()
    .profile
    .draft
    .id
    .clone()
    .unwrap();
    run_designer_script(app, &profile, DESIGNER_FIXTURE).await;
    profile
}

fn designer_table(name: &str) -> String {
    NodeId::Relation {
        database: Some("sonicdb".into()),
        namespace: "designer_fixture".into(),
        relation: name.into(),
    }
    .encode()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_create_script_runs_and_reads_back() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let sql = include_str!("../../../tests/fixtures/designer/postgres-create.sql");
    assert_eq!(
        run_designer_script(&app, &profile, sql).await,
        crate::queries::model::QueryStatus::Completed
    );
    let invoices = super::metadata_table_structure(
        app.clone(),
        app.state(),
        profile,
        designer_table("invoices"),
    )
    .await
    .unwrap();
    assert_eq!(invoices.keys.len(), 2);
    assert_eq!(invoices.foreign_keys[0].on_delete, super::structure::ForeignKeyAction::SetNull);
    super::structure::live_tests::golden("postgres-invoices.json", &invoices);
}
```

- [x] **Step 6: Run the live test and write the golden JSON**

Run: `bash scripts/test-connections-live.sh --server live_designer_postgres_create`
Expected: FAIL at `golden`, the JSON does not exist yet; the script itself completed.

Run: `SONICDB_UPDATE_DESIGNER_FIXTURES=1 bash scripts/test-connections-live.sh --server live_designer_postgres_create`, review `postgres-invoices.json` (four columns, `issued_on` default `CURRENT_DATE`, comment `Issued invoices`), then rerun without the variable: PASS.

Task 5 asserts that this structure round-trips to an empty script once ALTER generation exists.

- [x] **Step 7: Commit**

```bash
git add src/designer tests src-tauri/src/metadata/wiring_tests.rs
git commit -m "feat: generate PostgreSQL CREATE TABLE scripts from the designer draft"
```

## Task 5: PostgreSQL ALTER scripts

**Files:**
- Modify: `src/designer/postgresSql.ts`, `src/designer/generate.ts`
- Modify: `tests/designer-postgres-sql.test.ts`
- Create: `tests/fixtures/designer/postgres-orders-alter.sql`, `tests/fixtures/designer/postgres-orders-altered.json`
- Modify: `src-tauri/src/metadata/wiring_tests.rs`

**Interfaces:**
- Consumes: Task 4's clauses and `script`.
- Produces: `alterPostgresTable(original: TableStructure, draft: TableDraft): DesignScript`; `designScript` dispatching PostgreSQL ALTER.

- [x] **Step 1: Write the failing ALTER tests**

Add `draftFromStructure`, `removeColumn`, `restoreColumn` and `type TableDraft` to the file's `../src/designer/model` import and `designerStructure` to its `./designerFixtures` import (`noUnusedLocals` keeps them out until now), then append:

```ts
const ordersStructure = () => designerStructure("postgres-orders.json");
const named = (draft: TableDraft, name: string) =>
  draft.columns.find((item) => item.original === name)!;

/** The draft behind postgres-orders-alter.sql, which the Rust live test runs. */
export function ordersAlterDraft() {
  const draft = draftFromStructure(ordersStructure());
  named(draft, "Status").name = "state";
  removeColumn(draft, named(draft, "note").uid);
  Object.assign(addColumn(draft), { name: "shipped_at", dataType: "timestamptz" });
  named(draft, "заметка").dataType = "character varying(80)";
  named(draft, "заметка").comment = "Free text";
  Object.assign(addCheck(draft), { name: "orders_state_check", expression: "state <> ''" });
  Object.assign(addIndex(draft), { name: "orders_customer_idx", parts: [{ column: named(draft, "customer_id").uid }] });
  draft.indexes.find((item) => item.original === "orders_created_idx")!.name = "orders_created_at_idx";
  draft.comment = "Customer orders, 2026";
  return draft;
}

describe("ALTER TABLE on PostgreSQL", () => {
  it("is empty when nothing changed, for every fixture table", () => {
    for (const name of ["postgres-orders.json", "postgres-invoices.json", "postgres-orders-altered.json"]) {
      const structure = designerStructure(name);
      expect(designScript(structure, draftFromStructure(structure))).toEqual({ statements: [], sql: "", warnings: [] });
    }
  });

  it("renames a column without touching the keys and indexes that use it", () => {
    const draft = draftFromStructure(ordersStructure());
    named(draft, "id").name = "order_id";
    named(draft, "Status").name = "state";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "id" TO "order_id";',
      'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "Status" TO "state";',
    ]);
  });

  it("renames keys, checks and indexes in place", () => {
    const draft = draftFromStructure(ordersStructure());
    draft.keys.find((item) => item.primary)!.name = "orders_pk";
    draft.checks[0]!.name = "orders_total_nonnegative";
    draft.indexes.find((item) => item.original === "orders_note_pattern_idx")!.name = "orders_note_like_idx";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" RENAME CONSTRAINT "orders_pkey" TO "orders_pk";',
      'ALTER TABLE "designer_fixture"."orders" RENAME CONSTRAINT "orders_total_check" TO "orders_total_nonnegative";',
      'ALTER INDEX "designer_fixture"."orders_note_pattern_idx" RENAME TO "orders_note_like_idx";',
    ]);
  });

  it("orders column changes so identity and NOT NULL never conflict", () => {
    const draft = draftFromStructure(ordersStructure());
    const total = named(draft, "total");
    total.defaultExpression = "";
    total.notNull = false;
    named(draft, "id").identity = "always";
    const customer = named(draft, "customer_id");
    customer.identity = "byDefault";
    expect(designScript(ordersStructure(), draft).statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "id" SET GENERATED ALWAYS;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "customer_id" ADD GENERATED BY DEFAULT AS IDENTITY;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "total" DROP DEFAULT;',
      'ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "total" DROP NOT NULL;',
    ]);
  });

  it("drops and adds a changed key, warning when other tables use it", () => {
    const draft = draftFromStructure(ordersStructure());
    draft.keys.find((item) => item.primary)!.columns = [named(draft, "id").uid, named(draft, "customer_id").uid];
    const script = designScript(ordersStructure(), draft);
    expect(script.statements).toEqual([
      'ALTER TABLE "designer_fixture"."orders" DROP CONSTRAINT "orders_pkey";',
      'ALTER TABLE "designer_fixture"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id", "customer_id");',
    ]);
    expect(script.warnings.map((warning) => warning.kind)).toEqual(["dropReferencedKey"]);
    expect(script.sql).not.toMatch(/CASCADE/);
  });

  it("restoring a dropped column leaves no trace", () => {
    const draft = draftFromStructure(ordersStructure());
    const note = named(draft, "note");
    removeColumn(draft, note.uid);
    restoreColumn(draft, note.uid);
    for (const item of [...draft.keys, ...draft.indexes]) item.dropped = false;
    expect(designScript(ordersStructure(), draft).statements).toEqual([]);
  });

  it("writes the golden script with its warnings", () => {
    const script = designScript(ordersStructure(), ordersAlterDraft());
    expect(script.warnings.map((warning) => warning.kind)).toEqual(["dropColumn", "typeChange"]);
    expectGolden("postgres-orders-alter.sql", script.sql);
  });
});
```

Write the expected golden by hand as `tests/fixtures/designer/postgres-orders-alter.sql`:

```sql
ALTER TABLE "designer_fixture"."orders" DROP CONSTRAINT "orders_note_unique";
DROP INDEX "designer_fixture"."orders_note_pattern_idx";
ALTER INDEX "designer_fixture"."orders_created_idx" RENAME TO "orders_created_at_idx";
ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "Status" TO "state";
ALTER TABLE "designer_fixture"."orders" DROP COLUMN "note";
ALTER TABLE "designer_fixture"."orders" ADD COLUMN "shipped_at" timestamptz;
ALTER TABLE "designer_fixture"."orders" ALTER COLUMN "заметка" TYPE character varying(80);
ALTER TABLE "designer_fixture"."orders" ADD CONSTRAINT "orders_state_check" CHECK (state <> '');
CREATE INDEX "orders_customer_idx" ON "designer_fixture"."orders" USING btree ("customer_id");
COMMENT ON TABLE "designer_fixture"."orders" IS E'Customer orders, 2026';
COMMENT ON COLUMN "designer_fixture"."orders"."заметка" IS E'Free text';
```

- [x] **Step 2: Run them to see them fail**

Run: `npm run test -- tests/designer-postgres-sql.test.ts -t "ALTER TABLE"`
Expected: FAIL with "Modifying a PostgreSQL table is not available yet." (and the altered JSON missing).

- [x] **Step 3: Implement ALTER generation**

Append to `src/designer/postgresSql.ts` (add `IndexPartDraft` and `TableStructure` to its imports, and `DesignWarning` from `./script`):

```ts
const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((value, index) => value === b[index]);
const existing = <T extends { original: string | null }>(items: T[]) =>
  items.filter((item): item is T & { original: string } => item.original !== null);

/**
 * The statements that turn `original` into `draft`, in an order PostgreSQL
 * accepts: what goes away first, then renames, columns, additions, comments,
 * and the table's own name last so every statement before names it the same
 * way. Items are matched by their server name, columns by uid, so a rename is
 * a rename. The console sends the script as one simple query, which
 * PostgreSQL runs in one implicit transaction.
 */
export function alterPostgresTable(original: TableStructure, draft: TableDraft): DesignScript {
  const table = `${q(original.namespace)}.${q(original.name)}`;
  const alter = (action: string) => `ALTER TABLE ${table} ${action};`;
  const statements: string[] = [];
  const warnings: DesignWarning[] = [];
  const warn = (kind: DesignWarning["kind"], message: string) => warnings.push({ kind, message });
  const uidOf = (name: string) => draft.columns.find((item) => item.original === name)?.uid ?? -1;
  const uids = (names: string[]) => names.map(uidOf);

  const keyBefore = (key: KeyDraft) => original.keys.find((item) => item.name === key.original)!;
  const fkBefore = (fk: ForeignKeyDraft) => original.foreignKeys.find((item) => item.name === fk.original)!;
  const checkBefore = (check: CheckDraft) => original.checks.find((item) => item.name === check.original)!;
  const indexBefore = (index: IndexDraft) => original.indexes.find((item) => item.name === index.original)!;

  const keyChanged = (key: KeyDraft) =>
    key.primary !== keyBefore(key).primary || !sameList(key.columns, uids(keyBefore(key).columns));
  const fkChanged = (fk: ForeignKeyDraft) => {
    const before = fkBefore(fk);
    return (
      !sameList(fk.columns, uids(before.columns)) ||
      fk.targetNamespace !== before.targetNamespace ||
      fk.targetTable !== before.targetTable ||
      !sameList(fk.targetColumns, before.targetColumns) ||
      fk.onUpdate !== before.onUpdate ||
      fk.onDelete !== before.onDelete ||
      fk.deferrable !== before.deferrable ||
      fk.initiallyDeferred !== before.initiallyDeferred
    );
  };
  const checkChanged = (check: CheckDraft) => check.expression.trim() !== checkBefore(check).expression;
  const samePart = (part: IndexPartDraft, before: TableStructure["indexes"][number]["parts"][number]) =>
    "column" in part
      ? "column" in before && uidOf(before.column) === part.column
      : "expression" in before && part.expression.trim() === before.expression;
  const indexChanged = (index: IndexDraft) => {
    const before = indexBefore(index);
    return (
      index.unique !== before.unique ||
      index.method !== before.method ||
      index.predicate.trim() !== (before.predicate ?? "") ||
      index.parts.length !== before.parts.length ||
      index.parts.some((part, at) => !samePart(part, before.parts[at]!))
    );
  };
  /** Dropped, or edited beyond its name: either way the old one goes. */
  const replaced = <T extends { dropped: boolean; editable: boolean }>(item: T, changed: (item: T) => boolean) =>
    item.dropped || (item.editable && changed(item));

  // 1. What goes away or changes. Foreign keys first: one may use a key.
  for (const fk of existing(draft.foreignKeys))
    if (replaced(fk, fkChanged)) statements.push(alter(`DROP CONSTRAINT ${q(fk.original)}`));
  for (const key of existing(draft.keys))
    if (replaced(key, keyChanged)) {
      statements.push(alter(`DROP CONSTRAINT ${q(key.original)}`));
      if (key.referenced)
        warn("dropReferencedKey", `Foreign keys in other tables use key "${key.original}". PostgreSQL refuses to drop it while they exist, and SonicDB never adds CASCADE.`);
    }
  for (const check of existing(draft.checks))
    if (replaced(check, checkChanged)) statements.push(alter(`DROP CONSTRAINT ${q(check.original)}`));
  for (const constraint of existing(draft.constraints))
    if (constraint.dropped) statements.push(alter(`DROP CONSTRAINT ${q(constraint.original)}`));
  for (const index of existing(draft.indexes))
    if (replaced(index, indexChanged)) {
      statements.push(`DROP INDEX ${q(original.namespace)}.${q(index.original)};`);
      if (!index.dropped) warn("rebuildIndex", `Index "${index.name || index.original}" is dropped and created again.`);
    }

  // 2. Renames of what stays, before anything new can take an old name.
  const renamed = <T extends { dropped: boolean; editable: boolean; name: string; original: string }>(item: T, changed: (item: T) => boolean) =>
    !item.dropped && item.name !== item.original && !(item.editable && changed(item));
  for (const fk of existing(draft.foreignKeys))
    if (renamed(fk, fkChanged)) statements.push(alter(`RENAME CONSTRAINT ${q(fk.original)} TO ${q(fk.name)}`));
  for (const key of existing(draft.keys))
    if (renamed(key, keyChanged)) statements.push(alter(`RENAME CONSTRAINT ${q(key.original)} TO ${q(key.name)}`));
  for (const check of existing(draft.checks))
    if (renamed(check, checkChanged)) statements.push(alter(`RENAME CONSTRAINT ${q(check.original)} TO ${q(check.name)}`));
  for (const constraint of existing(draft.constraints))
    if (!constraint.dropped && constraint.name !== constraint.original)
      statements.push(alter(`RENAME CONSTRAINT ${q(constraint.original)} TO ${q(constraint.name)}`));
  for (const index of existing(draft.indexes))
    if (renamed(index, indexChanged))
      statements.push(`ALTER INDEX ${q(original.namespace)}.${q(index.original)} RENAME TO ${q(index.name)};`);

  // 3. Columns: rename, drop, add, then change in place.
  for (const column of existing(draft.columns))
    if (!column.dropped && column.name !== column.original)
      statements.push(alter(`RENAME COLUMN ${q(column.original)} TO ${q(column.name)}`));
  for (const column of existing(draft.columns))
    if (column.dropped) {
      statements.push(alter(`DROP COLUMN ${q(column.original)}`));
      warn("dropColumn", `Dropping column "${column.original}" deletes its data.`);
    }
  for (const column of draft.columns)
    if (column.original === null && !column.dropped) {
      statements.push(alter(`ADD COLUMN ${columnDefinition(column)}`));
      if (column.notNull && !column.identity && !column.defaultExpression.trim() && !column.generated.trim())
        warn("addNotNull", `Adding NOT NULL column "${column.name}" without a default fails if the table has rows.`);
    }
  for (const column of existing(draft.columns)) {
    if (column.dropped) continue;
    const before = original.columns.find((item) => item.name === column.original)!;
    const name = q(column.name);
    const type = column.dataType.trim();
    const collation = column.collation.trim();
    if (type !== before.dataType || collation !== (before.collation ?? "")) {
      const using = column.using.trim() ? ` USING ${column.using.trim()}` : "";
      statements.push(alter(`ALTER COLUMN ${name} TYPE ${type}${collation ? ` COLLATE ${collation}` : ""}${using}`));
      warn("typeChange", `Changing the type of "${column.name}" rewrites the table and fails if a value cannot be converted.`);
    }
    const defaultBefore = before.defaultExpression ?? "";
    const defaultAfter = column.defaultExpression.trim();
    // A default goes before an identity arrives; NOT NULL arrives before an
    // identity and leaves after one is gone, as PostgreSQL requires.
    if (defaultBefore && !defaultAfter) statements.push(alter(`ALTER COLUMN ${name} DROP DEFAULT`));
    if (column.notNull && !before.notNull) {
      statements.push(alter(`ALTER COLUMN ${name} SET NOT NULL`));
      warn("setNotNull", `Making "${column.name}" NOT NULL fails if it holds NULL values.`);
    }
    if (column.identity !== before.identity) {
      if (!column.identity) statements.push(alter(`ALTER COLUMN ${name} DROP IDENTITY`));
      else if (!before.identity) statements.push(alter(`ALTER COLUMN ${name} ADD ${identityClause(column)}`));
      else statements.push(alter(`ALTER COLUMN ${name} SET GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"}`));
    }
    if (defaultAfter && defaultAfter !== defaultBefore) statements.push(alter(`ALTER COLUMN ${name} SET DEFAULT ${defaultAfter}`));
    if (!column.notNull && before.notNull) statements.push(alter(`ALTER COLUMN ${name} DROP NOT NULL`));
  }

  // 4. What is new or replaced.
  const added = <T extends { dropped: boolean; editable: boolean; original: string | null }>(item: T, changed: (item: T & { original: string }) => boolean) =>
    !item.dropped && (item.original === null || (item.editable && changed(item as T & { original: string })));
  for (const key of draft.keys) if (added(key, keyChanged)) statements.push(alter(`ADD ${keyClause(draft, key)}`));
  for (const check of draft.checks) if (added(check, checkChanged)) statements.push(alter(`ADD ${checkClause(check)}`));
  for (const fk of draft.foreignKeys) if (added(fk, fkChanged)) statements.push(alter(`ADD ${foreignKeyClause(draft, fk)}`));
  for (const index of draft.indexes) if (added(index, indexChanged)) statements.push(createIndex(draft, table, index));

  // 5. Comments, then the table's own name.
  if (draft.comment !== (original.comment ?? ""))
    statements.push(`COMMENT ON TABLE ${table} IS ${commentLiteral(draft.comment)};`);
  for (const column of draft.columns) {
    if (column.dropped) continue;
    const before = original.columns.find((item) => item.name === column.original);
    if (column.comment !== (before?.comment ?? ""))
      statements.push(`COMMENT ON COLUMN ${table}.${q(column.name)} IS ${commentLiteral(column.comment)};`);
  }
  if (draft.name !== original.name) statements.push(alter(`RENAME TO ${q(draft.name)}`));
  if (!original.owned && statements.length)
    warn("notOwner", "This role does not own the table, so PostgreSQL will refuse these changes.");
  return script(statements, warnings);
}
```

In `src/designer/generate.ts` replace the PostgreSQL ALTER error with `if (original) return alterPostgresTable(original, draft);`.

- [x] **Step 4: Run the deterministic tests**

Run: `npm run test -- tests/designer-postgres-sql.test.ts`
Expected: everything passes except the round trip on `postgres-orders-altered.json`, which does not exist yet.

- [x] **Step 5: Run the golden ALTER script on the server and read it back**

Append to `src-tauri/src/metadata/wiring_tests.rs`:

```rust
#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_alter_script_runs_atomically_and_reads_back() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let sql = include_str!("../../../tests/fixtures/designer/postgres-orders-alter.sql");
    assert_eq!(
        run_designer_script(&app, &profile, sql).await,
        crate::queries::model::QueryStatus::Completed
    );
    let orders = super::metadata_table_structure(app.clone(), app.state(), profile.clone(), designer_table("orders"))
        .await
        .unwrap();
    let names: Vec<_> = orders.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        ["id", "customer_id", "state", "total", "created_at", "total_cents", "заметка", "shipped_at"]
    );
    assert!(orders.indexes.iter().any(|i| i.name == "orders_created_at_idx"));
    assert!(orders.indexes.iter().any(|i| i.name == "orders_status_lower_idx"), "the rename kept it");
    super::structure::live_tests::golden("postgres-orders-altered.json", &orders);

    // One simple query is one implicit transaction: a failing last statement
    // leaves every earlier one undone. The fixture is reloaded first.
    run_designer_script(&app, &profile, DESIGNER_FIXTURE).await;
    let failing = format!("{sql}ALTER TABLE \"designer_fixture\".\"orders\" ADD COLUMN \"state\" text;\n");
    let outcome = crate::queries::execute_query(
        app.clone(), app.state(), "designer-tab".into(), profile.clone(),
        uuid::Uuid::new_v4().to_string(), failing, None, None, Some(true),
    )
    .await
    .unwrap();
    assert_ne!(outcome.status, crate::queries::model::QueryStatus::Completed);
    let untouched = super::metadata_table_structure(app.clone(), app.state(), profile, designer_table("orders"))
        .await
        .unwrap();
    assert!(untouched.columns.iter().any(|c| c.name == "Status"));
    assert!(untouched.columns.iter().any(|c| c.name == "note"));
}
```

Run: `bash scripts/test-connections-live.sh --server live_designer_postgres_alter` — expect a golden failure; then rerun with `SONICDB_UPDATE_DESIGNER_FIXTURES=1`, review the JSON (column `state` with default `'new'::text`, `orders_note_unique` gone, `orders_state_check` present), and rerun without it: PASS.

Run: `npm run test -- tests/designer-postgres-sql.test.ts`
Expected: all PASS, including the no-op round trip on all three structures. A failing round trip means generation and the server disagree on some value; fix the generator, never the golden JSON.

- [x] **Step 6: Commit**

```bash
git add src/designer tests src-tauri/src/metadata/wiring_tests.rs
git commit -m "feat: generate PostgreSQL ALTER TABLE scripts that keep renames as renames"
```

## Task 6: ALTER … DROP asks before it runs

**Files:**
- Modify: `src-tauri/src/queries/safety.rs`, `src/queries/safety.ts`
- Modify: `tests/query-safety.test.ts`, `src-tauri/src/metadata/wiring_tests.rs`
- Generated: `src/ipc/generated/Warning.ts`

**Interfaces:**
- Produces: `Warning::AlterDrop` (`"alterDrop"` on the wire); `warningText.alterDrop`.

- [x] **Step 1: Write the failing tests**

Add to the `tests` module of `src-tauri/src/queries/safety.rs`:

```rust
    #[test]
    fn alter_table_dropping_a_column_or_partition_needs_confirmation() {
        let pg = |sql| warnings(sql, &Engine::PostgreSql).unwrap();
        let ch = |sql| warnings(sql, &Engine::ClickHouse).unwrap();
        for sql in [
            "ALTER TABLE t DROP COLUMN c",
            "alter table if exists only \"s\".\"t\" drop \"c\"",
            "ALTER TABLE t ADD COLUMN a int, DROP COLUMN IF EXISTS b",
            "ALTER TABLE s.t * DROP c",
        ] {
            assert_eq!(pg(sql), [Warning::AlterDrop], "{sql}");
        }
        for sql in [
            "ALTER TABLE t ALTER COLUMN c DROP DEFAULT",
            "ALTER TABLE t ALTER COLUMN c DROP NOT NULL, DROP CONSTRAINT k",
            "ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0)",
            "ALTER INDEX i RENAME TO j",
            "ALTER TYPE e DROP ATTRIBUTE a",
        ] {
            assert!(pg(sql).is_empty(), "{sql}");
        }
        assert_eq!(ch("ALTER TABLE db.t ON CLUSTER main DROP COLUMN x"), [Warning::AlterDrop]);
        assert_eq!(ch("ALTER TABLE t DROP PARTITION 202401"), [Warning::AlterDrop]);
        assert!(ch("ALTER TABLE t DROP INDEX i, DROP PROJECTION p").is_empty());
        assert_eq!(
            pg("ALTER TABLE t DROP COLUMN c; DROP TABLE u"),
            [Warning::AlterDrop, Warning::Drop]
        );
    }
```

Add to `tests/query-safety.test.ts`:

```ts
it("names a dropped column or partition in words", () => {
  expect(warningText.alterDrop).toBe(
    "ALTER TABLE … DROP deletes a column or partition together with its data.",
  );
});
```

Append to `src-tauri/src/metadata/wiring_tests.rs`:

```rust
#[tokio::test]
#[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
async fn live_designer_postgres_dropping_a_column_waits_for_confirmation() {
    let mock = mock_app();
    let app = mock.handle();
    let profile = designer_profile(&app).await;
    let error = crate::queries::execute_query(
        app.clone(), app.state(), "designer-tab".into(), profile,
        uuid::Uuid::new_v4().to_string(),
        "ALTER TABLE \"designer_fixture\".\"orders\" DROP COLUMN \"note\";".into(),
        None, None, None,
    )
    .await
    .unwrap_err();
    assert!(error.contains("confirm"), "{error}");
}
```

- [x] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked queries::safety && npm run test -- tests/query-safety.test.ts`
Expected: FAIL, `Warning::AlterDrop` does not exist.

- [x] **Step 3: Implement the warning**

In `safety.rs` add `AlterDrop` to `Warning` after `Truncate`, and in `inspect_tokens` add before the `DROP` branch:

```rust
            } else if start == 0
                && tokens[command].is_word("ALTER")
                && alter_drops_data(tokens, &top[command_at..])
            {
                Some(Warning::AlterDrop)
```

Add the helper below `is_command`:

```rust
/// `ALTER TABLE … DROP [COLUMN] x` deletes a column's data, and ClickHouse's
/// `DROP PARTITION` and `DROP PART` delete rows. Dropping a constraint, an
/// index, a projection or statistics deletes no data. Actions are separated
/// by top-level commas, and each starts with its verb.
fn alter_drops_data(tokens: &[Token<'_>], statement: &[usize]) -> bool {
    let token = |i: usize| statement.get(i).map(|index| &tokens[*index]);
    let word = |i: usize, expected: &str| token(i).is_some_and(|t| t.is_word(expected));
    if !word(0, "ALTER") || !word(1, "TABLE") {
        return false;
    }
    let mut i = 2;
    if word(i, "IF") && word(i + 1, "EXISTS") {
        i += 2;
    }
    if word(i, "ONLY") {
        i += 1;
    }
    i += 1; // The table's name.
    if matches!(token(i), Some(Token::Symbol(b'.'))) {
        i += 2;
    }
    if matches!(token(i), Some(Token::Symbol(b'*'))) {
        i += 1;
    }
    if word(i, "ON") && word(i + 1, "CLUSTER") {
        i += 3;
    }
    let mut action_start = true;
    while let Some(current) = token(i) {
        if action_start && current.is_word("DROP") {
            let keeps_data = ["CONSTRAINT", "INDEX", "PROJECTION", "STATISTICS", "STATISTIC"]
                .iter()
                .any(|verb| word(i + 1, verb));
            if !keeps_data {
                return true;
            }
        }
        action_start = matches!(current, Token::Symbol(b','));
        i += 1;
    }
    false
}
```

In `src/queries/safety.ts` add `alterDrop: "ALTER TABLE … DROP deletes a column or partition together with its data.",` after `truncate`.

- [x] **Step 4: Regenerate and run the tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs && cargo test --manifest-path src-tauri/Cargo.toml --locked queries::safety && npm run test -- tests/query-safety.test.ts && bash scripts/test-connections-live.sh --server live_designer_postgres_dropping`
Expected: all PASS. Then `npm run test:ui -- tests/ui/query-safety.spec.ts` still passes.

- [x] **Step 5: Commit**

```bash
git add src-tauri/src/queries/safety.rs src-tauri/src/metadata/wiring_tests.rs src/queries/safety.ts src/ipc/generated tests/query-safety.test.ts
git commit -m "feat: confirm ALTER TABLE statements that drop columns or partitions"
```

## Task 7: The designer dialog, opened from the explorer

**Files:**
- Create: `src/designer/useTableDesigner.ts`, `src/designer/entry.ts`
- Create: `src/components/TableDesigner.vue`, `src/components/DesignerColumns.vue`, `src/components/DesignerConstraints.vue`, `src/components/DesignerIndexes.vue`, `src/components/ColumnListPicker.vue`
- Create: `src/styles/table-designer.css`; modify `src/style.css` to import it
- Modify: `src/metadata/objectActions.ts`, `src/components/SchemaExplorer.vue`
- Create: `tests/use-table-designer.test.ts`, `tests/designer-entry.test.ts`, `tests/ui/table-designer.spec.ts`
- Modify: `tests/database-objects.test.ts`

**Interfaces:**
- Consumes: `SchemaTree.tableStructure/columnTypes/listing` (Task 2); model, validation and `designScript` (Tasks 3–5); `objectProfileTarget`, `StaleGuard` (`src/metadata/objectActions.ts`); `ConsoleRequest` (`SchemaExplorer.vue`).
- Produces: `DesignerApi`, `DesignerMode`, `DesignerHandoff`, `useTableDesigner(api, profile, mode, guard)` returning `{ status, loadError, applyError, stale, busy, original, draft, typeNames, problems, script, changed, canApply, load, prepare }`; `STALE_TABLE`, `STALE_ROUTE`; `designerMode(engine: Engine, node: MetadataNode, menuId: string): DesignerMode | null`; menu ids `design:new` (label `New Table…`) and `design:modify` (label `Modify Table…`); the `TableDesigner` component with props `{ api, profile, mode, guard }` and emits `close` and `handoff`.

- [x] **Step 1: Write the failing composable, entry and menu tests**

Create `tests/use-table-designer.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import type { ConnectionProfile } from "../src/connections/types";
import {
  STALE_ROUTE,
  STALE_TABLE,
  useTableDesigner,
  type DesignerApi,
} from "../src/designer/useTableDesigner";
import { designerStructure } from "./designerFixtures";

const profile = {
  id: "profile-1", name: "Warehouse", engine: "postgresql", host: "db.example.test",
  port: 5432, database: "sonicdb", username: "analyst", tlsMode: "disable",
  caCertificatePem: null, ssh: null, readOnly: false,
} as unknown as ConnectionProfile;
const modify = {
  kind: "modify" as const, database: "sonicdb", namespace: "designer_fixture",
  name: "orders", nodeId: "t\u001fsonicdb\u001fdesigner_fixture\u001forders",
};
const api = (over: Partial<DesignerApi> = {}): DesignerApi => ({
  tableStructure: vi.fn(async () => designerStructure("postgres-orders.json")),
  columnTypes: vi.fn(async () => ["integer", "text"]),
  listing: vi.fn(async () => []),
  ...over,
});
const guard = (current: ConnectionProfile | undefined = profile) => ({ profile: () => current });

describe("the table designer", () => {
  it("opens an unchanged table with nothing to apply", async () => {
    const designer = useTableDesigner(api(), profile, modify, guard());
    await designer.load();
    expect(designer.status.value).toBe("ready");
    expect(designer.script.value?.statements).toEqual([]);
    expect(designer.canApply.value).toBe(false);
    expect(designer.changed.value).toBe(false);
    expect(designer.typeNames.value).toEqual(["integer", "text"]);
  });

  it("hands off the script once the table is still what it read", async () => {
    const reads = api();
    const designer = useTableDesigner(reads, profile, modify, guard());
    await designer.load();
    designer.draft.value.comment = "Changed";
    expect(designer.changed.value).toBe(true);
    const handoff = await designer.prepare(true);
    expect(handoff).toEqual({
      sql: `COMMENT ON TABLE "designer_fixture"."orders" IS E'Changed';\n`,
      title: "Modify table orders",
      database: "sonicdb",
      run: true,
    });
    expect(reads.tableStructure).toHaveBeenCalledTimes(2);
  });

  it("refuses when the table changed on the server", async () => {
    const original = designerStructure("postgres-orders.json");
    const changed = { ...original, comment: "Someone else" };
    const reads = api({
      tableStructure: vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(changed),
    });
    const designer = useTableDesigner(reads, profile, modify, guard());
    await designer.load();
    designer.draft.value.comment = "Mine";
    expect(await designer.prepare(true)).toBeNull();
    expect(designer.applyError.value).toBe(STALE_TABLE);
    expect(designer.stale.value).toBe(true);
    expect(designer.canApply.value).toBe(false);
  });

  it("refuses when the profile's route changed or it was deleted", async () => {
    for (const current of [{ ...profile, host: "elsewhere.test" } as ConnectionProfile, undefined]) {
      const designer = useTableDesigner(api(), profile, modify, guard(current));
      await designer.load();
      designer.draft.value.comment = "Mine";
      expect(await designer.prepare(false)).toBeNull();
      expect(designer.applyError.value).toBe(STALE_ROUTE);
    }
  });

  it("creates from a blank draft without reading a table", async () => {
    const reads = api();
    const designer = useTableDesigner(reads, profile, { kind: "create", database: "sonicdb", namespace: "public" }, guard());
    await designer.load();
    expect(reads.tableStructure).not.toHaveBeenCalled();
    expect(designer.problems.value.map((problem) => problem.field)).toEqual(["name"]);
    designer.draft.value.name = "t";
    expect((await designer.prepare(false))?.title).toBe("Create table t");
  });

  it("reports a failed read and keeps the server's suggestions optional", async () => {
    const designer = useTableDesigner(
      api({ tableStructure: async () => Promise.reject("gone"), columnTypes: async () => Promise.reject("no") }),
      profile, modify, guard(),
    );
    await designer.load();
    expect(designer.status.value).toBe("failed");
    expect(designer.loadError.value).toBe("Could not read orders: gone");
    expect(designer.typeNames.value.length).toBeGreaterThan(0);
  });
});
```

Create `tests/designer-entry.test.ts`:

```ts
import { expect, it } from "vitest";
import { designerMode } from "../src/designer/entry";
import type { MetadataNode } from "../src/metadata/types";

const unit = "\u001f";
const node = (id: string, kind: MetadataNode["kind"], designTable = false): MetadataNode => ({
  id, kind, name: id.split(unit).at(-1)!, detail: "", expandable: true,
  capabilities: { createKinds: [], showDdl: true, editSql: true, dropSql: true, designTable },
});

it("opens New Table on a PostgreSQL schema and a ClickHouse database", () => {
  expect(designerMode("postgresql", node(["n", "sonicdb", "public"].join(unit), "namespace"), "design:new"))
    .toEqual({ kind: "create", database: "sonicdb", namespace: "public" });
  expect(designerMode("clickhouse", node(["d", "analytics"].join(unit), "database"), "design:new"))
    .toEqual({ kind: "create", database: "analytics", namespace: "analytics" });
  expect(designerMode("postgresql", node(["d", "sonicdb"].join(unit), "database"), "design:new")).toBeNull();
});

it("opens Modify Table only on a table the backend allows", () => {
  const id = ["t", "sonicdb", "public", "orders"].join(unit);
  expect(designerMode("postgresql", node(id, "table", true), "design:modify")).toEqual({
    kind: "modify", nodeId: id, database: "sonicdb", namespace: "public", name: "orders",
  });
  expect(designerMode("postgresql", node(id, "table", false), "design:modify")).toBeNull();
  const ch = ["t", "analytics", "events"].join(unit);
  expect(designerMode("clickhouse", node(ch, "table", true), "design:modify")).toMatchObject({
    database: "analytics", namespace: "analytics", name: "events",
  });
});
```

Add to `tests/database-objects.test.ts`:

```ts
it("offers the designer on designable tables and containers, never read-only", () => {
  const table = {
    id: "t", kind: "table" as const, name: "orders", detail: "", expandable: true,
    capabilities: { createKinds: [], showDdl: true, editSql: true, dropSql: true, designTable: true },
  };
  expect(objectMenu(table, false).map((item) => item.id)).toContain("design:modify");
  expect(objectMenu(table, true).map((item) => item.id)).not.toContain("design:modify");
  expect(objectMenu({ ...table, capabilities: { ...table.capabilities, designTable: false } }, false)
    .map((item) => item.id)).not.toContain("design:modify");
  const schema = { id: "n", kind: "namespace" as const, name: "public", detail: "", expandable: true };
  expect(containerMenu(schema, "postgresql", false)[0]).toMatchObject({ id: "design:new", label: "New Table…" });
  expect(containerMenu(schema, "postgresql", true)).toEqual([]);
});
```

- [x] **Step 2: Run them to see them fail**

Run: `npm run test -- tests/use-table-designer.test.ts tests/designer-entry.test.ts tests/database-objects.test.ts`
Expected: FAIL, the modules and menu items do not exist.

- [x] **Step 3: Implement the composable and the entry**

Create `src/designer/useTableDesigner.ts`:

```ts
import { computed, ref, shallowRef } from "vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import { objectProfileTarget, type StaleGuard } from "../metadata/objectActions";
import type { MetadataNode } from "../metadata/types";
import { designScript } from "./generate";
import { blankDraft, draftFromStructure, fallbackTypes, type TableDraft, type TableStructure } from "./model";
import { validateDraft } from "./validate";

export interface DesignerApi {
  tableStructure(profileId: string, nodeId: string): Promise<TableStructure>;
  columnTypes(profileId: string, database: string): Promise<string[]>;
  listing(profileId: string, parentId: string): Promise<MetadataNode[]>;
}
export type DesignerMode =
  | { kind: "create"; database: string; namespace: string }
  | { kind: "modify"; database: string; namespace: string; name: string; nodeId: string };
/** What the dialog gives the console: the script, its tab, and whether to run it. */
export interface DesignerHandoff {
  sql: string;
  title: string;
  database: string;
  run: boolean;
}

export const STALE_TABLE =
  "The table changed after this dialog read it. Reload to start again from its current structure; your edits will be discarded.";
export const STALE_ROUTE =
  "This connection's settings changed while the dialog was open. Close it and open the table again.";

/**
 * The dialog's state. It produces text only: `prepare` re-reads the table and
 * checks the route the dialog opened on, and returns a script for a console
 * to run, or null with the reason in `applyError`.
 */
export function useTableDesigner(
  api: DesignerApi,
  profile: ConnectionProfile,
  mode: DesignerMode,
  guard: Pick<StaleGuard, "profile">,
) {
  const target = objectProfileTarget(profile);
  const status = ref<"loading" | "ready" | "failed">("loading");
  const loadError = ref("");
  const applyError = ref("");
  const stale = ref(false);
  const busy = ref(false);
  const original = shallowRef<TableStructure | null>(null);
  const draft = ref<TableDraft>(blankDraft(profile.engine, mode.database, mode.namespace));
  let initial = JSON.stringify(draft.value);
  const typeNames = ref<string[]>(fallbackTypes(profile.engine));
  const problems = computed(() => validateDraft(draft.value, original.value));
  const script = computed(() => (problems.value.length ? null : designScript(original.value, draft.value)));
  const changed = computed(() => JSON.stringify(draft.value) !== initial);
  const canApply = computed(
    () => status.value === "ready" && !busy.value && !stale.value && !!script.value?.statements.length,
  );

  async function load() {
    status.value = "loading";
    loadError.value = "";
    applyError.value = "";
    stale.value = false;
    void api.columnTypes(profile.id, mode.database).then(
      (names) => {
        if (names.length) typeNames.value = names;
      },
      () => {},
    );
    try {
      if (mode.kind === "modify") {
        const structure = await api.tableStructure(profile.id, mode.nodeId);
        original.value = structure;
        draft.value = draftFromStructure(structure);
      } else {
        original.value = null;
        draft.value = blankDraft(profile.engine, mode.database, mode.namespace);
      }
      initial = JSON.stringify(draft.value);
      status.value = "ready";
    } catch (error) {
      loadError.value = `Could not read ${mode.kind === "modify" ? mode.name : "the schema"}: ${errorText(error)}`;
      status.value = "failed";
    }
  }

  async function prepare(run: boolean): Promise<DesignerHandoff | null> {
    const current = script.value;
    if (!canApply.value || !current) return null;
    busy.value = true;
    applyError.value = "";
    try {
      if (mode.kind === "modify") {
        const fresh = await api.tableStructure(profile.id, mode.nodeId);
        if (JSON.stringify(fresh) !== JSON.stringify(original.value)) {
          stale.value = true;
          applyError.value = STALE_TABLE;
          return null;
        }
      }
      const now = guard.profile();
      if (!now || objectProfileTarget(now) !== target) {
        applyError.value = STALE_ROUTE;
        return null;
      }
      return {
        sql: current.sql,
        title: mode.kind === "create" ? `Create table ${draft.value.name}` : `Modify table ${mode.name}`,
        database: mode.database,
        run,
      };
    } catch (error) {
      applyError.value = `Could not check the table before applying: ${errorText(error)}`;
      return null;
    } finally {
      busy.value = false;
    }
  }

  return { status, loadError, applyError, stale, busy, original, draft, typeNames, problems, script, changed, canApply, load, prepare };
}

export type TableDesigner = ReturnType<typeof useTableDesigner>;
```

Create `src/designer/entry.ts`:

```ts
import type { Engine } from "../connections/types";
import { parseRelationId } from "../metadata/tableData";
import { SEPARATOR } from "../metadata/tree";
import type { MetadataNode } from "../metadata/types";
import type { DesignerMode } from "./useTableDesigner";

export const DESIGN_NEW = "design:new";
export const DESIGN_MODIFY = "design:modify";

/** The dialog a menu choice opens, or null when the node cannot have it. */
export function designerMode(engine: Engine, node: MetadataNode, menuId: string): DesignerMode | null {
  const [tag, ...parts] = node.id.split(SEPARATOR);
  if (menuId === DESIGN_NEW) {
    if (engine === "postgresql" && tag === "n" && parts.length === 2)
      return { kind: "create", database: parts[0]!, namespace: parts[1]! };
    if (engine === "clickhouse" && tag === "d" && parts.length === 1)
      return { kind: "create", database: parts[0]!, namespace: parts[0]! };
    return null;
  }
  if (menuId !== DESIGN_MODIFY || !node.capabilities?.designTable) return null;
  const relation = parseRelationId(node.id);
  if (!relation) return null;
  return {
    kind: "modify",
    nodeId: node.id,
    database: relation.database ?? relation.namespace,
    namespace: relation.namespace,
    name: relation.relation,
  };
}
```

In `src/metadata/objectActions.ts`, in `objectMenu`'s relation branch push `{ id: "design:modify", label: "Modify Table…", glyph: "✎" }` right after the `Show DDL` item when `caps?.designTable && !readOnly`; in `containerMenu`'s PostgreSQL schema case return `[{ id: "design:new", label: "New Table…", glyph: "+" }, ...createItems(…)]` (the read-only early return stays first). ClickHouse databases get the item in Task 11, once ClickHouse scripts exist.

- [x] **Step 4: Run the deterministic tests**

Run: `npm run test -- tests/use-table-designer.test.ts tests/designer-entry.test.ts tests/database-objects.test.ts`
Expected: PASS.

- [x] **Step 5: Build the dialog**

`TableDesigner.vue` owns the `<dialog>`, the sections and the output; the section components edit `designer.draft.value` in place and receive `designer` as a prop. Every accessible name below is what the WebKit tests use.

```vue
<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { StaleGuard } from "../metadata/objectActions";
import { useTableDesigner, type DesignerApi, type DesignerHandoff, type DesignerMode } from "../designer/useTableDesigner";
import DesignerColumns from "./DesignerColumns.vue";
import DesignerConstraints from "./DesignerConstraints.vue";
import DesignerIndexes from "./DesignerIndexes.vue";

const props = defineProps<{ api: DesignerApi; profile: ConnectionProfile; mode: DesignerMode; guard: StaleGuard }>();
const emit = defineEmits<{ close: []; handoff: [request: DesignerHandoff] }>();
const designer = useTableDesigner(props.api, props.profile, props.mode, props.guard);
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
type Section = "columns" | "keys" | "foreignKeys" | "checks" | "indexes" | "engine";
const sections = computed<[Section, string][]>(() =>
  props.profile.engine === "clickhouse"
    ? [["columns", "Columns"], ["indexes", "Indexes"], ["engine", "Engine"]]
    : [["columns", "Columns"], ["keys", "Keys"], ["foreignKeys", "Foreign Keys"], ["checks", "Checks"], ["indexes", "Indexes"]],
);
const section = ref<Section>("columns");
const confirmingClose = ref(false);
const heading = computed(() =>
  props.mode.kind === "create" ? `New table in ${props.mode.namespace}` : `Modify table ${props.mode.name}`,
);
const preview = computed(() => {
  if (designer.problems.value.length) return "-- Fix the problems above to see the SQL.";
  const sql = designer.script.value?.sql ?? "";
  return sql || "-- No changes.";
});
onMounted(() => {
  dialog.value?.showModal();
  void designer.load();
});
function requestClose() {
  if (designer.changed.value && !designer.stale.value) confirmingClose.value = true;
  else dialog.value?.close();
}
async function apply(run: boolean) {
  const handoff = await designer.prepare(run);
  if (!handoff) return;
  emit("handoff", handoff);
  dialog.value?.close();
}
</script>

<template>
  <dialog ref="dialog" class="table-designer" :aria-label="heading" @close="emit('close')" @cancel.prevent="requestClose">
    <header class="designer-header">
      <h2>{{ heading }}</h2>
      <p class="designer-target">{{ profile.name }} · {{ mode.database }} · {{ mode.namespace }}</p>
    </header>
    <p v-if="designer.status.value === 'loading'" role="status">Reading the table…</p>
    <p v-else-if="designer.status.value === 'failed'" role="alert">
      {{ designer.loadError.value }}
      <button @click="designer.load()">Try again</button>
    </p>
    <template v-else>
      <fieldset class="designer-table" :disabled="designer.busy.value">
        <label>Name <input v-model="designer.draft.value.name" aria-label="Table name" spellcheck="false" autocapitalize="off" autocorrect="off" /></label>
        <label>Comment <input v-model="designer.draft.value.comment" aria-label="Table comment" /></label>
        <p v-if="designer.draft.value.fixed" class="designer-fixed" aria-label="Fixed clause">{{ designer.draft.value.fixed }}</p>
      </fieldset>
      <div role="tablist" aria-label="Table parts" class="designer-tabs">
        <button v-for="[id, label] in sections" :key="id" role="tab" :aria-selected="section === id" @click="section = id">{{ label }}</button>
      </div>
      <fieldset role="tabpanel" class="designer-section" :disabled="designer.busy.value">
        <DesignerColumns v-if="section === 'columns'" :designer="designer" />
        <DesignerConstraints v-else-if="section === 'keys' || section === 'foreignKeys' || section === 'checks'" :designer="designer" :api="api" :profile="profile" :part="section as 'keys' | 'foreignKeys' | 'checks'" />
        <DesignerIndexes v-else-if="section === 'indexes'" :designer="designer" />
      </fieldset>
      <section class="designer-output">
        <ul v-if="designer.problems.value.length" aria-label="Problems" class="designer-problems">
          <li v-for="problem in designer.problems.value" :key="problem.field + problem.message">{{ problem.message }}</li>
        </ul>
        <ul v-if="designer.script.value?.warnings.length" aria-label="Warnings" class="designer-warnings">
          <li v-for="warning in designer.script.value.warnings" :key="warning.message">{{ warning.message }}</li>
        </ul>
        <pre aria-label="SQL preview" class="designer-preview">{{ preview }}</pre>
      </section>
      <p v-if="designer.applyError.value" role="alert">
        {{ designer.applyError.value }}
        <button v-if="designer.stale.value" @click="designer.load()">Reload</button>
      </p>
      <div class="dialog-actions">
        <button @click="requestClose">Cancel</button>
        <button :disabled="!designer.canApply.value" @click="apply(false)">Open in Console</button>
        <button class="primary" :disabled="!designer.canApply.value" @click="apply(true)">Execute</button>
      </div>
    </template>
    <div v-if="confirmingClose" role="alertdialog" aria-label="Discard changes?" class="designer-discard">
      <p>Discard your changes to this table?</p>
      <button @click="dialog?.close()">Discard</button>
      <button autofocus @click="confirmingClose = false">Keep editing</button>
    </div>
  </dialog>
</template>
```

`DesignerColumns.vue` — the grid the tests drive most. A dropped row is struck through by CSS (`.dropped`); a locked column disables name, type and remove and shows why as its title. A new column lands below the selected row wherever `canMoveColumn` lets it, which is where ClickHouse's `ADD COLUMN … AFTER` will put it:

```vue
<script setup lang="ts">
import { computed, ref } from "vue";
import {
  addColumn,
  canMoveColumn,
  moveColumn,
  removeColumn,
  restoreColumn,
  type ColumnDraft,
} from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
const pg = computed(() => draft.value.engine === "postgresql");
const selected = ref<number | null>(null);
const current = computed(() => draft.value.columns.find((column) => column.uid === selected.value) ?? null);
const invalid = (column: ColumnDraft, key: string) =>
  props.designer.problems.value.some((problem) => problem.field === `columns.${column.uid}.${key}`);
const before = (column: ColumnDraft) =>
  props.designer.original.value?.columns.find((item) => item.name === column.original);
const typeChanged = (column: ColumnDraft) => {
  const server = before(column);
  return !!server && column.dataType.trim() !== server.dataType;
};
function add() {
  const anchor = draft.value.columns.findIndex((item) => item.uid === selected.value);
  const column = addColumn(draft.value);
  if (anchor >= 0)
    while (draft.value.columns.indexOf(column) > anchor + 1 && canMoveColumn(draft.value, column.uid, -1))
      moveColumn(draft.value, column.uid, -1);
  selected.value = column.uid;
}
function setIdentity(column: ColumnDraft, value: string) {
  column.identity = value === "always" || value === "byDefault" ? value : null;
  if (column.identity) column.notNull = true;
}
</script>

<template>
  <table aria-label="Columns" class="designer-grid">
    <thead>
      <tr><th>Name</th><th>Type</th><th v-if="pg">Not null</th><th>Default</th><th>Comment</th></tr>
    </thead>
    <tbody>
      <tr
        v-for="(column, index) in draft.columns"
        :key="column.uid"
        :class="{ dropped: column.dropped, selected: column.uid === selected }"
        :title="column.locked ?? undefined"
        @focusin="selected = column.uid"
        @click="selected = column.uid"
      >
        <td><input v-model="column.name" :aria-label="`Column ${index + 1} name`" :disabled="column.dropped || !!column.locked" :aria-invalid="invalid(column, 'name')" spellcheck="false" autocapitalize="off" autocorrect="off" /></td>
        <td><input v-model="column.dataType" :aria-label="`Column ${index + 1} type`" list="designer-types" :disabled="column.dropped || !!column.locked" :aria-invalid="invalid(column, 'dataType')" spellcheck="false" autocapitalize="off" autocorrect="off" /></td>
        <td v-if="pg"><input v-model="column.notNull" type="checkbox" :aria-label="`Column ${index + 1} not null`" :disabled="column.dropped || !!column.identity" /></td>
        <td><input v-model="column.defaultExpression" :aria-label="`Column ${index + 1} default`" :disabled="column.dropped || !!column.identity || !!column.generated" :aria-invalid="invalid(column, 'defaultExpression')" spellcheck="false" autocapitalize="off" autocorrect="off" /></td>
        <td><input v-model="column.comment" :aria-label="`Column ${index + 1} comment`" :disabled="column.dropped" /></td>
      </tr>
    </tbody>
  </table>
  <datalist id="designer-types">
    <option v-for="name in designer.typeNames.value" :key="name" :value="name" />
  </datalist>
  <div class="designer-row-actions">
    <button @click="add">Add column</button>
    <button v-if="current?.dropped" @click="restoreColumn(draft, current.uid)">Restore column</button>
    <button v-else :disabled="!current || !!current.locked" @click="current && removeColumn(draft, current.uid)">Remove column</button>
    <button :disabled="!current || !canMoveColumn(draft, current.uid, -1)" @click="current && moveColumn(draft, current.uid, -1)">Move column up</button>
    <button :disabled="!current || !canMoveColumn(draft, current.uid, 1)" @click="current && moveColumn(draft, current.uid, 1)">Move column down</button>
  </div>
  <div v-if="current && !current.dropped" class="designer-detail">
    <template v-if="pg">
      <label>Identity
        <select :value="current.identity ?? ''" @change="setIdentity(current, ($event.target as HTMLSelectElement).value)">
          <option value="">None</option><option value="always">Always</option><option value="byDefault">By default</option>
        </select>
      </label>
      <label>Generated expression <input v-model="current.generated" :readonly="current.original !== null" spellcheck="false" /></label>
      <label>Collation <input v-model="current.collation" spellcheck="false" /></label>
      <label v-if="typeChanged(current)">USING expression <input v-model="current.using" spellcheck="false" /></label>
    </template>
    <template v-else>
      <label>Default kind
        <select v-model="current.defaultKind">
          <option>DEFAULT</option><option>MATERIALIZED</option><option>ALIAS</option><option>EPHEMERAL</option>
        </select>
      </label>
      <label>Codec <input v-model="current.codec" spellcheck="false" /></label>
    </template>
  </div>
</template>
```

`ColumnListPicker.vue` — an ordered column list for keys, foreign keys and PostgreSQL index parts:

```vue
<script setup lang="ts">
import { computed } from "vue";
import { columnName, type TableDraft } from "../designer/model";

const props = defineProps<{ draft: TableDraft; modelValue: number[]; label: string }>();
const emit = defineEmits<{ "update:modelValue": [value: number[]] }>();
const available = computed(() =>
  props.draft.columns.filter((column) => !column.dropped && !props.modelValue.includes(column.uid)),
);
function moveUp(index: number) {
  const next = [...props.modelValue];
  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
  emit("update:modelValue", next);
}
function add(event: Event) {
  const select = event.target as HTMLSelectElement;
  if (select.value) emit("update:modelValue", [...props.modelValue, Number(select.value)]);
  select.value = "";
}
</script>

<template>
  <div class="column-list" role="group" :aria-label="label">
    <ol>
      <li v-for="(uid, index) in modelValue" :key="uid">
        {{ columnName(draft, uid) }}
        <button :disabled="index === 0" :aria-label="`Move ${columnName(draft, uid)} up`" @click="moveUp(index)">↑</button>
        <button :aria-label="`Remove ${columnName(draft, uid)} from ${label}`" @click="emit('update:modelValue', modelValue.filter((value) => value !== uid))">×</button>
      </li>
    </ol>
    <select :aria-label="`Add column to ${label}`" @change="add">
      <option value="">Add column…</option>
      <option v-for="column in available" :key="column.uid" :value="column.uid">{{ column.name }}</option>
    </select>
  </div>
</template>
```

`DesignerConstraints.vue` (props `{ designer; api: DesignerApi; profile: ConnectionProfile; part: "keys" | "foreignKeys" | "checks" }`):
- Keys: buttons `Add primary key` (disabled when one exists) and `Add unique key`; per key `Key name` and a `ColumnListPicker` labelled `Key columns`.
- Foreign keys: `Add foreign key`; per item `Foreign key name`, `ColumnListPicker` `Foreign key columns`, `Referenced schema`, `Referenced table` (a `<datalist>` filled from `api.listing(profile.id, namespaceId(database, targetNamespace))` table and view names), `Referenced columns` (a `<datalist>`-backed list filled from `api.listing(profile.id, relationId(database, targetNamespace, targetTable))` column names, each entry removable), `On update` and `On delete` (`No action`, `Restrict`, `Cascade`, `Set null`, `Set default`), checkboxes `Deferrable` and `Initially deferred`.
- Checks: `Add check`; per item `Check name` and `Check expression`.
- Every item that is not `editable` shows its `definition` read-only beside a name field and `Drop`/`Restore`; the read-only exclusion constraints (`draft.constraints`) are listed under Checks the same way.

`DesignerIndexes.vue` (props `{ designer }`), PostgreSQL: `Add index`; per index `Index name`, checkbox `Unique`, `Method` (`btree`, `hash`, `gist`, `gin`, `spgist`, `brin`), parts as an ordered list mixing columns (via a `<select aria-label="Add column to index">`) and expressions (button `Add expression part`, inputs `Index expression N`), `Predicate`. Non-editable indexes show their definition with `Drop`/`Restore`.

`src/styles/table-designer.css`: the dialog uses the existing dialog tokens, `width: min(1100px, 96vw)`, `max-height: 92vh`, a two-row grid (form above, output below) whose preview scrolls with `max-height: 30vh`, and `.designer-section` with `flex-basis: auto` — never a percentage basis, which WebKit resolved to zero in `.history-scroll`. Import it from `src/style.css` beside the other style files.

- [x] **Step 6: Open the dialog from the explorer**

In `SchemaExplorer.vue` add `run?: boolean` to `ConsoleRequest` with the doc comment `/** Run the whole tab once it opens, as Run All would. */`, and:

```ts
const designer = ref<{ profile: ConnectionProfile; mode: DesignerMode } | null>(null);
function openDesigner(profile: ConnectionProfile, node: MetadataNode, id: string) {
  const mode = designerMode(profile.engine, node, id);
  if (mode && !profile.readOnly) designer.value = { profile, mode };
  return !!mode;
}
function handoff(request: DesignerHandoff) {
  const profile = designer.value?.profile;
  designer.value = null;
  if (profile)
    emit("console", { profile, database: request.database, sql: request.sql, title: request.title, run: request.run });
}
```

At the top of `chooseFromMenu`'s `database` branch and before `parseObjectMenuId(id)` in the node branch, add `if (id.startsWith("design:") && openDesigner(profile, target.node, id)) return;` (the node branch uses `node`). In the template, after `GoToTable`:

```vue
<TableDesigner
  v-if="designer"
  :key="designer.mode.kind === 'modify' ? designer.mode.nodeId : designer.mode.namespace"
  :api="tree"
  :profile="designer.profile"
  :mode="designer.mode"
  :guard="staleGuard(designer.profile)"
  @close="designer = null"
  @handoff="handoff"
/>
```

`ConnectionManager.vue` already re-emits `console` unchanged; `App.vue` ignores `run` until Task 8.

- [x] **Step 7: Write the WebKit acceptance for opening and Open in Console**

Create `tests/ui/table-designer.spec.ts`:

```ts
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const orders = JSON.parse(
  readFileSync(new URL("../fixtures/designer/postgres-orders.json", import.meta.url), "utf8"),
);
const base = {
  engine: "postgresql", port: 5432, username: "analyst", tlsMode: "disable",
  caCertificatePem: null, connectTimeoutSeconds: 10, queryTimeoutSeconds: 30,
  ssh: null, historyEnabled: false, databases: [], folder: "", hasPassword: true,
};
const warehouse = { ...base, id: "profile-1", name: "Warehouse", host: "db.example.test", database: "sonicdb", targetKey: "route-1", readOnly: false };
const guarded = { ...base, id: "profile-2", name: "Guarded", host: "guarded.example.test", database: "sonicdb", targetKey: "route-2", readOnly: true };

/** The native boundary: a schema holding orders, its structure, and a console that records what it runs. */
async function native(page: Page, options: { changedOnApply?: boolean; dropWarnings?: boolean } = {}) {
  await page.addInitScript(
    ({ profiles, orders, options }) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const state = { calls: [] as { command: string; [key: string]: unknown }[], structureReads: 0 };
      const caps = { createKinds: [], showDdl: true, editSql: true, dropSql: true, designTable: true };
      const listing = (parent: string | null) => {
        if (parent === null) return [{ id: id("d", "sonicdb"), kind: "database", name: "sonicdb", detail: "", expandable: true }];
        if (parent === id("d", "sonicdb")) return [{ id: id("n", "sonicdb", "designer_fixture"), kind: "namespace", name: "designer_fixture", detail: "", expandable: true }];
        if (parent === id("n", "sonicdb", "designer_fixture"))
          return [{ id: id("t", "sonicdb", "designer_fixture", "orders"), kind: "table", name: "orders", detail: "", expandable: true, capabilities: caps }];
        return [];
      };
      const session = (profileId: unknown) => ({
        profileId, engine: "postgresql", activity: "idle", transaction: "none", affinity: "clean",
        connected: true, queryId: null, transactionStartedAt: null, capabilities: [],
      });
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            state.calls.push({ command, ...args });
            if (command === "plugin:event|listen") return args.handler;
            if (command === "list_connections") return profiles;
            if (command === "metadata_search_path") return ["designer_fixture"];
            if (command === "metadata_children")
              return { nodes: listing(args.parentId ?? null), truncated: false, source: "server", loadedAtMs: Date.now(), warning: null };
            if (command === "metadata_column_types") return ["bigint", "integer", "text", "timestamp with time zone"];
            if (command === "metadata_table_structure") {
              state.structureReads++;
              return options.changedOnApply && state.structureReads > 1 ? { ...orders, comment: "Changed elsewhere" } : orders;
            }
            if (command === "query_safety")
              return options.dropWarnings && /DROP COLUMN/.test(String(args.sql)) ? ["alterDrop"] : [];
            if (command === "execute_query")
              return {
                queryId: args.queryId, status: "completed", elapsedMs: 1, rowsSeen: "0", message: "Done",
                session: session(args.profileId),
                result: { resultId: String(args.queryId), status: "completed", sets: [], rowsRetained: 0, retainedBytes: 0, limitReason: null },
                messages: [], messagesTruncated: false,
              };
            if (command === "session_snapshot") return session(args.profileId);
            return null;
          },
        },
      });
    },
    { profiles: [warehouse, guarded], orders, options },
  );
  await page.goto("/");
}

const tree = (page: Page) => page.getByRole("tree", { name: "Connections and objects" });
const row = (page: Page, name: string) => tree(page).getByRole("treeitem", { name, exact: true });
const calls = (page: Page, command: string) =>
  page.evaluate((wanted) => (window as any).__designer.calls.filter((call: any) => call.command === wanted), command);
const activeTab = (page: Page) => page.getByRole("tablist", { name: "SQL tabs" }).locator('[aria-selected="true"]');

async function openSchema(page: Page, profile = "Warehouse") {
  await tree(page).locator(".connection-node").filter({ has: page.locator("strong", { hasText: new RegExp(`^${profile}$`) }) }).click();
  await row(page, "sonicdb").click();
  await row(page, "designer_fixture").click();
}

test("New Table previews CREATE TABLE and Open in Console runs nothing", async ({ page }) => {
  await native(page);
  await openSchema(page);
  await row(page, "designer_fixture").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "New table in designer_fixture" });
  await expect(dialog.getByLabel("Problems")).toContainText("Name the table.");
  await dialog.getByLabel("Table name").fill("invoices");
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 2 name").fill("total");
  await dialog.getByLabel("Column 2 type").fill("numeric(12,2)");
  await dialog.getByLabel("Column 2 not null").check();
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    'CREATE TABLE "designer_fixture"."invoices" (\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    "total" numeric(12,2) NOT NULL,\n    PRIMARY KEY ("id")\n);\n',
  );
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Create table invoices");
  await expect(page.locator(".cm-content")).toContainText('CREATE TABLE "designer_fixture"."invoices"');
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Modify Table shows only the changes, keeping a rename a rename", async ({ page }) => {
  await native(page);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table orders" });
  await expect(dialog.getByLabel("SQL preview")).toHaveText("-- No changes.");
  await expect(dialog.getByRole("button", { name: "Execute" })).toBeDisabled();
  await dialog.getByLabel("Column 3 name").fill("state");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "Status" TO "state";\n',
  );
  const [read] = await calls(page, "metadata_table_structure");
  expect(read).toMatchObject({ profileId: "profile-1" });
});

test("a read-only connection offers no designer", async ({ page }) => {
  await native(page);
  await openSchema(page, "Guarded");
  await row(page, "designer_fixture").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "New Table…" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await row(page, "orders").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Modify Table…" })).toHaveCount(0);
});
```

- [x] **Step 8: Run the WebKit tests**

Run: `npm run test:ui -- tests/ui/table-designer.spec.ts tests/ui/database-objects.spec.ts tests/ui/schema-explorer.spec.ts`
Expected: PASS. Fix layout or labels in the components, not the assertions. Then `npm run format && npm run typecheck:tests && npm run build`.

- [x] **Step 9: Commit**

```bash
git add src tests
git commit -m "feat: open a table designer dialog from the explorer"
```

## Task 8: Execute through the Run path, stale guards and discarding

**Files:**
- Modify: `src/App.vue` (`openConsole`)
- Modify: `tests/ui/table-designer.spec.ts`

**Interfaces:**
- Consumes: `ConsoleRequest.run` (Task 7); `executeQuery` from `useQueryExecution` in `App.vue`.
- Produces: a console request with `run: true` opens the tab and runs its whole document once through `runQuery(tabId, true)`.

- [x] **Step 1: Write the failing WebKit tests**

Append to `tests/ui/table-designer.spec.ts`:

```ts
async function modify(page: Page, options: Parameters<typeof native>[1] = {}) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  return page.getByRole("dialog", { name: "Modify table orders" });
}

test("Execute runs the displayed script once in a new console", async ({ page }) => {
  const dialog = await modify(page);
  await dialog.getByLabel("Table comment").fill("Customer orders, 2026");
  const sql = await dialog.getByLabel("SQL preview").textContent();
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Modify table orders");
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  expect((await calls(page, "execute_query"))[0]).toMatchObject({ profileId: "profile-1", sql });
});

test("dropping a column asks before it runs", async ({ page }) => {
  const dialog = await modify(page, { dropWarnings: true });
  await dialog.getByLabel("Column 5 name").click();
  await dialog.getByRole("button", { name: "Remove column" }).click();
  await expect(dialog.getByLabel("Warnings")).toContainText('Dropping column "note" deletes its data.');
  await dialog.getByRole("button", { name: "Execute" }).click();
  const confirm = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(confirm).toContainText("ALTER TABLE … DROP");
  expect(await calls(page, "execute_query")).toEqual([]);
  await confirm.getByRole("button", { name: "Run anyway" }).click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  expect((await calls(page, "execute_query"))[0]).toMatchObject({ dangerousConfirmed: true });
});

test("a table that changed since the dialog read it opens nothing", async ({ page }) => {
  const dialog = await modify(page, { changedOnApply: true });
  await dialog.getByLabel("Table comment").fill("Mine");
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The table changed after this dialog read it.");
  await expect(dialog.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expect(page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab", { name: "Modify table orders" })).toHaveCount(0);
  expect(await calls(page, "execute_query")).toEqual([]);
  await dialog.getByRole("button", { name: "Reload" }).click();
  await expect(dialog.getByLabel("Table comment")).toHaveValue("Changed elsewhere");
});

test("closing with changes asks first; Escape without changes just closes", async ({ page }) => {
  const dialog = await modify(page);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await row(page, "orders").focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Modify Table…" }).press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Table comment").fill("Mine");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const discard = dialog.getByRole("alertdialog", { name: "Discard changes?" });
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog.getByLabel("Table comment")).toHaveValue("Mine");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await discard.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).not.toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
});
```

- [x] **Step 2: Run them to see Execute fail**

Run: `npm run test:ui -- tests/ui/table-designer.spec.ts`
Expected: the two Execute tests FAIL with no `execute_query` call; the stale and discard tests already pass.

- [x] **Step 3: Run a handed-off script in its new tab**

In `src/App.vue`, end `openConsole` with:

```ts
  // A designer's Execute: the whole tab, once, through the ordinary Run path
  // with its confirmation, read-only refusal, history and Messages.
  if (request.run && request.sql) void nextTick(() => executeQuery(tab.id, true));
```

Import `nextTick` from `vue` if `App.vue` does not already.

- [x] **Step 4: Run the WebKit tests**

Run: `npm run test:ui -- tests/ui/table-designer.spec.ts tests/ui/query-safety.spec.ts tests/ui/query-console.spec.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/App.vue tests/ui/table-designer.spec.ts
git commit -m "feat: run a designed table script through the console's Run path"
```

---

# Phase B — ClickHouse

## Task 9: ClickHouse table structure and type names

**Files:**
- Create: `src-tauri/src/metadata/structure/clickhouse.rs`; modify `structure/mod.rs` (module), `structure/tests.rs`, `structure/live_tests.rs`
- Modify: `src-tauri/src/metadata/clickhouse.rs` (`table_structure`, `column_types`), `src-tauri/src/metadata/mod.rs` (dispatch)
- Create: `tests/fixtures/designer/clickhouse.sql`, `tests/fixtures/designer/clickhouse-events.json`

**Interfaces:**
- Consumes: Task 1's model; `ClickHouseCatalog::rows`, `clickhouse::text`.
- Produces: `structure::clickhouse::read(catalog: &ClickHouseCatalog, namespace: &str, relation: &str) -> Result<TableStructure, String>`; `structure::clickhouse::strip_codec(text: &str) -> Option<String>`; `ClickHouseCatalog::table_structure(&self, id: &NodeId)`; `ClickHouseCatalog::column_types(&self)`.

- [x] **Step 1: Write the failing deterministic tests**

Add to `structure/tests.rs`:

```rust
#[test]
fn clickhouse_codecs_are_kept_without_their_wrapper() {
    use super::clickhouse::strip_codec;
    assert_eq!(strip_codec("CODEC(ZSTD(3))").as_deref(), Some("ZSTD(3)"));
    assert_eq!(strip_codec("CODEC(Delta(4), LZ4)").as_deref(), Some("Delta(4), LZ4"));
    assert_eq!(strip_codec(""), None);
}

#[test]
fn clickhouse_statements_bind_their_names() {
    use super::clickhouse::{COLUMNS_SQL, INDEXES_SQL, TABLE_SQL, TYPES_SQL};
    for sql in [TABLE_SQL, COLUMNS_SQL, INDEXES_SQL] {
        assert!(sql.contains("{namespace:String}") && sql.contains("{relation:String}"), "{sql}");
        assert!(sql.ends_with("FORMAT JSONCompactEachRow"), "{sql}");
    }
    assert!(TYPES_SQL.contains("alias_to = ''"));
}
```

- [x] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::structure`
Expected: compile error, `structure::clickhouse` missing.

- [x] **Step 3: Implement the reader**

Add `pub(crate) mod clickhouse;` to `structure/mod.rs`. Create `structure/clickhouse.rs`:

```rust
//! One ClickHouse table as the designer edits it, from the system tables.
//! Names travel as typed parameters, never inside the statement.

use super::{ClickHouseTable, IndexPart, StructureColumn, StructureIndex, TableStructure};
use crate::connections::model::Engine;
use crate::metadata::clickhouse::{text, ClickHouseCatalog};

pub const TABLE_SQL: &str = "SELECT engine, engine_full, sorting_key, primary_key, \
partition_key, sampling_key, comment FROM system.tables \
WHERE database = {namespace:String} AND name = {relation:String} \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const COLUMNS_SQL: &str = "SELECT name, type, default_kind, default_expression, comment, \
compression_codec, is_in_sorting_key, is_in_primary_key, is_in_partition_key, is_in_sampling_key \
FROM system.columns WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY position LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const INDEXES_SQL: &str = "SELECT name, expr, type_full, granularity \
FROM system.data_skipping_indices WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const TYPES_SQL: &str = "SELECT name FROM system.data_type_families WHERE alias_to = '' \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

const LIMIT: usize = 1000;

/// `CODEC(ZSTD(3))` as `ZSTD(3)`, which is what the dialog edits.
pub fn strip_codec(text: &str) -> Option<String> {
    let inner = text.strip_prefix("CODEC(")?.strip_suffix(')')?;
    (!inner.is_empty()).then(|| inner.to_string())
}

fn flag(row: &[serde_json::Value], index: usize) -> bool {
    row.get(index).and_then(serde_json::Value::as_u64) == Some(1)
}

fn optional(text: String) -> Option<String> {
    (!text.is_empty()).then_some(text)
}

pub async fn read(catalog: &ClickHouseCatalog, namespace: &str, relation: &str) -> Result<TableStructure, String> {
    let names = [("namespace", namespace), ("relation", relation)];
    let table = catalog
        .rows(TABLE_SQL, &names, 1)
        .await?
        .into_iter()
        .next()
        .ok_or("The table no longer exists, or this account cannot read it.")?;
    let engine_name = text(&table, 0)?;
    if !engine_name.ends_with("MergeTree") {
        return Err("Only MergeTree-family tables can be opened in the table designer.".into());
    }
    let mut columns = Vec::new();
    for row in catalog.rows(COLUMNS_SQL, &names, LIMIT).await? {
        let locked = if flag(&row, 6) || flag(&row, 7) {
            Some("This column is part of the table's sorting or primary key.")
        } else if flag(&row, 8) {
            Some("This column is part of the table's partition key.")
        } else if flag(&row, 9) {
            Some("This column is part of the table's sampling key.")
        } else {
            None
        };
        columns.push(StructureColumn {
            name: text(&row, 0)?,
            data_type: text(&row, 1)?,
            not_null: false,
            default_kind: optional(text(&row, 2)?),
            default_expression: optional(text(&row, 3)?),
            identity: None,
            generated: None,
            collation: None,
            comment: optional(text(&row, 4)?),
            codec: strip_codec(&text(&row, 5)?),
            locked: locked.map(str::to_string),
        });
    }
    let mut indexes = Vec::new();
    for row in catalog.rows(INDEXES_SQL, &names, LIMIT).await? {
        // UInt64 arrives quoted unless the server is told otherwise.
        let granularity = match row.get(3) {
            Some(serde_json::Value::String(value)) => value.parse().ok(),
            Some(value) => value.as_u64().and_then(|value| u32::try_from(value).ok()),
            None => None,
        };
        let name = text(&row, 0)?;
        let expression = text(&row, 1)?;
        let method = text(&row, 2)?;
        indexes.push(StructureIndex {
            definition: format!("INDEX {name} {expression} TYPE {method} GRANULARITY {}", granularity.unwrap_or(1)),
            name,
            unique: false,
            method,
            parts: vec![IndexPart::Expression(expression)],
            predicate: None,
            granularity,
            editable: true,
        });
    }
    Ok(TableStructure {
        engine: Engine::ClickHouse,
        database: namespace.to_string(),
        namespace: namespace.to_string(),
        name: relation.to_string(),
        comment: optional(text(&table, 6)?),
        owned: true,
        columns,
        keys: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        constraints: Vec::new(),
        indexes,
        partition_key: None,
        clickhouse: Some(ClickHouseTable {
            engine_name,
            engine_clause: text(&table, 1)?,
            sorting_key: text(&table, 2)?,
            primary_key: text(&table, 3)?,
            partition_key: text(&table, 4)?,
            sampling_key: text(&table, 5)?,
        }),
    })
}

pub async fn column_types(catalog: &ClickHouseCatalog) -> Result<Vec<String>, String> {
    catalog
        .rows(TYPES_SQL, &[], LIMIT)
        .await?
        .iter()
        .map(|row| text(row, 0))
        .collect()
}
```

Make `rows` and `text` visible to the module: change `pub(super) async fn rows(` and `pub(super) fn text(` in `metadata/clickhouse.rs` to `pub(in crate::metadata)`. Add to `impl ClickHouseCatalog`:

```rust
    pub async fn table_structure(&self, id: &NodeId) -> Result<super::structure::TableStructure, String> {
        let NodeId::Relation { namespace, relation, .. } = id else {
            return Err("Only a table can be opened in the table designer.".into());
        };
        super::structure::clickhouse::read(self, namespace, relation).await
    }

    pub async fn column_types(&self) -> Result<Vec<String>, String> {
        super::structure::clickhouse::column_types(self).await
    }
```

In `MetadataManager::table_structure` replace the ClickHouse error arm with `Some(Catalog::ClickHouse(catalog)) => catalog.table_structure(&id).await,` and in `column_types` use `Some(Catalog::ClickHouse(catalog)) => catalog.column_types().await,`. ClickHouse relations still report `designTable: false`; Task 11 turns it on once the dialog can handle them.

- [x] **Step 4: Write the fixture and the live test**

Create `tests/fixtures/designer/clickhouse.sql` (statements end in `;\n`, as the object fixture's loader splits them):

```sql
DROP DATABASE IF EXISTS designer_fixture;
CREATE DATABASE designer_fixture;
CREATE TABLE designer_fixture.events
(
    `id` UInt64,
    `at` DateTime,
    `kind` LowCardinality(String) DEFAULT 'click' COMMENT 'Event kind',
    `payload` String CODEC(ZSTD(3)),
    `day` Date MATERIALIZED toDate(at),
    INDEX payload_tokens payload TYPE tokenbf_v1(512, 3, 0) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(at)
ORDER BY (id, at)
COMMENT 'Click stream';
CREATE TABLE designer_fixture.log_only (x UInt8) ENGINE = Log;
```

Append to `structure/live_tests.rs`:

```rust
mod clickhouse_live {
    use super::golden;
    use crate::connections::model::{ConnectionDraft, Engine, TlsMode};
    use crate::metadata::clickhouse::ClickHouseCatalog;
    use crate::metadata::model::NodeId;

    const FIXTURE: &str = include_str!("../../../../tests/fixtures/designer/clickhouse.sql");
    const PASSWORD: &str = "sonicdb-test-only";

    pub(crate) fn draft() -> ConnectionDraft {
        let mut draft = crate::connections::model::example();
        draft.engine = Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("SONICDB_TEST_CH_PORT").unwrap().parse().unwrap();
        draft.username = "sonicdb".into();
        draft.database = "default".into();
        draft.tls_mode = TlsMode::Disable;
        draft
    }

    async fn execute(sql: &str) {
        let response = reqwest::Client::builder().no_proxy().build().unwrap()
            .post(format!("http://127.0.0.1:{}/", draft().port))
            .header("X-ClickHouse-User", "sonicdb")
            .header("X-ClickHouse-Key", PASSWORD)
            .body(sql.to_string())
            .send().await.unwrap();
        let status = response.status();
        assert!(status.is_success(), "{sql}: {}", response.text().await.unwrap());
    }

    pub(crate) async fn fixture() -> ClickHouseCatalog {
        for statement in FIXTURE.split(";\n").filter(|s| !s.trim().is_empty()) {
            execute(statement).await;
        }
        ClickHouseCatalog::connect(&draft(), PASSWORD).await.unwrap()
    }

    fn table(name: &str) -> NodeId {
        NodeId::Relation { database: None, namespace: "designer_fixture".into(), relation: name.into() }
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_designer_clickhouse_reads_columns_keys_and_skipping_indexes() {
        let catalog = fixture().await;
        let events = catalog.table_structure(&table("events")).await.unwrap();
        let column = |name: &str| events.columns.iter().find(|c| c.name == name).unwrap();
        assert!(column("id").locked.is_some() && column("at").locked.is_some());
        assert!(column("kind").locked.is_none());
        assert_eq!(column("kind").default_kind.as_deref(), Some("DEFAULT"));
        assert_eq!(column("kind").default_expression.as_deref(), Some("'click'"));
        assert_eq!(column("kind").comment.as_deref(), Some("Event kind"));
        assert_eq!(column("payload").codec.as_deref(), Some("ZSTD(3)"));
        assert_eq!(column("day").default_kind.as_deref(), Some("MATERIALIZED"));
        assert_eq!(events.indexes[0].granularity, Some(4));
        assert_eq!(events.comment.as_deref(), Some("Click stream"));
        assert_eq!(events.clickhouse.as_ref().unwrap().sorting_key, "id, at");
        golden("clickhouse-events.json", &events);

        let error = catalog.table_structure(&table("log_only")).await.unwrap_err();
        assert!(error.contains("MergeTree"), "{error}");
        assert!(catalog.column_types().await.unwrap().iter().any(|name| name == "LowCardinality"));
    }
}
```

- [x] **Step 5: Run the live test, write and review the golden JSON**

Run: `bash scripts/test-connections-live.sh --server live_designer_clickhouse`, expect the golden failure, rerun with `SONICDB_UPDATE_DESIGNER_FIXTURES=1`, review `clickhouse-events.json`, then rerun without it: PASS. Run the deterministic filter: PASS.

- [x] **Step 6: Commit**

```bash
git add src-tauri/src/metadata tests/fixtures/designer
git commit -m "feat: read ClickHouse table structure for the table designer"
```

## Task 10: ClickHouse CREATE and ALTER scripts

**Files:**
- Create: `src/designer/clickhouseSql.ts`; modify `src/designer/generate.ts`
- Create: `tests/designer-clickhouse-sql.test.ts`
- Create: `tests/fixtures/designer/clickhouse-create.sql`, `clickhouse-sessions.json`, `clickhouse-events-alter.sql`, `clickhouse-events-altered.json`
- Modify: `src-tauri/src/metadata/wiring_tests.rs`

**Interfaces:**
- Consumes: Tasks 3–4 (`script`, model); Task 9's structure.
- Produces: `clickhouseString(value: string): string`; `createClickHouseTable(draft: TableDraft): DesignScript`; `alterClickHouseTable(original: TableStructure, draft: TableDraft): DesignScript`.

- [x] **Step 1: Write the failing tests**

Create `tests/designer-clickhouse-sql.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { addColumn, addIndex, blankDraft, draftFromStructure, moveColumn, removeItem, type TableDraft } from "../src/designer/model";
import { designScript } from "../src/designer/generate";
import { clickhouseString } from "../src/designer/clickhouseSql";
import { designerStructure, expectGolden } from "./designerFixtures";

const events = () => designerStructure("clickhouse-events.json");
const named = (draft: TableDraft, name: string) => draft.columns.find((item) => item.original === name)!;

export function sessionsDraft() {
  const draft = blankDraft("clickhouse", "designer_fixture", "designer_fixture");
  draft.name = "sessions";
  draft.comment = "Sessions";
  Object.assign(addColumn(draft), { name: "started", dataType: "DateTime" });
  Object.assign(addColumn(draft), { name: "login", dataType: "String", defaultExpression: "''", comment: "Login name" });
  Object.assign(addIndex(draft), { name: "login_bloom", parts: [{ expression: "login" }], method: "bloom_filter", granularity: 1 });
  Object.assign(draft.clickhouse, {
    engine: "ReplacingMergeTree", orderBy: "(id, started)",
    partitionBy: "toYYYYMM(started)", settings: "index_granularity = 8192",
  });
  return draft;
}

export function eventsAlterDraft() {
  const draft = draftFromStructure(events());
  removeItem(draft, "indexes", draft.indexes[0]!.uid);
  const kind = named(draft, "kind");
  kind.name = "event_kind";
  kind.defaultExpression = "'view'";
  const agent = addColumn(draft);
  Object.assign(agent, { name: "user_agent", dataType: "String" });
  while (draft.columns.indexOf(agent) > draft.columns.indexOf(named(draft, "payload")) + 1) moveColumn(draft, agent.uid, -1);
  Object.assign(addIndex(draft), { name: "kind_set", parts: [{ expression: "event_kind" }], method: "set(100)", granularity: 2 });
  draft.comment = "Click stream v2";
  return draft;
}

describe("ClickHouse scripts", () => {
  it("escapes string literals with backslashes", () => {
    expect(clickhouseString("it's a \\ path")).toBe("'it\\'s a \\\\ path'");
  });

  it("writes the golden CREATE script", () => {
    expectGolden("clickhouse-create.sql", designScript(null, sessionsDraft()).sql);
  });

  it("is empty when nothing changed", () => {
    for (const name of ["clickhouse-events.json", "clickhouse-sessions.json", "clickhouse-events-altered.json"]) {
      const structure = designerStructure(name);
      expect(designScript(structure, draftFromStructure(structure)).statements).toEqual([]);
    }
  });

  it("keeps a renamed column's fill, codec and comment, and changes only what changed", () => {
    const draft = draftFromStructure(events());
    named(draft, "payload").name = "body";
    expect(designScript(events(), draft).statements).toEqual([
      "ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `payload` TO `body`;",
    ]);
  });

  it("writes the golden ALTER script and says it is not atomic", () => {
    const script = designScript(events(), eventsAlterDraft());
    expect(script.warnings.map((warning) => warning.kind)).toContain("nonAtomic");
    expectGolden("clickhouse-events-alter.sql", script.sql);
  });
});
```

Add to `tests/designer-validate.test.ts`:

```ts
it("refuses changes to ClickHouse key columns and a MergeTree without ORDER BY", () => {
  const original = designerStructure("clickhouse-events.json");
  const draft = draftFromStructure(original);
  draft.columns.find((item) => item.original === "at")!.dataType = "DateTime64(3)";
  expect(validateDraft(draft, original).map((problem) => problem.message)).toContain(
    "This column is part of the table's sorting or primary key.",
  );
  const created = blankDraft("clickhouse", "analytics", "analytics");
  created.name = "t";
  created.clickhouse.orderBy = "";
  expect(validateDraft(created, null).map((problem) => problem.message)).toContain(
    "A MergeTree table needs ORDER BY; use tuple() for no order.",
  );
});
```

Write the goldens by hand. `tests/fixtures/designer/clickhouse-create.sql`:

```sql
CREATE TABLE `designer_fixture`.`sessions`
(
    `id` UInt64,
    `started` DateTime,
    `login` String DEFAULT '' COMMENT 'Login name',
    INDEX `login_bloom` login TYPE bloom_filter GRANULARITY 1
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(started)
ORDER BY (id, started)
SETTINGS index_granularity = 8192
COMMENT 'Sessions';
```

`tests/fixtures/designer/clickhouse-events-alter.sql`:

```sql
ALTER TABLE `designer_fixture`.`events` DROP INDEX `payload_tokens`;
ALTER TABLE `designer_fixture`.`events` RENAME COLUMN `kind` TO `event_kind`;
ALTER TABLE `designer_fixture`.`events` ADD COLUMN `user_agent` String AFTER `payload`;
ALTER TABLE `designer_fixture`.`events` MODIFY COLUMN `event_kind` LowCardinality(String) DEFAULT 'view';
ALTER TABLE `designer_fixture`.`events` COMMENT COLUMN `event_kind` 'Event kind';
ALTER TABLE `designer_fixture`.`events` ADD INDEX `kind_set` event_kind TYPE set(100) GRANULARITY 2;
ALTER TABLE `designer_fixture`.`events` MODIFY COMMENT 'Click stream v2';
```

- [x] **Step 2: Run them to see them fail**

Run: `npm run test -- tests/designer-clickhouse-sql.test.ts tests/designer-validate.test.ts`
Expected: FAIL, `clickhouseSql` missing and `designScript` throws for ClickHouse.

- [x] **Step 3: Implement the generator**

Create `src/designer/clickhouseSql.ts`:

```ts
import { quoteIdentifier } from "../metadata/tableData";
import type { ColumnDraft, IndexDraft, TableDraft, TableStructure } from "./model";
import { script, type DesignScript, type DesignWarning } from "./script";

const q = (name: string) => quoteIdentifier("clickhouse", name);

/** A ClickHouse string literal: backslash and quote are escaped. */
export const clickhouseString = (value: string) =>
  `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

function fill(column: ColumnDraft): string {
  const expression = column.defaultExpression.trim();
  if (column.defaultKind === "EPHEMERAL") return expression ? ` EPHEMERAL ${expression}` : " EPHEMERAL";
  return expression ? ` ${column.defaultKind} ${expression}` : "";
}

function columnDefinition(column: ColumnDraft): string {
  let text = `${q(column.name)} ${column.dataType.trim()}${fill(column)}`;
  if (column.comment) text += ` COMMENT ${clickhouseString(column.comment)}`;
  if (column.codec.trim()) text += ` CODEC(${column.codec.trim()})`;
  return text;
}

const indexExpression = (index: IndexDraft) =>
  index.parts.map((part) => ("expression" in part ? part.expression.trim() : "")).join(", ");
const indexDefinition = (index: IndexDraft) =>
  `INDEX ${q(index.name)} ${indexExpression(index)} TYPE ${index.method.trim()} GRANULARITY ${index.granularity}`;

export function createClickHouseTable(draft: TableDraft): DesignScript {
  const table = `${q(draft.namespace)}.${q(draft.name)}`;
  const options = draft.clickhouse;
  const lines = [...draft.columns.map(columnDefinition), ...draft.indexes.map(indexDefinition)];
  const clauses = [
    `ENGINE = ${options.engine.trim()}`,
    options.partitionBy.trim() && `PARTITION BY ${options.partitionBy.trim()}`,
    options.primaryKey.trim() && `PRIMARY KEY ${options.primaryKey.trim()}`,
    options.orderBy.trim() && `ORDER BY ${options.orderBy.trim()}`,
    options.sampleBy.trim() && `SAMPLE BY ${options.sampleBy.trim()}`,
    options.ttl.trim() && `TTL ${options.ttl.trim()}`,
    options.settings.trim() && `SETTINGS ${options.settings.trim()}`,
    draft.comment && `COMMENT ${clickhouseString(draft.comment)}`,
  ].filter(Boolean);
  return script([`CREATE TABLE ${table}\n(\n${lines.map((line) => `    ${line}`).join(",\n")}\n)\n${clauses.join("\n")};`], []);
}

/**
 * ClickHouse runs these one at a time and keeps what succeeded, so the
 * statements most likely to be refused — index and column removals — come
 * first. A MODIFY COLUMN restates type, fill and codec, and the comment
 * follows it, so nothing the user did not touch is lost.
 */
export function alterClickHouseTable(original: TableStructure, draft: TableDraft): DesignScript {
  const table = `${q(original.namespace)}.${q(original.name)}`;
  const alter = (action: string) => `ALTER TABLE ${table} ${action};`;
  const statements: string[] = [];
  const warnings: DesignWarning[] = [];
  const indexBefore = (index: IndexDraft) => original.indexes.find((item) => item.name === index.original)!;
  const indexChanged = (index: IndexDraft) => {
    const before = indexBefore(index);
    const expression = "expression" in before.parts[0]! ? before.parts[0].expression : "";
    return index.name !== index.original || indexExpression(index) !== expression || index.method.trim() !== before.method || index.granularity !== (before.granularity ?? 1);
  };

  for (const index of draft.indexes)
    if (index.original !== null && (index.dropped || indexChanged(index)))
      statements.push(alter(`DROP INDEX ${q(index.original)}`));
  for (const column of draft.columns)
    if (column.original !== null && !column.dropped && column.name !== column.original)
      statements.push(alter(`RENAME COLUMN ${q(column.original)} TO ${q(column.name)}`));
  for (const column of draft.columns)
    if (column.original !== null && column.dropped) {
      statements.push(alter(`DROP COLUMN ${q(column.original)}`));
      warnings.push({ kind: "dropColumn", message: `Dropping column "${column.original}" deletes its data.` });
    }
  const live = draft.columns.filter((column) => !column.dropped);
  live.forEach((column, at) => {
    if (column.original !== null) return;
    const after = at === 0 ? "FIRST" : `AFTER ${q(live[at - 1]!.name)}`;
    statements.push(alter(`ADD COLUMN ${columnDefinition(column)} ${after}`));
  });
  for (const column of live) {
    if (column.original === null) continue;
    const before = original.columns.find((item) => item.name === column.original)!;
    const typeChanged = column.dataType.trim() !== before.dataType;
    const fillChanged =
      column.defaultExpression.trim() !== (before.defaultExpression ?? "") ||
      (!!column.defaultExpression.trim() && column.defaultKind !== (before.defaultKind ?? "DEFAULT"));
    const codecChanged = column.codec.trim() !== (before.codec ?? "");
    const name = q(column.name);
    if (typeChanged || codecChanged || (fillChanged && column.defaultExpression.trim())) {
      const codec = column.codec.trim() ? ` CODEC(${column.codec.trim()})` : "";
      statements.push(alter(`MODIFY COLUMN ${name} ${column.dataType.trim()}${fill(column)}${codec}`));
      if (column.comment && column.comment === (before.comment ?? ""))
        statements.push(alter(`COMMENT COLUMN ${name} ${clickhouseString(column.comment)}`));
      if (typeChanged || codecChanged)
        warnings.push({ kind: "mutation", message: `ClickHouse rewrites data parts in the background to change "${column.name}".` });
    }
    if (fillChanged && !column.defaultExpression.trim())
      statements.push(alter(`MODIFY COLUMN ${name} REMOVE ${before.defaultKind ?? "DEFAULT"}`));
    if (codecChanged && !column.codec.trim()) statements.push(alter(`MODIFY COLUMN ${name} REMOVE CODEC`));
    if (column.comment !== (before.comment ?? ""))
      statements.push(alter(`COMMENT COLUMN ${name} ${clickhouseString(column.comment)}`));
  }
  for (const index of draft.indexes) {
    if (index.dropped || (index.original !== null && !indexChanged(index))) continue;
    statements.push(alter(`ADD ${indexDefinition(index)}`));
    if (index.materialize) {
      statements.push(alter(`MATERIALIZE INDEX ${q(index.name)}`));
      warnings.push({ kind: "mutation", message: `ClickHouse builds index "${index.name}" for stored rows in the background.` });
    }
  }
  if (draft.comment !== (original.comment ?? "")) statements.push(alter(`MODIFY COMMENT ${clickhouseString(draft.comment)}`));
  if (draft.name !== original.name)
    statements.push(`RENAME TABLE ${table} TO ${q(original.namespace)}.${q(draft.name)};`);
  if (statements.length > 1)
    warnings.push({ kind: "nonAtomic", message: "ClickHouse applies each statement on its own. If one fails, the statements before it stay applied." });
  return script(statements, warnings);
}
```

In `generate.ts` replace the ClickHouse throw with `if (draft.engine === "clickhouse") return original ? alterClickHouseTable(original, draft) : createClickHouseTable(draft);`.

- [x] **Step 4: Run the goldens through the console path on ClickHouse**

Append to `wiring_tests.rs`:

```rust
#[tokio::test]
#[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
async fn live_designer_clickhouse_scripts_run_and_read_back() {
    let mock = mock_app();
    let app = mock.handle();
    let mut draft = super::structure::live_tests::clickhouse_draft();
    draft.id = None;
    let profile = crate::connections::save_connection(
        app.clone(), app.state(), draft,
        PasswordChange::Replace { value: "sonicdb-test-only".into() }, None,
    )
    .await.unwrap().profile.draft.id.clone().unwrap();
    for statement in include_str!("../../../tests/fixtures/designer/clickhouse.sql")
        .split(";\n")
        .filter(|s| !s.trim().is_empty())
    {
        run_designer_script(&app, &profile, statement).await;
    }
    let node = |name: &str| NodeId::Relation { database: None, namespace: "designer_fixture".into(), relation: name.into() }.encode();
    for (script, table, golden) in [
        (include_str!("../../../tests/fixtures/designer/clickhouse-create.sql"), "sessions", "clickhouse-sessions.json"),
        (include_str!("../../../tests/fixtures/designer/clickhouse-events-alter.sql"), "events", "clickhouse-events-altered.json"),
    ] {
        assert_eq!(run_designer_script(&app, &profile, script).await, crate::queries::model::QueryStatus::Completed);
        let read = super::metadata_table_structure(app.clone(), app.state(), profile.clone(), node(table)).await.unwrap();
        super::structure::live_tests::golden(golden, &read);
    }
    let events = super::metadata_table_structure(app.clone(), app.state(), profile, node("events")).await.unwrap();
    let kind = events.columns.iter().find(|c| c.name == "event_kind").unwrap();
    assert_eq!(kind.comment.as_deref(), Some("Event kind"), "MODIFY COLUMN must keep the comment");
    assert_eq!(kind.default_expression.as_deref(), Some("'view'"));
    let names: Vec<_> = events.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["id", "at", "event_kind", "payload", "user_agent", "day"]);
}
```

Expose the ClickHouse draft from `structure/live_tests.rs` as `pub(crate) use clickhouse_live::draft as clickhouse_draft;` and make `mod clickhouse_live` `pub(crate)`.

Run: `bash scripts/test-connections-live.sh --server live_designer_clickhouse`; write the two goldens with `SONICDB_UPDATE_DESIGNER_FIXTURES=1`, review them, rerun: PASS. Then `npm run test -- tests/designer-clickhouse-sql.test.ts tests/designer-validate.test.ts`: PASS, including the no-op round trips.

- [x] **Step 5: Commit**

```bash
git add src/designer tests src-tauri/src/metadata
git commit -m "feat: generate ClickHouse CREATE and ALTER scripts from the designer draft"
```

## Task 11: ClickHouse sections of the dialog and its entry points

**Files:**
- Create: `src/components/DesignerClickHouse.vue`
- Modify: `src/components/TableDesigner.vue`, `src/components/DesignerIndexes.vue`
- Modify: `src/metadata/objectActions.ts` (`containerMenu` for ClickHouse databases)
- Modify: `src-tauri/src/metadata/objects/clickhouse.rs` (`relation_capabilities(engine)`), `src-tauri/src/metadata/clickhouse.rs` (its call), `src-tauri/src/metadata/objects/clickhouse_regression_tests.rs`
- Modify: `tests/ui/table-designer.spec.ts`, `tests/database-objects.test.ts`

**Interfaces:**
- Consumes: the ClickHouse draft fields (`defaultKind`, `codec`, `clickhouse`, `fixed`, `materialize`); Tasks 9–10.
- Produces: `objects::clickhouse::relation_capabilities(engine: &str) -> ObjectCapabilities`; `New Table…` on ClickHouse databases.

- [x] **Step 1: Write the failing tests**

Add to `src-tauri/src/metadata/objects/clickhouse_regression_tests.rs` (a child of `objects::clickhouse`, so `relation_capabilities` is in scope through `use super::*`):

```rust
#[test]
fn only_merge_tree_engines_open_in_the_designer() {
    for (engine, designable) in [
        ("MergeTree", true),
        ("ReplacingMergeTree", true),
        ("ReplicatedAggregatingMergeTree", true),
        ("Log", false),
        ("Memory", false),
        ("MaterializedView", false),
        ("View", false),
        ("Distributed", false),
    ] {
        assert_eq!(relation_capabilities(engine).design_table, designable, "{engine}");
    }
}
```

Add to `tests/database-objects.test.ts`:

```ts
it("offers New Table on a writable ClickHouse database", () => {
  const database = { id: "d", kind: "database" as const, name: "analytics", detail: "", expandable: true };
  expect(containerMenu(database, "clickhouse", false)[0]).toMatchObject({ id: "design:new", label: "New Table…" });
  expect(containerMenu(database, "clickhouse", true)).toEqual([]);
});
```

Append to `tests/ui/table-designer.spec.ts`:

```ts
const clickhouseEvents = JSON.parse(
  readFileSync(new URL("../fixtures/designer/clickhouse-events.json", import.meta.url), "utf8"),
);
const clicks = {
  ...base, engine: "clickhouse", port: 8123, id: "profile-3", name: "Clicks",
  host: "ch.example.test", database: "default", targetKey: "route-3", readOnly: false,
};

/** A ClickHouse server: databases hold tables directly, and one table is designable. */
async function nativeClickHouse(page: Page) {
  await page.addInitScript(
    ({ profile, events }) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const state = { calls: [] as { command: string; [key: string]: unknown }[] };
      const caps = { createKinds: [], showDdl: true, editSql: true, dropSql: true, designTable: true };
      const listing = (parent: string | null) => {
        if (parent === null)
          return [{ id: id("d", "designer_fixture"), kind: "database", name: "designer_fixture", detail: "", expandable: true }];
        if (parent === id("d", "designer_fixture"))
          return [{ id: id("t", "designer_fixture", "events"), kind: "table", name: "events", detail: "MergeTree", expandable: true, capabilities: caps }];
        return [];
      };
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            state.calls.push({ command, ...args });
            if (command === "plugin:event|listen") return args.handler;
            if (command === "list_connections") return [profile];
            if (command === "metadata_children")
              return { nodes: listing(args.parentId ?? null), truncated: false, source: "server", loadedAtMs: Date.now(), warning: null };
            if (command === "metadata_column_types") return ["DateTime", "String", "UInt64"];
            if (command === "metadata_table_structure") return events;
            return null;
          },
        },
      });
    },
    { profile: clicks, events: clickhouseEvents },
  );
  await page.goto("/");
}

test("ClickHouse locks key columns, places a new column and warns it is not atomic", async ({ page }) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click();
  await row(page, "events").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table events" });
  await expect(dialog.getByLabel("Column 2 name")).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 not null")).toHaveCount(0);
  await expect(dialog.getByLabel("Fixed clause")).toContainText("ORDER BY (id, at)");
  await dialog.getByLabel("Column 4 name").click();
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 5 name").fill("user_agent");
  await dialog.getByLabel("Column 5 type").fill("String");
  await dialog.getByLabel("Table comment").fill("Click stream v2");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    "ALTER TABLE `designer_fixture`.`events` ADD COLUMN `user_agent` String AFTER `payload`;\n" +
      "ALTER TABLE `designer_fixture`.`events` MODIFY COMMENT 'Click stream v2';\n",
  );
  await expect(dialog.getByLabel("Warnings")).toContainText("ClickHouse applies each statement on its own.");
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await expect(dialog.getByLabel("Engine clause")).toContainText("MergeTree");
  await dialog.getByRole("tab", { name: "Indexes" }).click();
  await expect(dialog.getByLabel("Index type").first()).toHaveValue("tokenbf_v1(512, 3, 0)");
});

test("New Table on a ClickHouse database previews CREATE TABLE with its engine", async ({ page }) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "New table in designer_fixture" });
  await dialog.getByLabel("Table name").fill("sessions");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    "CREATE TABLE `designer_fixture`.`sessions`\n(\n    `id` UInt64\n)\nENGINE = MergeTree\nORDER BY id;\n",
  );
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await dialog.getByLabel("ORDER BY").fill("");
  await expect(dialog.getByLabel("Problems")).toContainText("A MergeTree table needs ORDER BY");
});
```

- [x] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::objects && npm run test -- tests/database-objects.test.ts && npm run test:ui -- tests/ui/table-designer.spec.ts -g ClickHouse`
Expected: FAIL; `relation_capabilities` takes no engine, ClickHouse databases offer no New Table, and the dialog has no Engine section or ClickHouse index fields.

- [x] **Step 3: Turn the ClickHouse designer on**

Change `objects::clickhouse::relation_capabilities()` to take the engine, and pass `&engine` at its call in `metadata/clickhouse.rs` (the `Expansion::Relations` arm, where `engine` is already read):

```rust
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
```

In `containerMenu`'s ClickHouse database case return `[{ id: "design:new", label: "New Table…", glyph: "+" }, ...createItems(…)]`, as Task 7 did for PostgreSQL schemas.

- [x] **Step 4: Build the ClickHouse sections**

`DesignerColumns.vue` already shows `Default kind` and `Codec` for ClickHouse and places a new column below the selected one (Task 7). Add:

- `DesignerIndexes.vue`, ClickHouse branch: each index shows inputs `Index name`, `Index expression` (bound to `index.parts[0].expression`), `Index type` (bound to `method`, with a `<datalist>` of `minmax`, `set(100)`, `bloom_filter`, `ngrambf_v1(3, 256, 2, 0)`, `tokenbf_v1(512, 3, 0)`), `Granularity` (`type="number"`, `min="1"`, bound with `v-model.number`), and, only for an index the draft adds while modifying, checkbox `Build for existing data` bound to `materialize`. Buttons `Add index`, `Drop`, `Restore` as on PostgreSQL.
- `DesignerClickHouse.vue`:

```vue
<script setup lang="ts">
import { computed } from "vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const creating = computed(() => props.designer.original.value === null);
const options = computed(() => props.designer.draft.value.clickhouse);
const fields = [
  ["orderBy", "ORDER BY"],
  ["partitionBy", "PARTITION BY"],
  ["primaryKey", "PRIMARY KEY"],
  ["sampleBy", "SAMPLE BY"],
  ["ttl", "TTL"],
  ["settings", "SETTINGS"],
] as const;
</script>

<template>
  <div v-if="creating" class="designer-engine">
    <label>Engine <input v-model="options.engine" list="designer-engines" spellcheck="false" autocapitalize="off" autocorrect="off" /></label>
    <datalist id="designer-engines">
      <option value="MergeTree" /><option value="ReplacingMergeTree" /><option value="SummingMergeTree" />
      <option value="AggregatingMergeTree" /><option value="CollapsingMergeTree(sign)" />
      <option value="VersionedCollapsingMergeTree(sign, version)" />
    </datalist>
    <label v-for="[key, label] in fields" :key="key">
      {{ label }} <input v-model="options[key]" :aria-label="label" spellcheck="false" autocapitalize="off" autocorrect="off" />
    </label>
  </div>
  <div v-else class="designer-engine">
    <pre aria-label="Engine clause">{{ designer.original.value?.clickhouse?.engineClause }}</pre>
    <p>The engine, keys and settings are shown, not changed. Use Open in Console for ALTER TABLE … MODIFY.</p>
  </div>
</template>
```

- `TableDesigner.vue`: import `DesignerClickHouse` and render `<DesignerClickHouse v-else-if="section === 'engine'" :designer="designer" />`.

- [x] **Step 5: Run the suites**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata:: && npm run test:ui -- tests/ui/table-designer.spec.ts && npm run test && npm run typecheck:tests && npm run build`
Expected: PASS.

- [x] **Step 6: Commit**

```bash
git add src src-tauri/src tests
git commit -m "feat: design ClickHouse MergeTree tables"
```

---

# Phase C — Delivery

## Task 12: Documentation and complete verification

**Files:**
- Modify: `README.md`, this plan's checkboxes and execution record
- Fix only failures this feature caused, in the files that own them.

**Interfaces:**
- Consumes: everything above.

- [x] **Step 1: Document the delivered behaviour**

In `README.md` add a **Table designer** bullet to *Features*: New Table on a PostgreSQL schema or ClickHouse database, Modify Table on PostgreSQL ordinary and partitioned tables and ClickHouse MergeTree tables; columns, types, defaults, identity, keys, foreign keys, checks, indexes and ClickHouse skipping indexes; SQL preview, Open in Console and Execute through the ordinary Run path; items it cannot express shown by definition with rename and drop only; PostgreSQL scripts atomic, ClickHouse scripts not; never `DROP … CASCADE`. Add `ALTER TABLE … DROP` to the confirmation described under *Sessions*. Link ADR-009 from the *Documentation* list and this plan from *Feature plans since M2*. State the limits named in the spec's *Not in this change*.

- [x] **Step 2: Regenerate and run every check**

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings
node scripts/generate-ipc.mjs
npm run check:all
bash scripts/test-connections-live.sh --server
bash scripts/test-results-live.sh
bash scripts/test-completion-live.sh
git diff --check
```

Review any regeneration diff before the freshness gate. After a correction, rerun only the affected checks, then the complete set once on the final tree. If Docker storage runs out, report it; do not prune the user's containers, volumes or images.

- [x] **Step 3: Drive the built application**

Run `npm run build:desktop`. Against the disposable PostgreSQL and ClickHouse fixtures only, in the built app: create a table with a foreign key and an index, modify `orders` (rename, drop with confirmation, add, retype), confirm the console's Messages and the refreshed tree, and modify the ClickHouse `events` table. Report the native result separately from WebKit's mocked IPC; if native interaction is unavailable, say which flows are unverified.

- [x] **Step 4: Review the whole branch**

Inspect the complete diff from the starting commit against each spec acceptance point, especially stale-route handling, the no-op round trip, `CASCADE`, expression validation and read-only menus. Use the review method chosen at execution handoff, fix supported findings, rerun affected checks.

- [x] **Step 5: Commit**

```bash
git add README.md docs
git commit -m "docs: describe the table designer and its validation"
```

Record commands, outcomes and limitations in this plan's execution record. No push or deployment.

## Coverage map

| Spec requirement | Tasks |
| --- | --- |
| ADR-001 boundary reversed by ADR-009 | 1 |
| Designable kinds, read-only menus, keyboard and pointer | 2, 7, 8, 11 |
| Fresh structure reads, editability flags, version-gated catalog columns | 1, 2, 9 |
| Draft identities, rename stays rename, validation | 3, 5, 10 |
| PostgreSQL CREATE and ordered, atomic ALTER | 4, 5 |
| ClickHouse CREATE and sequential ALTER with warnings | 10 |
| Warnings for data loss and failure | 5, 10 |
| Open in Console, Execute through Run, stale table and route | 7, 8 |
| `alterDrop` confirmation | 6 |
| Golden round trips on PostgreSQL 16 and ClickHouse 26.3 | 4, 5, 9, 10 |
| Dialog for both engines | 7, 11 |
| Documentation and separate reporting of checks | 12 |

## Execution handoff

Phase A (Tasks 1–8) delivers a working PostgreSQL designer on its own; Phase B (Tasks 9–11) adds ClickHouse and can be scheduled separately. The tasks share the structure contract, the draft model and the golden fixtures, and each later task's tests read files an earlier one wrote, so they must run in order.

## Execution record — 2026-10-05

Implementation runs on `codex/table-designer`, starting from `b9a680f`. Tasks 1–11 are implemented locally. Final deterministic checks and macOS packaging passed. The implementation and documentation are committed together on this branch. Designer live acceptance and native database interaction now pass. The complete connection suite passed 136/136 after supported regression and runner fixes.

### Decisions made during execution

1. Reused the current checkout on a feature branch to preserve staged input documents and installed dependencies. Cost: later integration must account for the branch change.
2. Initially hand-authored expected catalog JSON while Docker storage was unavailable. On continuation, all six JSON snapshots were captured on disposable servers and verified with updates disabled. Cost encountered: two PostgreSQL generated-expression strings needed deparser-formatting corrections.
3. Corrected plan test defects: an explicit deleted-profile value was replaced by a default parameter, the query-safety test omitted its import, and menu/ClickHouse tree locators assumed obsolete positions or incomplete accessible names. Cost: test-only revisions to the proposed examples.
4. Consolidated the proposed task commits after whole-feature verification. Cost: less granular commit history.
5. Locked existing ClickHouse skipping-index names and refused such renames in validation and generation. ClickHouse has no rename-index operation; silently dropping and adding an index removes stored index files. Cost: changing its name requires explicit recreation, with materialization when needed, through a console. The specification and README record this server limitation.

### Review

A fresh read-only review found six supported defects: qualified multi-array PostgreSQL UNNEST, partition capabilities, empty existing names, missing foreign-key identifier limits, silent expressionless EPHEMERAL changes, and destructive ClickHouse index renames. Each was reproduced by a failing regression before its fix. No review findings were declined or deferred.

Visual inspection also corrected missing dialog theme tokens. The form, controls, buttons, and focus rings now use existing app tokens.

### Checks

- Draft/model, validation, PostgreSQL and ClickHouse script tests passed after RED→GREEN implementation.
- Review regression checks: 32 frontend tests and 173 metadata tests passed; live cases were ignored.
- Full `npm run check:all`: passed (877 frontend tests, 503 Rust tests with 149 live/platform tests ignored, 304 WebKit tests, and 1 production CSP test); type checks, formatting, Clippy, and frontend build passed.
- Final `npm run build:desktop`: passed, producing `src-tauri/target/release/bundle/macos/SonicDB.app` and the release launcher. Packaging was verified separately from native database interaction.
- Final IPC freshness (`node scripts/check.mjs --ipc`) and `git diff --check`: passed.
- Initial attempts at `bash scripts/test-connections-live.sh --server`, `bash scripts/test-results-live.sh`, and `bash scripts/test-completion-live.sh` failed before starting a database. Docker reported a read-only `/var/lib/docker/overlay2` filesystem. No existing databases or Docker resources were modified. Result reports were directed to a new temporary directory.
- Native CREATE/ALTER, Messages, tree refresh, and ClickHouse mutation flows were initially blocked; they passed during the acceptance continuation below.
- No push, merge, or deployment is part of this execution.

### Acceptance continuation

Docker Desktop was restarted from its stopped state. Disposable PostgreSQL 16.15 and ClickHouse 26.3.33.24 then started successfully. All six catalog snapshots were captured; only two generated-expression strings differed from the initial expectations. The complete designer live selection passed 7/7 with fixture updates disabled, including PostgreSQL rollback and drop confirmation and ClickHouse CREATE/ALTER read-back.

Result acceptance passed 6/6; SQL completion live tests passed 16/16. Native interaction used an independently identified release app (`dev.sonicdb.designer.acceptance.run20261005`) with a separate empty profile/history directory. Passwordless access was configured only inside the dedicated disposable fixture servers; no user Keychain entries or installed SonicDB profiles were used.

Native PostgreSQL CREATE produced `native_invoices` with an identity primary key, foreign key, and index. Native ALTER renamed `Status` to `state`, dropped `note` and its dependent constraint/index after confirmation, added `shipped_at`, and widened the intentional Unicode column to varchar(80). Command Messages and the refreshed column tree matched the server.

Native ClickHouse ALTER renamed `kind`, added `user_agent`, changed the payload type, added a skipping index, and materialized it for a stored fixture row. Messages reported all seven completed statements and sequential execution. The refreshed tree matched the catalog; `system.mutations` showed all mutations done with empty failure reasons, and the row contents were retained.

The first complete connection run passed 132/136. It exposed a pre-existing disabled-trigger replacement bug, a dictionary-drop fixture dependency, and missing PostgreSQL 15 provisioning. These were corrected, with the disabled-trigger unit regression observed RED→GREEN and live replay passing. A designer CREATE failure received outcome diagnostics and a bootstrap assertion. The complete rerun passed 136/136, including all seven designer cases. No designer production change was needed; the original CREATE failure's exact cause remains unconfirmed, so the diagnostics remain available if it recurs.

A fresh read-only review found no actionable regression in the continuation diff. Existing replica/always trigger serialization remains outside this table-designer change: editing those specialized triggers can still reset their mode. The bastion readiness loop counts attempts, so `ssh-keyscan` time can make the startup wait exceed the displayed 360 seconds; this minor remains deferred.

Continuation decisions and costs: direct designer tests bypassed the unrelated slow bastion while full transport acceptance was rerun separately and passed; fixing supported full-suite failures broadened the change narrowly into existing trigger behavior and test setup; extending bastion readiness to 360 attempts can make failed startup take longer. Overlapping disposable runs briefly exhausted Docker space. Only resources created by these tests were removed; no existing images or volumes were pruned.

Final continuation verification: `npm run check:all` passed (877 frontend, 503 Rust with 149 ignored live/platform cases, 304 WebKit, 1 CSP); `npm run build:desktop` passed for the normal `com.sonicdb.app` bundle and release launcher; IPC freshness and whitespace checks passed. The complete connection suite passed 136/136, results acceptance 6/6, and completion live 16/16. Native designer acceptance passed as detailed above. All plan steps are complete.

All temporary Docker containers/networks were removed by their runner cleanup. The isolated acceptance app was closed and its private profile/history directory removed. Existing Docker images/volumes, installed SonicDB data, and user credentials were not removed or modified. No push, merge, or deployment occurred.

### Bug audit and fixes

A subsequent audit reproduced five defects: stale ClickHouse default expressions after a column rename followed by a type change; PostgreSQL type conversions ordered before removal of defaults or identity; column renames into names still occupied by removed columns; a shared validation namespace for PostgreSQL constraints and indexes; and omission of standalone unique indexes referenced by self-referencing foreign keys.

The fixes preserve unchanged ClickHouse expressions on the server, remove PostgreSQL defaults and deleted identities before conversion, restore the desired default afterwards, and schedule column removals and renames by destination. Rename chains and swaps use the same scheduler, with temporary names reserved against every original and draft column name. Validation now separates constraint and index namespaces while reserving the backing index names of primary, unique and exclusion constraints. Catalog index filtering excludes owning constraints only.

The reproducing frontend regressions failed before their production fixes. The new PostgreSQL live regression first read zero self-FK indexes and then passed with the index visible. All 894 frontend tests passed, all eight designer live tests passed, and 13 SQL scenarios produced by the actual generators passed on disposable PostgreSQL 16 and ClickHouse 26.3, including retained row values, unchanged defaults, DEFAULT/MATERIALIZED/ALIAS references, comments, and codecs. Docker storage was exhausted, so the dedicated verification databases used temporary in-memory storage; these containers were removed after the checks.

A fresh read-only review found no actionable regression in the fixes. General constraint/index rename cycles, rewriting user-edited expression text, dependency management for referenced standalone indexes, and verification on additional database versions remain outside these five fixes. Those areas received no new behavior or acceptance claim.

Final fix verification: `npm run check:all` passed, including 503 Rust tests (150 live/platform cases ignored), 304 WebKit tests and one production CSP test, formatting, type checks, frontend build and Clippy. The latest frontend run passed 894 tests, including an added guard for restoring an unchanged default after conversion; test type checking was repeated after that guard. IPC freshness and `git diff --check` passed. Packaging and native acceptance were not repeated for these fixes; their earlier acceptance remains recorded above. The fixes are retained on the local feature branch.
