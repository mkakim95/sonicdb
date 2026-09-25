# Data Editing, Keys and Foreign-Key Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a PostgreSQL table opened from the tree be edited in the result grid (cells, then rows), show a table's keys, foreign keys and indexes in the schema tree, and jump from a foreign-key value to the row it references.

**Architecture:** One new uncached catalog read, `metadata_relation`, describes a relation (columns, row key, keys, foreign keys, referencing keys, indexes); the tree, the editor and the navigation all consume it. The tree gets `keys` / `foreign keys` / `indexes` group rows before a table's columns. Edits are buffered in the frontend, turned into one PL/pgSQL `DO` block (atomic, exactly-one-row checked) by a pure TypeScript builder, and submitted through the tab's own session with the existing `execute_query` path, then the page is read again.

**Tech Stack:** Rust (Tauri 2, tokio-postgres 0.7, rusqlite), Vue 3 + TypeScript, Vitest, Playwright WebKit, disposable PostgreSQL 16 in Docker for live tests.

**Spec:** `docs/superpowers/specs/2026-09-25-data-editing-and-keys-design.md` — read it before starting; this plan argues from it and lists where it deliberately differs.

## Global Constraints

- PostgreSQL only. On ClickHouse, `metadata_relation` returns the error `Keys, foreign keys and indexes are read from PostgreSQL only.`, the ClickHouse tree does not change, and ClickHouse grids stay read-only.
- Editing only in Open Data tabs — a tab whose statement the pager owns (`activePage` is non-null). A tab the user typed SQL into is never editable.
- A grid is editable only when the relation is not a view and has a row key: the primary key, else the first valid, non-partial, expression-free unique index whose key columns are all `NOT NULL`.
- The read-only reason is said in words above the grid. Exact copy: `No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.` and for a view `Views are read-only here.`
- Generated columns and `GENERATED ALWAYS AS IDENTITY` columns are never editable.
- Nothing is written before Submit. Submit is the button or ⌘Enter while focus is in the grid; ⌘Enter in the editor still runs the statement.
- Key values are read as exact strings with `resultApi.copyRange` and never converted to a JS number.
- String literals are written `E'…'` with `\` → `\\` and `'` → `''`; no casts (an unknown-typed literal is coerced by PostgreSQL's assignment and comparison rules, which also keeps `varchar(n)` overflow an error instead of a silent truncation).
- Every `UPDATE` / `DELETE` must affect exactly one row, else the whole submission is undone and the message names the row. `INSERT` is checked for one row too.
- Session rules: transaction `none` → the `DO` block alone (one statement is atomic); `active` → `SAVEPOINT sonicdb_edit; DO …; RELEASE SAVEPOINT sonicdb_edit;` and on failure `ROLLBACK TO SAVEPOINT sonicdb_edit; RELEASE SAVEPOINT sonicdb_edit;`; `failed` → refuse with `This session's transaction has failed. Roll it back before submitting changes.`
- Tree layout: under a PostgreSQL table, the non-empty groups `keys`, `foreign keys`, `indexes` come first, then the columns directly (no `columns` folder). Search paths (`database/schema/table/column`) are unchanged.
- Identifiers are bound as parameters in every catalog statement; nothing user-controlled is formatted into catalog SQL.
- The repo's commit convention: one commit per phase (= one slice), on `main`, code and its evidence together, message `feat: …` in the house style (see `git log`), never pushed.
- `npm run check:all` passes at the end of every phase. Prettier clean (`npm run format:check`).
- Every phase adds one section to `docs/tasks/M2.md` in the tracker's own style: what was done, `### Evidence` (test counts, mutations observed failing), `### Open`.

## Deviations From the Spec (deliberate)

1. **The SQL is built in TypeScript and run through `execute_query`, not by a Rust `submit_edits` command.** The spec's reason for Rust — keys must not pass through a JS number — is kept: key values come from `result_copy_range` as exact strings. Reusing `execute_query` gives history, Messages, the `Tx` indicator, cancellation and the query timeout for free, where a new command would re-implement all of them.
2. **"All or nothing" is one PL/pgSQL `DO` block** instead of `BEGIN … COMMIT`. A single statement is atomic in autocommit, and its `GET DIAGNOSTICS … ROW_COUNT` check can abort the batch mid-way, which a multi-statement simple query cannot. Needs `plpgsql`, installed in every database by default; if it is missing, the server's error is shown.
3. **`metadata_relation` is five small catalog statements on one connection**, not one query.
4. **Group listings (`keys`, …) bypass the SQLite cache.** The table's own listing — which contains the group rows — is still cached; expanding a group reads the catalog. A group is small and must not be stale after `ALTER`.

## Review Focus

1. **Values and keys that would be mangled:** a new value holding `'`, `\`, a newline, an emoji or the text `$sonicdb$`, and a `bigint` key above 2^53 (`9007199254740993`) — each must reach the table exactly (Task 2.1 unit tests + Task 2.2 live fixture).
2. **Empty string versus NULL:** clearing a cell's text stores `''`; only *Set NULL* stores NULL; *Set NULL* on a `NOT NULL` column shows the server's error and keeps every pending change (Task 2.1, Task 2.6 WebKit).
3. **The row changed underneath:** another session deleted the row → nothing is saved, the message names `id = 5`, the page is read again and the other pending changes survive (Task 2.2 live, Task 2.3 unit).
4. **The user's own transaction:** submitting inside `BEGIN` keeps the transaction open (`Tx: Open`) and a failed submit leaves it usable, not `Failed`; submitting in a failed transaction is refused before anything runs (Task 2.2 live, Task 2.3 unit).
5. **The page comes back in another order:** after a submit or a failure the page is re-read; pending rows are found again by key, not by index, and a pending row no longer on the page is still counted and still submitted (Task 2.3 unit).

---

## File Structure

| File | Phase | Responsibility |
|---|---|---|
| `src-tauri/src/metadata/relation.rs` (create) | 1 | `RelationInfo` types, the five catalog statements, `read_relation`, `group_nodes` |
| `src-tauri/src/metadata/model.rs` | 1 | New kinds, `KeyGroup`, `NodeId::Group`/`Entry`, `Expansion::Group`, `MetadataNode.primary_key` |
| `src-tauri/src/metadata/postgres.rs` | 1 | Column listing with key flags and group rows; `relation()`; group expansion |
| `src-tauri/src/metadata/clickhouse.rs` | 1 | `primary_key: false`; refuses `Expansion::Group` |
| `src-tauri/src/metadata/cache.rs` | 1 | Layout v3: `kind` and `primary_key` in `metadata_columns`; groups never cached |
| `src-tauri/src/metadata/mod.rs`, `src-tauri/src/lib.rs` | 1 | `MetadataManager::relation`, `metadata_relation` command |
| `src/metadata/types.ts`, `src/metadata/api.ts`, `src/metadata/tree.ts` | 1 | TS mirror of the above |
| `src/components/SchemaExplorer.vue`, `src/style.css` | 1 | Group rows, key glyph, menus |
| `src/queries/tableEdits.ts` (create) | 2–3 | Pure: editability, literals, the `DO` script, savepoint wrapping, relocation |
| `src/queries/useTableEdits.ts` (create) | 2–3 | Per-tab pending state and the submit flow, with injected dependencies |
| `src/metadata/tableData.ts`, `src/queries/useTableBrowser.ts` | 2, 4 | `TableSource.nodeId`, `onOpened`, `reloadPage`, `openTableRows(…, filter)` |
| `src/components/ResultGrid.vue` | 2–4 | Inline editor, tints, cell/row menu items, inserted and deleted rows, ⌘B |
| `src/components/EditBar.vue` (create) | 2 | `N changes · Submit · Revert · Preview SQL`, read-only reason, error, preview dialog |
| `src/components/ValueInspector.vue` | 2 | Edit mode for multi-line and long values |
| `src/components/ResultOutput.vue` | 2 | Hosts `EditBar`, passes `edits` to the grid |
| `src/App.vue`, `src/platform/useAppLifecycle.ts` | 2 | Wiring, pending-change guard dialog, ⌘Enter in the grid, close protection |
| `tests/fixtures/edits/*.sql` (create) | 2–3 | Exact scripts shared by the TS unit tests and the Rust live tests |
| `docs/architecture/ADR/ADR-008-data-editing.md` (create) | 1 | The decision |

---

# Phase 1 — Relation metadata and key groups in the tree (slice 1)

### Task 1.1: `RelationInfo` and the catalog read

**Files:**
- Create: `src-tauri/src/metadata/relation.rs`
- Modify: `src-tauri/src/metadata/mod.rs` (add `pub mod relation;` next to the other `mod` lines)
- Modify: `src-tauri/src/metadata/postgres.rs` (add `relation()` to `impl PostgresCatalog`, add a live test)

**Interfaces:**
- Produces: `relation::RelationInfo` (serialized camelCase) and `PostgresCatalog::relation(&mut self, id: &NodeId) -> Result<RelationInfo, String>`; `relation::group_nodes(info: &RelationInfo, database: &Option<String>, namespace: &str, relation: &str, group: KeyGroup) -> Vec<MetadataNode>` is added in Task 1.3.

- [ ] **Step 1: Write the failing unit test for the statements**

Create `src-tauri/src/metadata/relation.rs` with only the test module first:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relation_statements_bind_every_name_and_read_only_the_catalog() {
        for sql in [RELATION_SQL, COLUMN_INFO_SQL, CONSTRAINTS_SQL, INDEXES_SQL, REFERENCED_BY_SQL] {
            assert!(!sql.contains('{') && !sql.contains('}'), "{sql}");
            assert!(sql.contains("pg_catalog."), "{sql}");
            assert!(!sql.contains("has_table_privilege"), "{sql}");
        }
        // Only the first statement takes names; every other one takes the oid it found.
        assert!(RELATION_SQL.contains("n.nspname = $1 AND c.relname = $2"));
        assert!(RELATION_SQL.contains("c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT')"));
        for sql in [COLUMN_INFO_SQL, CONSTRAINTS_SQL, INDEXES_SQL] {
            assert!(sql.contains("= $1"), "{sql}");
        }
        assert!(REFERENCED_BY_SQL.contains("k.confrelid = $1"));
        assert!(REFERENCED_BY_SQL.contains("LIMIT 200"));
        assert!(COLUMN_INFO_SQL.contains("has_column_privilege(a.attrelid, a.attnum, 'SELECT')"));
    }

    #[test]
    fn the_row_key_is_the_primary_key_before_any_unique_index() {
        let keys = vec![
            Key { name: "accounts_email_key".into(), kind: RowKeyKind::Unique, columns: vec!["email".into()] },
            Key { name: "accounts_pkey".into(), kind: RowKeyKind::Primary, columns: vec!["id".into()] },
        ];
        let indexes = vec![Index {
            name: "accounts_email_key".into(), columns: vec!["email".into()],
            definition: String::new(), unique: true, primary: false, method: "btree".into(),
            identifies_rows: true,
        }];
        assert_eq!(
            row_key(&keys, &indexes),
            Some(RowKey { kind: RowKeyKind::Primary, name: "accounts_pkey".into(), columns: vec!["id".into()] })
        );
        assert_eq!(
            row_key(&keys[..1], &indexes),
            Some(RowKey { kind: RowKeyKind::Unique, name: "accounts_email_key".into(), columns: vec!["email".into()] })
        );
        let partial = Index { identifies_rows: false, ..indexes[0].clone() };
        assert_eq!(row_key(&[], &[partial]), None);
    }
}
```

- [ ] **Step 2: Run it to see it fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked relation_statements`
Expected: compile error — `RELATION_SQL`, `Key`, `row_key` … not found.

- [ ] **Step 3: Write the module**

Put this above the test module in `src-tauri/src/metadata/relation.rs`:

```rust
//! One PostgreSQL relation as the tree's key groups, data editing and
//! foreign-key navigation need it. Read uncached: an edit must act on the
//! catalog as it is now, not as it was when the tree last listed it.
use serde::Serialize;

/// Finds the relation by name, with the same visibility rule as the tree.
pub const RELATION_SQL: &str = "SELECT c.oid, c.relkind::text \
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
(i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL AND NOT EXISTS (\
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
pub enum RowKeyKind {
    Primary,
    Unique,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationColumn {
    pub name: String,
    /// `format_type` output, e.g. `character varying(20)`.
    pub data_type: String,
    pub not_null: bool,
    pub has_default: bool,
    pub generated: bool,
    pub identity_always: bool,
}

/// A primary-key or unique constraint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub name: String,
    pub kind: RowKeyKind,
    pub columns: Vec<String>,
}

/// What identifies one row for an edit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowKey {
    pub kind: RowKeyKind,
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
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
pub struct RelationInfo {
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
    if let Some(primary) = keys.iter().find(|key| key.kind == RowKeyKind::Primary) {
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

    let mut columns = Vec::new();
    for row in rows(client, COLUMN_INFO_SQL, &[&oid]).await? {
        columns.push(RelationColumn {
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
    for row in rows(client, CONSTRAINTS_SQL, &[&oid]).await? {
        let name: String = row.try_get(0).map_err(pg_error)?;
        let kind: String = row.try_get(1).map_err(pg_error)?;
        let key_columns: Vec<String> = row.try_get(2).map_err(pg_error)?;
        match kind.as_str() {
            "p" | "u" => keys.push(Key {
                name,
                kind: if kind == "p" { RowKeyKind::Primary } else { RowKeyKind::Unique },
                columns: key_columns,
            }),
            _ => foreign_keys.push(ForeignKey {
                name,
                columns: key_columns,
                target_namespace: row.try_get::<_, Option<String>>(3).map_err(pg_error)?.unwrap_or_default(),
                target_relation: row.try_get::<_, Option<String>>(4).map_err(pg_error)?.unwrap_or_default(),
                target_columns: row.try_get(5).map_err(pg_error)?,
            }),
        }
    }

    let mut indexes = Vec::new();
    for row in rows(client, INDEXES_SQL, &[&oid]).await? {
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
    for row in rows(client, REFERENCED_BY_SQL, &[&oid]).await? {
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
        view,
        row_key: if view { None } else { row_key(&keys, &indexes) },
        columns,
        keys,
        foreign_keys,
        referenced_by,
        indexes,
    })
}
```

In `src-tauri/src/metadata/postgres.rs`, the private `fn pg_error` at line ~174 becomes `pub(super) fn catalog_error` (rename every call site in that file with a search-and-replace of `pg_error` → `catalog_error`; the new module calls it through its own `pg_error` wrapper above).

Add to `impl PostgresCatalog`, below `ddl`:

```rust
    /// Everything the tree's key groups, data editing and foreign-key
    /// navigation need about one table or view, read in its own database.
    pub async fn relation(&mut self, id: &NodeId) -> Result<super::relation::RelationInfo, String> {
        let NodeId::Relation { database, namespace, relation } = id else {
            return Err("Only a table or a view has keys to read.".into());
        };
        let client = self.client(database.as_deref()).await?;
        super::relation::read_relation(client, namespace, relation).await
    }
```

- [ ] **Step 4: Run the unit tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked relation`
Expected: both tests PASS; the rest of the crate compiles.

- [ ] **Step 5: Write the live test**

Append inside `mod tests` in `src-tauri/src/metadata/postgres.rs`, reusing `live_draft()` and the `batch_execute` pattern of `live_search_covers_every_database_it_is_given_and_ddl_reads_back`:

```rust
    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_relation_reads_keys_foreign_keys_indexes_and_references() {
        let draft = live_draft();
        let mut catalog = PostgresCatalog::connect(&draft, "sonicdb-test-only").await.unwrap();
        catalog.client(None).await.unwrap().batch_execute(
            "DROP SCHEMA IF EXISTS meta_keys CASCADE; CREATE SCHEMA meta_keys; \
             CREATE TABLE meta_keys.users (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
               email text NOT NULL UNIQUE, nick text); \
             CREATE TABLE meta_keys.orders (id bigserial, user_id bigint NOT NULL REFERENCES meta_keys.users(id), \
               total numeric(12,2) DEFAULT 0, doubled numeric GENERATED ALWAYS AS (total * 2) STORED, \
               CONSTRAINT orders_pk PRIMARY KEY (id)); \
             CREATE INDEX orders_user_idx ON meta_keys.orders (user_id) INCLUDE (total); \
             CREATE TABLE meta_keys.no_key (code text NOT NULL, note text); \
             CREATE UNIQUE INDEX no_key_code ON meta_keys.no_key (code); \
             CREATE TABLE meta_keys.nothing (a int, b int); \
             CREATE UNIQUE INDEX nothing_partial ON meta_keys.nothing (a) WHERE a > 0; \
             CREATE VIEW meta_keys.big_orders AS SELECT * FROM meta_keys.orders WHERE total > 100;",
        ).await.unwrap();
        let id = |relation: &str| NodeId::Relation {
            database: None, namespace: "meta_keys".into(), relation: relation.into(),
        };

        let users = catalog.relation(&id("users")).await.unwrap();
        assert_eq!(users.row_key.as_ref().unwrap().columns, vec!["id"]);
        assert_eq!(users.row_key.as_ref().unwrap().kind, relation::RowKeyKind::Primary);
        assert!(users.columns[0].identity_always && users.columns[0].has_default);
        assert_eq!(users.keys.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(), ["users_pkey", "users_email_key"]);
        assert_eq!(users.referenced_by.len(), 1);
        assert_eq!(users.referenced_by[0].source_relation, "orders");
        assert_eq!(users.referenced_by[0].columns, vec!["user_id"]);
        assert_eq!(users.referenced_by[0].target_columns, vec!["id"]);

        let orders = catalog.relation(&id("orders")).await.unwrap();
        assert_eq!(orders.row_key.as_ref().unwrap().name, "orders_pk");
        assert_eq!(orders.foreign_keys[0].target_relation, "users");
        assert_eq!(orders.foreign_keys[0].target_columns, vec!["id"]);
        let doubled = orders.columns.iter().find(|c| c.name == "doubled").unwrap();
        assert!(doubled.generated);
        let by_user = orders.indexes.iter().find(|i| i.name == "orders_user_idx").unwrap();
        // INCLUDE columns are not key columns.
        assert_eq!(by_user.columns, vec!["user_id"]);

        let no_key = catalog.relation(&id("no_key")).await.unwrap();
        assert_eq!(no_key.row_key.as_ref().unwrap().kind, relation::RowKeyKind::Unique);
        assert_eq!(no_key.row_key.as_ref().unwrap().columns, vec!["code"]);
        // A partial unique index does not identify rows.
        assert!(catalog.relation(&id("nothing")).await.unwrap().row_key.is_none());
        let view = catalog.relation(&id("big_orders")).await.unwrap();
        assert!(view.view && view.row_key.is_none());
        assert!(catalog.relation(&id("missing")).await.is_err());
    }
```

Add `use super::super::relation;` (or `use crate::metadata::relation;`) at the top of that test module if the path does not resolve.

- [ ] **Step 6: Run the live test against disposable PostgreSQL**

Run: `scripts/test-connections-live.sh live_relation_reads`
Expected: PASS. (Requires Docker; the script starts and removes the containers.)

### Task 1.2: `metadata_relation` command and its TypeScript API

**Files:**
- Modify: `src-tauri/src/metadata/mod.rs` (manager method + command, next to `ddl` / `metadata_ddl`)
- Modify: `src-tauri/src/lib.rs:206-210` (register the command)
- Modify: `src/metadata/types.ts`, `src/metadata/api.ts`
- Test: `tests/table-data.test.ts` is unaffected; the command's TS surface is exercised by Phase 2's tests.

**Interfaces:**
- Consumes: `PostgresCatalog::relation` (Task 1.1).
- Produces: IPC `metadata_relation { profileId, nodeId } -> RelationInfo`; TS `metadataApi.relation(profileId: string, nodeId: string): Promise<RelationInfo>` and these exported types in `src/metadata/types.ts`:

```ts
export type RowKeyKind = "primary" | "unique";
export interface RelationColumn {
  name: string;
  dataType: string;
  notNull: boolean;
  hasDefault: boolean;
  generated: boolean;
  identityAlways: boolean;
}
export interface RowKey { kind: RowKeyKind; name: string; columns: string[] }
export interface RelationKey { name: string; kind: RowKeyKind; columns: string[] }
export interface ForeignKey {
  name: string;
  columns: string[];
  targetNamespace: string;
  targetRelation: string;
  targetColumns: string[];
}
export interface Reference {
  name: string;
  sourceNamespace: string;
  sourceRelation: string;
  columns: string[];
  targetColumns: string[];
}
export interface RelationIndex {
  name: string;
  columns: string[];
  definition: string;
  unique: boolean;
  primary: boolean;
  method: string;
}
export interface RelationInfo {
  view: boolean;
  columns: RelationColumn[];
  rowKey: RowKey | null;
  keys: RelationKey[];
  foreignKeys: ForeignKey[];
  referencedBy: Reference[];
  indexes: RelationIndex[];
}
```

- [ ] **Step 1: Add the manager method** in `src-tauri/src/metadata/mod.rs`, a copy of `ddl` with the catalog call changed:

```rust
    /// One relation's columns, keys, foreign keys and indexes. Never cached:
    /// data editing acts on it, and a cached answer could outlive an `ALTER`.
    pub async fn relation<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        profile: String,
        node: String,
    ) -> Result<relation::RelationInfo, String> {
        self.until_disconnected(&profile, async {
            let id = model::NodeId::parse(&node)?;
            let slot = self.slot(&profile, Instant::now())?;
            let mut guard = slot.catalog.clone().lock_owned().await;
            self.open(&app, &profile, &mut guard).await?;
            let read = match guard.as_mut() {
                Some(Catalog::Postgres(catalog)) => catalog.relation(&id).await,
                Some(Catalog::ClickHouse(_)) => Err(
                    "Keys, foreign keys and indexes are read from PostgreSQL only.".into(),
                ),
                None => Err("The metadata connection is unavailable.".into()),
            };
            self.settle(&slot, &mut guard, read)
        })
        .await
    }
```

and the command after `metadata_ddl`:

```rust
/// A relation's keys and columns, for data editing and foreign-key navigation.
#[tauri::command]
pub async fn metadata_relation<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
) -> Result<relation::RelationInfo, String> {
    state.inner().clone().relation(app, profile_id, node_id).await
}
```

Register `metadata::metadata_relation,` in `src-tauri/src/lib.rs` after `metadata::metadata_ddl,`.

- [ ] **Step 2: Add the TS types and API.** Paste the types above into `src/metadata/types.ts` after `SearchOptions`, add to `MetadataApi`:

```ts
  /** A relation's columns, keys and indexes, read from the server, uncached. */
  relation(profileId: string, nodeId: string): Promise<RelationInfo>;
```

and to `metadataApi` in `src/metadata/api.ts`:

```ts
  relation(profileId: string, nodeId: string): Promise<RelationInfo> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_relation", { profileId, nodeId });
  },
```

Every object implementing `MetadataApi` in the tests (search `tests/` for `ddl:` or `ddl(`) gains `relation: async () => { throw new Error("unused"); }` so the type checks.

- [ ] **Step 3: Build and test**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked && npm run check`
Expected: PASS (type check included in `npm run build`).

### Task 1.3: Key groups in the backend tree

**Files:**
- Modify: `src-tauri/src/metadata/model.rs` (kinds, `KeyGroup`, ids, expansion, `primary_key`)
- Modify: `src-tauri/src/metadata/relation.rs` (`group_nodes`)
- Modify: `src-tauri/src/metadata/postgres.rs` (`COLUMNS_SQL`, `GROUPS_SQL`, `children`)
- Modify: `src-tauri/src/metadata/clickhouse.rs` (`primary_key: false`, refuse groups)
- Modify: `src-tauri/src/metadata/cache.rs` (layout v3)

**Interfaces:**
- Produces: `MetadataKind::{Group, Key, ForeignKey, Index}` serialized `"group" | "key" | "foreignKey" | "index"`; `MetadataNode.primary_key: bool` serialized `primaryKey`; node ids `g␟[db␟]ns␟rel␟<slug>` and `e␟[db␟]ns␟rel␟<slug>␟<name>` with slugs `keys`, `foreign-keys`, `indexes`; group display names `keys`, `foreign keys`, `indexes`; a group's `detail` is its entry count as a decimal string.

- [ ] **Step 1: Write failing model tests** in `model.rs`'s test module:

```rust
    #[test]
    fn groups_and_their_entries_round_trip_with_and_without_a_database() {
        for database in [None, Some("kcell-zoo".to_string())] {
            for group in [KeyGroup::Keys, KeyGroup::ForeignKeys, KeyGroup::Indexes] {
                let id = NodeId::Group {
                    database: database.clone(), namespace: "public".into(),
                    relation: "orders".into(), group,
                };
                assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
                let entry = NodeId::Entry {
                    database: database.clone(), namespace: "public".into(),
                    relation: "orders".into(), group, name: "orders pkey".into(),
                };
                assert_eq!(NodeId::parse(&entry.encode()).unwrap(), entry);
            }
        }
        assert!(NodeId::parse(&format!("g{SEPARATOR}public{SEPARATOR}orders{SEPARATOR}bogus")).is_err());
    }

    #[test]
    fn a_group_expands_and_an_entry_does_not() {
        let group = NodeId::Group {
            database: Some("db".into()), namespace: "public".into(),
            relation: "orders".into(), group: KeyGroup::Indexes,
        };
        assert_eq!(
            expansion(&Engine::PostgreSql, Some(&group.encode())).unwrap(),
            Expansion::Group { database: Some("db".into()), namespace: "public".into(),
                relation: "orders".into(), group: KeyGroup::Indexes }
        );
        assert_eq!(
            Expansion::Group { database: Some("db".into()), namespace: "public".into(),
                relation: "orders".into(), group: KeyGroup::Indexes }.parent_id(),
            group.encode()
        );
        let entry = NodeId::Entry { database: None, namespace: "public".into(),
            relation: "orders".into(), group: KeyGroup::Keys, name: "pk".into() };
        assert!(expansion(&Engine::PostgreSql, Some(&entry.encode())).is_err());
    }
```

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked groups_and_their` → compile error (FAIL).

- [ ] **Step 2: Implement the model.** In `model.rs`:

```rust
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MetadataKind {
    Database,
    Namespace,
    Table,
    View,
    Column,
    /// `keys`, `foreign keys` or `indexes` under a PostgreSQL table.
    Group,
    Key,
    ForeignKey,
    Index,
}
```

(`rename_all` changes from `lowercase` to `camelCase`; the existing five names are unchanged by it.)

```rust
/// The groups a PostgreSQL table shows before its columns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyGroup {
    Keys,
    ForeignKeys,
    Indexes,
}
impl KeyGroup {
    pub const ALL: [KeyGroup; 3] = [KeyGroup::Keys, KeyGroup::ForeignKeys, KeyGroup::Indexes];
    /// The part of a node id that names the group.
    pub fn slug(self) -> &'static str {
        match self { Self::Keys => "keys", Self::ForeignKeys => "foreign-keys", Self::Indexes => "indexes" }
    }
    /// What the tree shows.
    pub fn label(self) -> &'static str {
        match self { Self::Keys => "keys", Self::ForeignKeys => "foreign keys", Self::Indexes => "indexes" }
    }
    pub fn from_slug(slug: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|group| group.slug() == slug)
    }
    pub fn from_label(label: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|group| group.label() == label)
    }
    pub fn entry_kind(self) -> MetadataKind {
        match self { Self::Keys => MetadataKind::Key, Self::ForeignKeys => MetadataKind::ForeignKey, Self::Indexes => MetadataKind::Index }
    }
}
```

Add to `NodeId`:

```rust
    Group { database: Option<String>, namespace: String, relation: String, group: KeyGroup },
    Entry { database: Option<String>, namespace: String, relation: String, group: KeyGroup, name: String },
```

and to `Expansion`:

```rust
    Group { database: Option<String>, namespace: String, relation: String, group: KeyGroup },
```

`Expansion::database()` gains `| Self::Group { database, .. }` in the arm that returns `database.as_deref()`. `Expansion::parent_id()` gains:

```rust
            Self::Group { database, namespace, relation, group } => NodeId::Group {
                database: database.clone(), namespace: namespace.clone(),
                relation: relation.clone(), group: *group,
            }
            .encode(),
```

`NodeId::encode` gains (the `database` part is optional exactly as for columns):

```rust
            Self::Group { database, namespace, relation, group } => {
                let mut parts = vec!["g"];
                if let Some(database) = database { parts.push(database) }
                parts.extend([namespace.as_str(), relation.as_str(), group.slug()]);
                parts.join(&SEPARATOR.to_string())
            }
            Self::Entry { database, namespace, relation, group, name } => {
                let mut parts = vec!["e"];
                if let Some(database) = database { parts.push(database) }
                parts.extend([namespace.as_str(), relation.as_str(), group.slug(), name.as_str()]);
                parts.join(&SEPARATOR.to_string())
            }
```

`NodeId::parse` gains these arms before the `_ =>` arm (`g` has 3 or 4 parts, `e` has 4 or 5):

```rust
            ("g", [namespace, relation, slug]) => Self::Group {
                database: None, namespace: (*namespace).into(), relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
            },
            ("g", [database, namespace, relation, slug]) => Self::Group {
                database: Some((*database).into()), namespace: (*namespace).into(),
                relation: (*relation).into(), group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
            },
            ("e", [namespace, relation, slug, name]) => Self::Entry {
                database: None, namespace: (*namespace).into(), relation: (*relation).into(),
                group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?, name: (*name).into(),
            },
            ("e", [database, namespace, relation, slug, name]) => Self::Entry {
                database: Some((*database).into()), namespace: (*namespace).into(),
                relation: (*relation).into(), group: KeyGroup::from_slug(slug).ok_or(MALFORMED)?,
                name: (*name).into(),
            },
```

`expansion()` gains:

```rust
        NodeId::Group { database, namespace, relation, group } => Expansion::Group {
            database, namespace, relation, group,
        },
        NodeId::Entry { .. } => return Err("A key or an index has no children.".into()),
```

`MetadataNode` gains `pub primary_key: bool,` (serialized `primaryKey`). Every `MetadataNode { … }` literal in `model.rs`, `postgres.rs`, `clickhouse.rs`, `cache.rs` and the test helpers gets `primary_key: false` except where Step 4 sets it. Let the compiler list them: `cargo check --manifest-path src-tauri/Cargo.toml --tests`.

`clickhouse.rs`'s `children` match gains `Expansion::Group { .. } => return Err("ClickHouse tables have no key groups.".into()),` wherever it matches on the expansion (the compiler lists the non-exhaustive matches).

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked model::` → PASS.

- [ ] **Step 3: Write the failing `group_nodes` test** in `relation.rs`'s test module:

```rust
    #[test]
    fn group_entries_read_like_datagrip() {
        let info = RelationInfo {
            view: false,
            columns: vec![],
            row_key: None,
            keys: vec![Key { name: "orders_pk".into(), kind: RowKeyKind::Primary, columns: vec!["id".into()] }],
            foreign_keys: vec![ForeignKey {
                name: "orders_user_id_fkey".into(), columns: vec!["user_id".into()],
                target_namespace: "public".into(), target_relation: "users".into(),
                target_columns: vec!["id".into()],
            }],
            referenced_by: vec![],
            indexes: vec![Index {
                name: "orders_user_idx".into(), columns: vec!["user_id".into(), "(expression)".into()],
                definition: String::new(), unique: true, primary: false, method: "btree".into(),
                identifies_rows: false,
            }],
        };
        let db = Some("shop".to_string());
        let keys = group_nodes(&info, &db, "public", "orders", KeyGroup::Keys);
        assert_eq!((keys[0].name.as_str(), keys[0].detail.as_str()), ("orders_pk", "PRIMARY KEY (id)"));
        assert_eq!(keys[0].kind, MetadataKind::Key);
        assert!(!keys[0].expandable);
        let fks = group_nodes(&info, &db, "public", "orders", KeyGroup::ForeignKeys);
        assert_eq!(fks[0].detail, "(user_id) → public.users(id)");
        let indexes = group_nodes(&info, &db, "public", "orders", KeyGroup::Indexes);
        assert_eq!(indexes[0].detail, "btree (user_id, (expression)) unique");
        assert_eq!(
            NodeId::parse(&indexes[0].id).unwrap(),
            NodeId::Entry { database: db.clone(), namespace: "public".into(), relation: "orders".into(),
                group: KeyGroup::Indexes, name: "orders_user_idx".into() }
        );
    }
```

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked group_entries` → FAIL (not defined).

- [ ] **Step 4: Implement `group_nodes`** in `relation.rs` (add `use super::model::{KeyGroup, MetadataKind, MetadataNode, NodeId};`):

```rust
/// The entries of one group under a table, in the order the catalog gave them.
pub fn group_nodes(
    info: &RelationInfo,
    database: &Option<String>,
    namespace: &str,
    relation: &str,
    group: KeyGroup,
) -> Vec<MetadataNode> {
    let list = |columns: &[String]| columns.join(", ");
    let entries: Vec<(String, String)> = match group {
        KeyGroup::Keys => info.keys.iter().map(|key| {
            let what = if key.kind == RowKeyKind::Primary { "PRIMARY KEY" } else { "UNIQUE" };
            (key.name.clone(), format!("{what} ({})", list(&key.columns)))
        }).collect(),
        KeyGroup::ForeignKeys => info.foreign_keys.iter().map(|fk| (
            fk.name.clone(),
            format!("({}) → {}.{}({})", list(&fk.columns), fk.target_namespace, fk.target_relation, list(&fk.target_columns)),
        )).collect(),
        KeyGroup::Indexes => info.indexes.iter().map(|index| (
            index.name.clone(),
            format!("{} ({}){}", index.method, list(&index.columns), if index.unique { " unique" } else { "" }),
        )).collect(),
    };
    entries.into_iter().map(|(name, detail)| MetadataNode {
        id: NodeId::Entry {
            database: database.clone(), namespace: namespace.into(), relation: relation.into(),
            group, name: name.clone(),
        }.encode(),
        kind: group.entry_kind(),
        name,
        detail,
        expandable: false,
        primary_key: false,
    }).collect()
}
```

Run: `cargo test --manifest-path src-tauri/Cargo.toml --locked group_entries` → PASS.

- [ ] **Step 5: Column listing with key flags and group rows** in `postgres.rs`. Replace `COLUMNS_SQL` with:

```rust
pub const COLUMNS_SQL: &str = "SELECT a.attname, \
pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = c.oid AND k.contype = 'p' AND a.attnum = ANY(k.conkey)) \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
ORDER BY a.attnum LIMIT $3";
/// Which of a table's groups have anything in them, and how much.
pub const GROUPS_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p','u')), \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f'), \
(SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
```

Add `GROUPS_SQL` to the `STATEMENTS` array in the test module (it is now `[&str; 8]`) and assert `GROUPS_SQL.contains(BROWSABLE)`.

In `children`, the `Expansion::Columns` arm of the node mapping becomes:

```rust
                Expansion::Columns { database, namespace, relation } => {
                    let data_type: String = row.try_get(1).map_err(catalog_error)?;
                    let not_null: bool = row.try_get(2).map_err(catalog_error)?;
                    MetadataNode {
                        id: NodeId::Column {
                            database: database.clone(), namespace: namespace.clone(),
                            relation: relation.clone(), column: name.clone(),
                        }.encode(),
                        kind: MetadataKind::Column,
                        detail: if not_null { format!("{data_type} NOT NULL") } else { data_type },
                        name,
                        expandable: false,
                        primary_key: row.try_get(3).map_err(catalog_error)?,
                    }
                }
```

After the loop and before `Ok((nodes, truncated))`, prepend the groups for a column listing:

```rust
        if let Expansion::Columns { database, namespace, relation } = expansion {
            let client = self.client(expansion.database()).await?;
            let counts = query(client, GROUPS_SQL, &[namespace, relation, &1i64]).await?;
            if let Some(row) = counts.first() {
                let mut groups = Vec::new();
                for (index, group) in KeyGroup::ALL.into_iter().enumerate() {
                    let count: i64 = row.try_get(index).map_err(catalog_error)?;
                    if count > 0 {
                        groups.push(MetadataNode {
                            id: NodeId::Group {
                                database: database.clone(), namespace: namespace.clone(),
                                relation: relation.clone(), group,
                            }.encode(),
                            kind: MetadataKind::Group,
                            name: group.label().into(),
                            detail: count.to_string(),
                            expandable: true,
                            primary_key: false,
                        });
                    }
                }
                nodes.splice(0..0, groups);
            }
        }
```

(`client` is re-borrowed because the earlier borrow ended with the loop; if the borrow checker objects, compute the counts right after the main `rows` query while `client` is still in scope.)

Add the group expansion to the `rows` match and short-circuit before the generic mapping:

```rust
        if let Expansion::Group { database, namespace, relation, group } = expansion {
            let client = self.client(database.as_deref()).await?;
            let info = super::relation::read_relation(client, namespace, relation).await?;
            return Ok((super::relation::group_nodes(&info, database, namespace, relation, *group), false));
        }
```

Put that block at the very top of `children`, before `let client = self.client(...)`.

- [ ] **Step 6: Cache layout v3.** In `cache.rs`:
  - `SCHEMA_VERSION` → `3`, `PRAGMA user_version = 3;`, and the doc comment gains "version 3 added each column row's kind and primary-key flag".
  - `metadata_columns` gains `kind TEXT NOT NULL, primary_key INTEGER NOT NULL,` (before `position`).
  - `kind_name`/`kind_from` gain `Group => "group"`, `Key => "key"`, `ForeignKey => "foreignKey"`, `Index => "index"` (and the reverse).
  - `store` for `Expansion::Columns` writes `kind_name(node.kind)` and `node.primary_key as i64`; `columns()` reads them back and rebuilds the id — a `group` row becomes `NodeId::Group { group: KeyGroup::from_label(&name).ok_or(STORAGE_ERROR)?, … }` with `expandable: true`, a `column` row stays `NodeId::Column`.
  - `children()` returns `Ok(None)` and `store()` returns `Ok(false)` for `Expansion::Group { .. }` — add those arms first in each match with a comment: *a group is read from the catalog each time it is expanded; it is small, and must not be stale after an `ALTER`.*

Add a cache test next to `scopes_round_trip_with_their_order_kind_and_truncation`:

```rust
    #[test]
    fn a_table_listing_keeps_its_groups_first_and_its_primary_key_flags() {
        let directory = tempfile::tempdir().unwrap();
        let mut cache = cache(&directory);
        cache.align(PROFILE, "target").unwrap();
        let group = MetadataNode {
            id: NodeId::Group { database: None, namespace: "public".into(), relation: "orders".into(),
                group: KeyGroup::ForeignKeys }.encode(),
            kind: MetadataKind::Group, name: "foreign keys".into(), detail: "1".into(),
            expandable: true, primary_key: false,
        };
        let mut id = node("id", MetadataKind::Column, "bigint NOT NULL");
        id.primary_key = true;
        let nodes = vec![group.clone(), id];
        assert!(cache.store(PROFILE, &columns(), &nodes, false, NOW, "target").unwrap());
        let scope = cache.children(PROFILE, &columns(), NOW).unwrap().unwrap();
        assert_eq!(scope.nodes[0].id, group.id);
        assert_eq!(scope.nodes[0].kind, MetadataKind::Group);
        assert!(scope.nodes[0].expandable);
        assert!(scope.nodes[1].primary_key);
        // A group's own listing is never cached.
        let expand = Expansion::Group { database: None, namespace: "public".into(),
            relation: "orders".into(), group: KeyGroup::ForeignKeys };
        assert!(!cache.store(PROFILE, &expand, &[], false, NOW, "target").unwrap());
        assert!(cache.children(PROFILE, &expand, NOW).unwrap().is_none());
    }
```

(Adapt `node()`/`columns()` to the helpers' real signatures; `columns()` must be the `public.orders` expansion for the ids to line up — change the helper's relation if needed.) The existing test `a_file_written_by_an_older_layout_is_dropped_rather_than_read` must still pass; update the column list in its hand-written old schema only if the test writes version 3.

- [ ] **Step 7: Existing tests.** Column details now end in ` NOT NULL` where the column is `NOT NULL`, and a table's listing starts with its groups. Run `cargo test --manifest-path src-tauri/Cargo.toml --locked` and fix only the assertions that pinned the old detail or the old first child; do not change behaviour to satisfy an old assertion. Then run the live metadata tests: `scripts/test-connections-live.sh live_` — fix the same kind of assertions in `live_tree_is_lazy_exact_and_bound`, `live_large_schema_expansion_stays_bounded` and friends. Add to `live_relation_reads_keys_foreign_keys_indexes_and_references`:

```rust
        let listing = catalog.children(&Expansion::Columns {
            database: None, namespace: "meta_keys".into(), relation: "orders".into(),
        }).await.unwrap().0;
        assert_eq!(listing.iter().take(3).map(|n| n.name.as_str()).collect::<Vec<_>>(),
            ["keys", "foreign keys", "indexes"]);
        let id = listing.iter().find(|n| n.name == "id").unwrap();
        assert!(id.primary_key && id.detail == "bigint NOT NULL");
        let fk_group = Expansion::Group { database: None, namespace: "meta_keys".into(),
            relation: "orders".into(), group: KeyGroup::ForeignKeys };
        let fks = catalog.children(&fk_group).await.unwrap().0;
        assert_eq!(fks[0].detail, "(user_id) → meta_keys.users(id)");
        // no_key has a unique index but no constraint: no `keys` group, an `indexes` one.
        let no_key = catalog.children(&Expansion::Columns {
            database: None, namespace: "meta_keys".into(), relation: "no_key".into(),
        }).await.unwrap().0;
        assert_eq!(no_key[0].name, "indexes");
```

Expected: all Rust tests and `live_` tests PASS.

### Task 1.4: Key groups in the frontend tree

**Files:**
- Modify: `src/metadata/types.ts` (kinds, `primaryKey`)
- Modify: `src/metadata/tree.ts` (id helpers)
- Modify: `src/components/SchemaExplorer.vue`, `src/style.css`
- Test: `tests/metadata-tree.test.ts`, create `tests/ui/tree-keys.spec.ts`

**Interfaces:**
- Consumes: the node ids and kinds of Task 1.3.
- Produces: `groupId(database, namespace, relation, slug)` and `entryId(database, namespace, relation, slug, name)` in `tree.ts`.

- [ ] **Step 1: Failing encoding test** in `tests/metadata-tree.test.ts`, beside the existing id-encoding test:

```ts
it("encodes key groups and their entries the way the backend does", () => {
  const u = String.fromCharCode(0x1f);
  expect(groupId("shop", "public", "orders", "foreign-keys")).toBe(
    `g${u}shop${u}public${u}orders${u}foreign-keys`,
  );
  expect(groupId(null, "public", "orders", "keys")).toBe(
    `g${u}public${u}orders${u}keys`,
  );
  expect(entryId("shop", "public", "orders", "indexes", "orders_user_idx")).toBe(
    `e${u}shop${u}public${u}orders${u}indexes${u}orders_user_idx`,
  );
});
```

Run: `npx vitest run tests/metadata-tree.test.ts` → FAIL (not exported).

- [ ] **Step 2: Implement.** In `tree.ts` after `columnId`:

```ts
export type KeyGroupSlug = "keys" | "foreign-keys" | "indexes";
export const groupId = (
  database: string | null,
  namespace: string,
  relation: string,
  group: KeyGroupSlug,
) => id("g", database, namespace, relation, group);
export const entryId = (
  database: string | null,
  namespace: string,
  relation: string,
  group: KeyGroupSlug,
  name: string,
) => id("e", database, namespace, relation, group, name);
```

In `types.ts`: `MetadataKind` becomes `"database" | "namespace" | "table" | "view" | "column" | "group" | "key" | "foreignKey" | "index"`; `MetadataNode` gains:

```ts
  /** A column that is part of the primary key. */
  primaryKey?: boolean;
```

Run: `npx vitest run tests/metadata-tree.test.ts` → PASS.

- [ ] **Step 3: Draw them.** In `SchemaExplorer.vue`, inside the node `<button>` before `explorer-name`:

```vue
            <span
              v-if="row.row.node.primaryKey"
              class="explorer-key"
              role="img"
              aria-label="Primary key"
              title="Primary key"
              >⚿</span
            >
```

add `:class="{ selected: selected(row), 'explorer-group': row.row.node.kind === 'group' }"` on the same button, and in `objectItems`:

```ts
  if (node.kind === "group") return [];
```

and in `openNodeMenu`, before `menuTarget = { kind: "object", … }`: `if (!objectItems(node).length) return;`. Style in `src/style.css` next to `.explorer-detail`:

```css
.explorer-key {
  color: #e2b085;
  font-size: 11px;
  margin-right: 4px;
}
.explorer-group .explorer-name {
  color: var(--secondary);
  font-style: italic;
}
```

- [ ] **Step 4: WebKit test.** Create `tests/ui/tree-keys.spec.ts`. Copy the `native()` mock scaffolding of `tests/ui/table-pager.spec.ts` (profile, `__TAURI_INTERNALS__`, `reply`, `node`), with `metadata_children` answering:

```ts
          if (parent === `t${unit}analytics${unit}public${unit}orders`)
            return reply([
              { ...node(`g${unit}analytics${unit}public${unit}orders${unit}keys`, "group", "keys"), detail: "1" },
              { ...node(`g${unit}analytics${unit}public${unit}orders${unit}foreign-keys`, "group", "foreign keys"), detail: "1" },
              { id: `c${unit}analytics${unit}public${unit}orders${unit}id`, kind: "column", name: "id",
                detail: "bigint NOT NULL", expandable: false, primaryKey: true },
              { id: `c${unit}analytics${unit}public${unit}orders${unit}user_id`, kind: "column", name: "user_id",
                detail: "bigint NOT NULL", expandable: false },
            ]);
          if (parent === `g${unit}analytics${unit}public${unit}orders${unit}foreign-keys`) {
            (window as any).__groupReads = ((window as any).__groupReads ?? 0) + 1;
            return reply([
              { id: `e${unit}analytics${unit}public${unit}orders${unit}foreign-keys${unit}orders_user_id_fkey`,
                kind: "foreignKey", name: "orders_user_id_fkey",
                detail: "(user_id) → public.users(id)", expandable: false },
            ]);
          }
```

Test:

```ts
test("a table lists its key groups before its columns and marks its primary key", async ({ page }) => {
  await native(page);
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  await tree.getByRole("treeitem", { name: "public" }).click();
  await tree.getByRole("treeitem", { name: "orders" }).click();
  const names = await tree.getByRole("treeitem").allInnerTexts();
  const at = (text: string) => names.findIndex((name) => name.includes(text));
  expect(at("keys")).toBeLessThan(at("user_id"));
  expect(at("foreign keys")).toBeLessThan(at("user_id"));
  await expect(tree.getByRole("treeitem", { name: /^Primary key id/ })).toBeVisible();
  // Lazy: the group is read when it is opened, not before.
  expect(await page.evaluate(() => (window as any).__groupReads ?? 0)).toBe(0);
  await tree.getByRole("treeitem", { name: /foreign keys/ }).click();
  await expect(tree.getByRole("treeitem", { name: /orders_user_id_fkey/ })).toContainText(
    "(user_id) → public.users(id)",
  );
  expect(await page.evaluate(() => (window as any).__groupReads)).toBe(1);
});
```

(Adjust the accessible-name regexes to what the button actually exposes — run once with `--debug` or read `page.getByRole("tree").ariaSnapshot()` if a locator misses.)

Run: `npx playwright test tests/ui/tree-keys.spec.ts` → PASS.

- [ ] **Step 5: Mutation check.** Temporarily delete the `nodes.splice(0..0, groups)` line — the live assertion on `["keys", "foreign keys", "indexes"]` must fail; temporarily remove the `v-if="row.row.node.primaryKey"` span — the WebKit test must fail. Restore both. Record both in the tracker.

### Task 1.5: ADR-008, roadmap, tracker, commit

**Files:**
- Create: `docs/architecture/ADR/ADR-008-data-editing.md`
- Modify: `docs/architecture/ADR/ADR-001-core-architecture.md` (invariant 10), `docs/architecture/DESIGN.md` (§7 "read-only cells", §8 L4), `ROADMAP.md` and `docs/architecture/ROADMAP.md` (edit both identically — they are near-duplicates), `docs/tasks/M2.md`

- [ ] **Step 1: Write ADR-008** in the style of ADR-005 (Status / Date / Context / Decision / Consequences):
  - Context: the user's request of 2026-09-25 from real use, measured against DataGrip; ADR-001 #10 and *Explicitly Deferred* stood in the way; the Scope Rule admits a feature that real usage asked for.
  - Decision: an Open Data grid on PostgreSQL is editable when its relation has a row key; edits are buffered and submitted as one `DO` block through the tab's session (the Global Constraints above, verbatim); ClickHouse stays read-only; DESIGN L4 (keys, foreign keys, indexes) enters the tree for PostgreSQL.
  - Consequences: results stay owned by Rust (the grid never holds more than its pending changes); the invariant "Full query results never materialize in JavaScript" is untouched.
- [ ] **Step 2: Amend** ADR-001 invariant 10 to `**The result grid is read-only except where ADR-008 allows editing.**`; DESIGN §7 `read-only cells;` → `read-only cells, except an Open Data grid on PostgreSQL with a row key (ADR-008);`; in both ROADMAPs remove `editable result grid;` from *Explicitly Deferred* and add a paragraph under M2 recording the decision and the phases, with the date.
- [ ] **Step 3: Tracker.** Add `## Keys, foreign keys and indexes in the tree — and the decision to edit data, 2026-09-25` to `docs/tasks/M2.md` with `### Evidence` (Rust / frontend / WebKit test counts from `npm run check:all`, the live test names, the two mutations) and `### Open` (not driven in the built application; ClickHouse has no groups; a group is read uncached each time it is expanded).
- [ ] **Step 4: Verify and commit**

Run: `npm run check:all && npm run format:check`
Expected: all PASS.

```bash
git add docs/superpowers/specs/2026-09-25-data-editing-and-keys-design.md docs/superpowers/plans/2026-09-25-data-editing-and-keys.md docs/architecture docs/tasks/M2.md ROADMAP.md src src-tauri tests
git commit -m "feat: a table shows its keys, foreign keys and indexes, and data editing is decided"
```

(Body: three or four bullets in the house style; end with the attribution line your session is configured with.)

---

# Phase 2 — Editing cells (slice 2)

### Task 2.1: The pure edit model — `tableEdits.ts`

**Files:**
- Create: `src/queries/tableEdits.ts`
- Create: `tests/table-edits.test.ts`
- Create: `tests/fixtures/edits/update.sql`, `tests/fixtures/edits/update-savepoint.sql`, `tests/fixtures/edits/recover-savepoint.sql`

**Interfaces:**
- Consumes: `RelationInfo` (Task 1.2), `quoteIdentifier` (`src/metadata/tableData.ts`).
- Produces (all exported from `src/queries/tableEdits.ts`):

```ts
/** A new value: text, or SQL NULL. */
export type CellValue = { text: string } | null;
export interface EditableTable {
  /** `"schema"."relation"`, quoted. */
  from: string;
  /** Row-key columns, in key order. */
  key: string[];
  /** Columns that may be edited. */
  editable: Set<string>;
  columns: Map<string, RelationColumn>;
}
export interface PendingRow {
  /** Exact text of each key column, aligned with `EditableTable.key`. */
  key: string[];
  /** Exact original text of every result column, by name; null is SQL NULL. */
  original: Record<string, string | null>;
  /** New values, by column name. */
  changes: Record<string, CellValue>;
}
export type Editability =
  | { editable: true; table: EditableTable }
  | { editable: false; reason: string };
export const EDIT_SAVEPOINT = "sonicdb_edit";
export function editability(from: string, info: RelationInfo): Editability;
export function literal(value: CellValue): string;
export function updateScript(table: EditableTable, rows: PendingRow[]): string;
export function wrapInSavepoint(script: string): string;
export const RECOVER_SAVEPOINT: string;
/** `id = 5`, `a = 1, b = x`; a value past 64 characters is cut with `…`. */
export function keyText(key: string[], columns?: string[]): string;
/** One statement plus its exactly-one-row check, indented for the block. */
export function checked(statement: string, described: string): string;
/** The `DO` block around checked statements; `""` when there are none. */
export function block(statements: string[]): string;
```

- [ ] **Step 1: Write the fixtures** exactly (each file ends with one newline):

`tests/fixtures/edits/update.sql`:

```sql
DO $sonicdb$
DECLARE
  affected bigint;
BEGIN
  UPDATE "edit_live"."accounts" SET "name" = E'O''Brien \\ 😀
line two', "note" = NULL WHERE "id" = E'9007199254740993';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 9007199254740993 matched ' || affected || E' rows, so nothing was saved.';
  END IF;
  UPDATE "edit_live"."accounts" SET "name" = E'' WHERE "id" = E'2';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION USING MESSAGE = E'The row with id = 2 matched ' || affected || E' rows, so nothing was saved.';
  END IF;
END
$sonicdb$;
```

`tests/fixtures/edits/update-savepoint.sql` is `SAVEPOINT sonicdb_edit;\n` + the contents of `update.sql` + `RELEASE SAVEPOINT sonicdb_edit;\n`.

`tests/fixtures/edits/recover-savepoint.sql`:

```sql
ROLLBACK TO SAVEPOINT sonicdb_edit;
RELEASE SAVEPOINT sonicdb_edit;
```

- [ ] **Step 2: Write the failing tests** in `tests/table-edits.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  editability,
  literal,
  RECOVER_SAVEPOINT,
  updateScript,
  wrapInSavepoint,
  type EditableTable,
} from "../src/queries/tableEdits";
import type { RelationInfo } from "../src/metadata/types";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/edits/${name}`, import.meta.url), "utf8");

const column = (name: string, extra: Partial<RelationInfo["columns"][0]> = {}) => ({
  name,
  dataType: "text",
  notNull: false,
  hasDefault: false,
  generated: false,
  identityAlways: false,
  ...extra,
});
const accounts: RelationInfo = {
  view: false,
  columns: [
    column("id", { dataType: "bigint", notNull: true }),
    column("name"),
    column("note"),
    column("doubled", { generated: true, hasDefault: true }),
    column("serial", { identityAlways: true, hasDefault: true }),
  ],
  rowKey: { kind: "primary", name: "accounts_pkey", columns: ["id"] },
  keys: [],
  foreignKeys: [],
  referencedBy: [],
  indexes: [],
};
const FROM = `"edit_live"."accounts"`;

describe("editability", () => {
  it("allows the columns a user may write and keys the row by its primary key", () => {
    const result = editability(FROM, accounts);
    expect(result.editable).toBe(true);
    if (!result.editable) return;
    expect(result.table.key).toEqual(["id"]);
    expect([...result.table.editable]).toEqual(["id", "name", "note"]);
  });
  it("says why a table without a row key or a view cannot be edited", () => {
    expect(editability(FROM, { ...accounts, rowKey: null })).toEqual({
      editable: false,
      reason:
        "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.",
    });
    expect(editability(FROM, { ...accounts, view: true })).toEqual({
      editable: false,
      reason: "Views are read-only here.",
    });
  });
});

describe("literal", () => {
  it("escapes quotes and backslashes and keeps everything else", () => {
    expect(literal({ text: `O'Brien \\ 😀\nline two` })).toBe(
      `E'O''Brien \\\\ 😀\nline two'`,
    );
    expect(literal({ text: "" })).toBe(`E''`);
    expect(literal(null)).toBe("NULL");
  });
});

describe("updateScript", () => {
  const table = (editability(FROM, accounts) as { table: EditableTable }).table;
  const rows = [
    {
      key: ["9007199254740993"],
      original: { id: "9007199254740993", name: "x", note: "y" },
      changes: { name: { text: `O'Brien \\ 😀\nline two` }, note: null },
    },
    {
      key: ["2"],
      original: { id: "2", name: "b", note: null },
      changes: { name: { text: "" } },
    },
  ];
  it("writes one checked UPDATE per row inside one DO block", () => {
    expect(updateScript(table, rows)).toBe(fixture("update.sql"));
  });
  it("wraps the block in a savepoint inside the user's transaction", () => {
    expect(wrapInSavepoint(updateScript(table, rows))).toBe(
      fixture("update-savepoint.sql"),
    );
    expect(RECOVER_SAVEPOINT).toBe(fixture("recover-savepoint.sql"));
  });
  it("never lets a value close the block's dollar quote", () => {
    const script = updateScript(table, [
      { key: ["1"], original: {}, changes: { name: { text: "$sonicdb$" } } },
    ]);
    expect(script.startsWith("DO $sonicdb1$\n")).toBe(true);
    expect(script.endsWith("\n$sonicdb1$;\n")).toBe(true);
  });
  it("leaves out a row with no changes and refuses a column it may not write", () => {
    expect(updateScript(table, [{ key: ["1"], original: {}, changes: {} }])).toBe("");
    expect(() =>
      updateScript(table, [
        { key: ["1"], original: {}, changes: { doubled: { text: "4" } } },
      ]),
    ).toThrow("doubled cannot be edited.");
  });
});
```

Run: `npx vitest run tests/table-edits.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement** `src/queries/tableEdits.ts`:

```ts
import { quoteIdentifier } from "../metadata/tableData";
import type { RelationColumn, RelationInfo } from "../metadata/types";

/**
 * The data editor's model, free of Vue and of IPC: which columns a relation
 * lets a user write, and the one statement a submission becomes. A
 * submission is a single PL/pgSQL `DO` block, which PostgreSQL runs
 * atomically outside a transaction, and in which each row is checked to have
 * matched exactly one row before the next one runs.
 */
export type CellValue = { text: string } | null;
export interface EditableTable {
  from: string;
  key: string[];
  editable: Set<string>;
  columns: Map<string, RelationColumn>;
}
export interface PendingRow {
  key: string[];
  original: Record<string, string | null>;
  changes: Record<string, CellValue>;
}
export type Editability =
  | { editable: true; table: EditableTable }
  | { editable: false; reason: string };

export const EDIT_SAVEPOINT = "sonicdb_edit";
export const RECOVER_SAVEPOINT = `ROLLBACK TO SAVEPOINT ${EDIT_SAVEPOINT};\nRELEASE SAVEPOINT ${EDIT_SAVEPOINT};\n`;
const NO_KEY =
  "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.";
const VIEW = "Views are read-only here.";

export function editability(from: string, info: RelationInfo): Editability {
  if (info.view) return { editable: false, reason: VIEW };
  if (!info.rowKey) return { editable: false, reason: NO_KEY };
  const columns = new Map(info.columns.map((column) => [column.name, column]));
  const editable = new Set(
    info.columns
      .filter((column) => !column.generated && !column.identityAlways)
      .map((column) => column.name),
  );
  return {
    editable: true,
    table: { from, key: info.rowKey.columns, editable, columns },
  };
}

/**
 * An escape string, so the value means the same whatever
 * `standard_conforming_strings` says, and no cast: an unknown-typed literal
 * takes the column's type by PostgreSQL's own assignment and comparison
 * rules, which also keeps a `varchar(n)` overflow an error rather than the
 * silent truncation an explicit cast would make.
 */
export function literal(value: CellValue): string {
  if (value === null) return "NULL";
  return `E'${value.text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** How a row is named in a message: `id = 5`, `a = 1, b = x`. */
export function keyText(key: string[], columns: string[] = []): string {
  return key
    .map((value, index) => `${columns[index] ?? `key ${index + 1}`} = ${value.length > 64 ? `${value.slice(0, 64)}…` : value}`)
    .join(", ");
}

function where(table: EditableTable, key: string[]): string {
  return table.key
    .map(
      (column, index) =>
        `${quoteIdentifier("postgresql", column)} = ${literal({ text: key[index]! })}`,
    )
    .join(" AND ");
}

/** One statement, then the check that it touched exactly one row. */
export function checked(statement: string, described: string): string {
  return [
    `  ${statement};`,
    "  GET DIAGNOSTICS affected = ROW_COUNT;",
    "  IF affected <> 1 THEN",
    `    RAISE EXCEPTION USING MESSAGE = ${literal({ text: `${described} matched ` })} || affected || ${literal({ text: " rows, so nothing was saved." })};`,
    "  END IF;",
  ].join("\n");
}

function updateStatements(table: EditableTable, rows: PendingRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const names = Object.keys(row.changes);
    if (!names.length) continue;
    for (const name of names)
      if (!table.editable.has(name)) throw new Error(`${name} cannot be edited.`);
    const set = names
      .map(
        (name) =>
          `${quoteIdentifier("postgresql", name)} = ${literal(row.changes[name]!)}`,
      )
      .join(", ");
    out.push(
      checked(
        `UPDATE ${table.from} SET ${set} WHERE ${where(table, row.key)}`,
        `The row with ${keyText(row.key, table.key)}`,
      ),
    );
  }
  return out;
}

/** The block around the statements, with a dollar tag no value contains. */
export function block(statements: string[]): string {
  if (!statements.length) return "";
  const body = [
    "DECLARE",
    "  affected bigint;",
    "BEGIN",
    ...statements,
    "END",
  ].join("\n");
  let tag = "$sonicdb$";
  for (let n = 1; body.includes(tag); n++) tag = `$sonicdb${n}$`;
  return `DO ${tag}\n${body}\n${tag};\n`;
}

export function updateScript(table: EditableTable, rows: PendingRow[]): string {
  return block(updateStatements(table, rows));
}

/** Inside the user's own transaction: a failure must not end it. */
export function wrapInSavepoint(script: string): string {
  return `SAVEPOINT ${EDIT_SAVEPOINT};\n${script}RELEASE SAVEPOINT ${EDIT_SAVEPOINT};\n`;
}
```

Note the fixture's message: `keyText(["9007199254740993"], ["id"])` → `id = 9007199254740993`, so the described text is `The row with id = 9007199254740993` — matching the fixture. If a detail of the fixture and the code disagree, the fixture is the specification; fix the code.

- [ ] **Step 4: Run** `npx vitest run tests/table-edits.test.ts` → PASS.

### Task 2.2: Live proof that the scripts do what they say

**Files:**
- Modify: `src-tauri/src/queries/postgres/live_tests.rs`

**Interfaces:**
- Consumes: the three fixtures of Task 2.1 via `include_str!("../../../../tests/fixtures/edits/<name>.sql")`.

- [ ] **Step 1: Write the live test** (uses the file's own `session()`, `control()`, `succeeds()`):

```rust
const UPDATE: &str = include_str!("../../../../tests/fixtures/edits/update.sql");
const UPDATE_SAVEPOINT: &str = include_str!("../../../../tests/fixtures/edits/update-savepoint.sql");
const RECOVER: &str = include_str!("../../../../tests/fixtures/edits/recover-savepoint.sql");
const EDIT_TABLE: &str = "DROP SCHEMA IF EXISTS edit_live CASCADE; CREATE SCHEMA edit_live; \
CREATE TABLE edit_live.accounts (id bigint PRIMARY KEY, name varchar(40) NOT NULL, note text); \
INSERT INTO edit_live.accounts VALUES (9007199254740993, 'x', 'y'), (2, 'b', NULL)";
const CHECK_EDITED: &str = "DO $$ BEGIN \
IF (SELECT name FROM edit_live.accounts WHERE id = 9007199254740993) \
  <> E'O''Brien \\\\ \u{1F600}\\nline two' THEN RAISE EXCEPTION 'name'; END IF; \
IF (SELECT note FROM edit_live.accounts WHERE id = 9007199254740993) IS NOT NULL THEN RAISE EXCEPTION 'note'; END IF; \
IF (SELECT name FROM edit_live.accounts WHERE id = 2) <> '' THEN RAISE EXCEPTION 'empty'; END IF; END $$";

#[tokio::test]
#[ignore = "requires disposable PostgreSQL SONICDB_TEST_PG_PORT"]
async fn live_postgres_edit_scripts_save_exactly_or_nothing() {
    let mut session = session().await;
    // Outside a transaction: the block saves every row exactly.
    succeeds(&mut session, EDIT_TABLE).await;
    succeeds(&mut session, UPDATE).await;
    succeeds(&mut session, CHECK_EDITED).await;

    // A row deleted underneath: nothing is saved, and the message names it.
    succeeds(&mut session, EDIT_TABLE).await;
    succeeds(&mut session, "DELETE FROM edit_live.accounts WHERE id = 2").await;
    let failed = session.execute(UPDATE, control()).await;
    assert_eq!(failed.status, QueryStatus::Failed, "{failed:?}");
    assert!(failed.message.contains("The row with id = 2 matched 0 rows, so nothing was saved."), "{failed:?}");
    succeeds(&mut session, "DO $$ BEGIN IF (SELECT name FROM edit_live.accounts WHERE id = 9007199254740993) <> 'x' THEN RAISE EXCEPTION 'partly saved'; END IF; END $$").await;

    // Inside the user's transaction: saved by a savepoint, transaction still open.
    let control = control();
    succeeds(&mut session, EDIT_TABLE).await;
    assert_eq!(session.execute("BEGIN", control.clone()).await.status, QueryStatus::Completed);
    assert_eq!(session.execute(UPDATE_SAVEPOINT, control.clone()).await.status, QueryStatus::Completed);
    assert_eq!(control.state.lock().unwrap().transaction, Transaction::Active);
    succeeds(&mut session, CHECK_EDITED).await;
    // A failure inside it leaves the transaction failed until the recovery runs, then usable.
    assert_eq!(session.execute("DELETE FROM edit_live.accounts WHERE id = 2", control.clone()).await.status, QueryStatus::Completed);
    assert_eq!(session.execute(UPDATE_SAVEPOINT, control.clone()).await.status, QueryStatus::Failed);
    assert_eq!(control.state.lock().unwrap().transaction, Transaction::Failed);
    assert_eq!(session.execute(RECOVER, control.clone()).await.status, QueryStatus::Completed);
    assert_eq!(control.state.lock().unwrap().transaction, Transaction::Active);
    assert_eq!(session.execute("ROLLBACK", control.clone()).await.status, QueryStatus::Completed);

    // A value longer than varchar(40) is an error, not a silent truncation.
    succeeds(&mut session, EDIT_TABLE).await;
    let long = session.execute(&format!(
        "DO $sonicdb$ BEGIN UPDATE edit_live.accounts SET name = E'{}' WHERE id = E'2'; END $sonicdb$;",
        "x".repeat(41)
    ), control.clone()).await;
    assert_eq!(long.status, QueryStatus::Failed, "{long:?}");
}
```

- [ ] **Step 2: Run** `scripts/test-connections-live.sh live_postgres_edit` → PASS. If the `CHECK_EDITED` string's escaping is wrong, fix the test's literal, not the fixture: the fixture is what the TS unit test already pins.

### Task 2.3: Per-tab edit state — `useTableEdits.ts`

**Files:**
- Create: `src/queries/useTableEdits.ts`
- Create: `tests/use-table-edits.test.ts`

**Interfaces:**
- Consumes: `tableEdits.ts` (Task 2.1); `QueryOutcome`, `SessionSnapshot` from `src/queries/sessions.ts`; `CopyCell` and `resultApi.copyRange` signature from `src/queries/results.ts`; `RelationInfo`.
- Produces:

```ts
export interface TableEditsDeps {
  relation(profileId: string, nodeId: string): Promise<RelationInfo>;
  copyRange(resultId: string, set: number, rowStart: number, rowEnd: number,
    columnStart: number, columnEnd: number): Promise<CopyCell[][]>;
  /** Submit SQL on the tab's own session; resolves when it finished. */
  run(id: string, sql: string): Promise<void>;
  /** What the last submission on the tab returned, and the session state. */
  session(id: string): { outcome: QueryOutcome | null; snapshot: SessionSnapshot | null };
  /** Read the page on screen again. */
  reloadPage(id: string): Promise<void>;
}
export interface TabEdits {
  state: "loading" | "editable" | "readonly";
  reason: string;
  table: EditableTable | null;
  /** Pending rows by their index on the page on screen. */
  rows: Record<number, PendingRow>;
  /** Pending rows the page on screen no longer shows; still submitted. */
  elsewhere: PendingRow[];
  error: string;
  submitting: boolean;
}
export function useTableEdits(deps: TableEditsDeps): {
  tabs: Record<string, TabEdits>;
  load(id: string, profileId: string, nodeId: string, from: string): Promise<void>;
  /** Mark a tab read-only without reading the catalog (ClickHouse). */
  readonly(id: string, reason: string): void;
  editable(id: string, column: string): boolean;
  value(id: string, row: number, column: string): CellValue | undefined;
  begin(id: string, resultId: string, row: number, columns: string[]): Promise<PendingRow | null>;
  set(id: string, row: number, column: string, value: CellValue): void;
  revertCell(id: string, row: number, column: string): void;
  revertAll(id: string): void;
  count(id: string): number;
  script(id: string): string;
  submit(id: string): Promise<boolean>;
  relocate(id: string, resultId: string, rowCount: number, columns: string[]): Promise<void>;
  forget(id: string): void;
};
```

Semantics (each is a test below):
- `load` sets `state: "loading"`, then `editable`/`readonly` from `editability`; a failed read is `readonly` with the reason `Could not read the table's keys: <error>`.
- `begin` returns the existing pending row for `row`, else reads the whole row exactly with one `copyRange(resultId, 0, row, row + 1, 0, columns.length)` and creates `{ key, original, changes: {} }`. It returns null when the tab is not editable.
- `set` with a value equal to the original (same text, or both NULL) removes that change; a row with no changes left is dropped.
- `count` = number of changed cells across `rows` and `elsewhere`.
- `script` = `updateScript` of all pending rows, wrapped in a savepoint when `session(id).snapshot?.transaction === "active"`.
- `submit`:
  1. no changes → `true`;
  2. transaction `failed` → `error = "This session's transaction has failed. Roll it back before submitting changes."`, return `false`, nothing run;
  3. `run(id, script)`; if `session(id).outcome?.status === "completed"` → clear rows and `elsewhere`, `error = ""`, `reloadPage(id)`, return `true`;
  4. otherwise `error = outcome?.message ?? "The changes could not be saved."`; if the script was wrapped, `run(id, RECOVER_SAVEPOINT)`; then `reloadPage(id)`; keep every pending row; return `false`.
  `submitting` is true for the whole duration.
- `relocate` reads each key column of the new page with one `copyRange(resultId, 0, 0, rowCount, c, c + 1)` per key column (skipped when nothing is pending or `rowCount === 0`), then rebuilds `rows` by key; pending rows not found go to `elsewhere`. A key column missing from `columns` → every pending row goes to `elsewhere`.
- `forget` deletes the tab's entry.

- [ ] **Step 1: Write the failing tests** in `tests/use-table-edits.test.ts`, with a fake `deps` whose `copyRange` answers from an in-memory page `string[][]` and whose `run` records SQL and sets a configurable outcome:

```ts
import { describe, expect, it } from "vitest";
import { useTableEdits, type TableEditsDeps } from "../src/queries/useTableEdits";
import type { RelationInfo } from "../src/metadata/types";

const info: RelationInfo = {
  view: false,
  columns: ["id", "name", "note"].map((name) => ({
    name, dataType: "text", notNull: name === "id", hasDefault: false,
    generated: false, identityAlways: false,
  })),
  rowKey: { kind: "primary", name: "pk", columns: ["id"] },
  keys: [], foreignKeys: [], referencedBy: [], indexes: [],
};
const COLUMNS = ["id", "name", "note"];

function harness(page: (string | null)[][]) {
  const ran: string[] = [];
  let status: "completed" | "failed" = "completed";
  let transaction: "none" | "active" | "failed" = "none";
  let reloads = 0;
  const deps: TableEditsDeps = {
    relation: async () => info,
    copyRange: async (_r, _s, rowStart, rowEnd, columnStart, columnEnd) =>
      page.slice(rowStart, rowEnd).map((row) =>
        row.slice(columnStart, columnEnd).map((cell) => ({
          data: cell ?? "", isNull: cell === null, encoding: "utf8" as const,
        })),
      ),
    run: async (_id, sql) => { ran.push(sql); },
    session: () => ({
      outcome: { status, message: status === "failed" ? "The row with id = 2 matched 0 rows, so nothing was saved." : "Done" } as never,
      snapshot: { transaction } as never,
    }),
    reloadPage: async () => { reloads++; },
  };
  const edits = useTableEdits(deps);
  return {
    edits, ran, page,
    fail: () => { status = "failed"; },
    inTransaction: (value: typeof transaction) => { transaction = value; },
    reloads: () => reloads,
  };
}

describe("useTableEdits", () => {
  it("keeps a change only while it differs from the exact original", async () => {
    const h = harness([["1", "a", null], ["2", "b", "x"]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    expect(h.edits.count("t")).toBe(1);
    h.edits.set("t", 1, "name", { text: "b" });
    expect(h.edits.count("t")).toBe(0);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "note", null);
    expect(h.edits.count("t")).toBe(0);
  });

  it("submits one script, clears on success and reads the page again", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    expect(await h.edits.submit("t")).toBe(true);
    expect(h.ran).toHaveLength(1);
    expect(h.ran[0]).toContain(`UPDATE "public"."accounts" SET "name" = E'A' WHERE "id" = E'1'`);
    expect(h.edits.count("t")).toBe(0);
    expect(h.reloads()).toBe(1);
  });

  it("keeps every change and says why when the server refuses them", async () => {
    const h = harness([["1", "a", null], ["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    for (const row of [0, 1]) {
      await h.edits.begin("t", "r", row, COLUMNS);
      h.edits.set("t", row, "name", { text: `new ${row}` });
    }
    h.fail();
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.edits.count("t")).toBe(2);
    expect(h.edits.tabs.t!.error).toBe("The row with id = 2 matched 0 rows, so nothing was saved.");
    expect(h.reloads()).toBe(1);
  });

  it("uses a savepoint in the user's transaction and recovers it on failure", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    h.inTransaction("active");
    h.fail();
    await h.edits.submit("t");
    expect(h.ran[0]!.startsWith("SAVEPOINT sonicdb_edit;\n")).toBe(true);
    expect(h.ran[1]).toBe("ROLLBACK TO SAVEPOINT sonicdb_edit;\nRELEASE SAVEPOINT sonicdb_edit;\n");
  });

  it("refuses to submit in a failed transaction without running anything", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    h.inTransaction("failed");
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.ran).toEqual([]);
    expect(h.edits.tabs.t!.error).toBe(
      "This session's transaction has failed. Roll it back before submitting changes.",
    );
  });

  it("finds pending rows by key after the page comes back in another order", async () => {
    const h = harness([["1", "a", null], ["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    h.page.splice(0, 2, ["2", "b", null], ["3", "c", null]);
    await h.edits.relocate("t", "r2", 2, COLUMNS);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "B" });
    expect(h.edits.value("t", 1, "name")).toBeUndefined();
    h.page.splice(0, 2, ["3", "c", null]);
    await h.edits.relocate("t", "r3", 1, COLUMNS);
    expect(h.edits.tabs.t!.elsewhere).toHaveLength(1);
    expect(h.edits.count("t")).toBe(1);
  });

  it("says a table without a key is read-only and edits nothing", async () => {
    const h = harness([["1", "a", null]], { ...info, rowKey: null });
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    expect(h.edits.tabs.t!.state).toBe("readonly");
    expect(h.edits.tabs.t!.reason).toBe(
      "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.",
    );
    expect(await h.edits.begin("t", "r", 0, COLUMNS)).toBeNull();
    expect(h.edits.editable("t", "name")).toBe(false);
  });

  it("marks a tab read-only with a reason of its own, without reading the catalog", async () => {
    const h = harness([["1", "a", null]]);
    h.edits.readonly("t", "ClickHouse tables are read-only here.");
    expect(h.edits.tabs.t).toMatchObject({
      state: "readonly",
      reason: "ClickHouse tables are read-only here.",
    });
  });
});
```

The harness takes the relation as a second parameter: change its signature to `function harness(page: (string | null)[][], relationInfo: RelationInfo = info)` and its `relation` dependency to `relation: async () => relationInfo`.

Run: `npx vitest run tests/use-table-edits.test.ts` → FAIL (module not found).

- [ ] **Step 2: Implement** `src/queries/useTableEdits.ts` to the semantics above. Use `reactive<Record<string, TabEdits>>({})` for `tabs`. Row identity for relocation is `JSON.stringify(key)`. Import `errorText` from `../connections/errors` for the load-failure reason. Keep the file under ~200 lines; no Vue imports beyond `reactive`.

- [ ] **Step 3: Run** `npx vitest run tests/use-table-edits.test.ts` → PASS.

- [ ] **Step 4: Mutation check.** Make `relocate` keep rows by index (skip the key lookup) — the reorder test must fail. Make `submit` skip `RECOVER_SAVEPOINT` — the savepoint test must fail. Restore; record.

### Task 2.4: The table browser knows its relation and can reload

**Files:**
- Modify: `src/metadata/tableData.ts` (`TableSource.nodeId`)
- Modify: `src/queries/useTableBrowser.ts` (`onOpened`, `reloadPage`)
- Test: `tests/use-table-browser.test.ts`, `tests/table-data.test.ts`

**Interfaces:**
- Produces: `TableSource.nodeId: string` (the tree node id the tab was opened from); `TableBrowserOptions.onOpened?: (id: string, source: TableSource, profile: ConnectionProfile) => void`; `useTableBrowser(...).reloadPage(id: string): Promise<void>` — re-runs `runPage(id, page.size, page.offset)` for that tab's page whether or not it is in front (no-op without a page).

- [ ] **Step 1: Failing tests.** In `tests/table-data.test.ts` assert `tableSource(profile, node).nodeId === node.id`. In `tests/use-table-browser.test.ts` add: opening a table calls `onOpened` once with the new tab id, the source and the profile; `reloadPage(id)` re-runs the page's statement exactly (same `LIMIT`/`OFFSET`, same `WHERE`/`ORDER BY`) and leaves `page.total` as it was. Follow the fakes already in that file.
- [ ] **Step 2: Run** `npx vitest run tests/table-data.test.ts tests/use-table-browser.test.ts` → FAIL.
- [ ] **Step 3: Implement.** In `tableSource` add `nodeId: node.id,`. In `openTableRows`, after `sessions.select(...)`: `options.onOpened?.(id, source, request.profile);`. Add to the returned object:

```ts
    /** Read the page a tab holds again, e.g. after its rows were edited. */
    reloadPage: (id: string) => {
      const page = pages[id];
      return page ? runPage(id, page.size, page.offset) : Promise.resolve();
    },
```

(`runPage` rewrites the same statement, so `page.total` is kept: `execute(id, true)` does not reset it.)
- [ ] **Step 4: Run** the two test files → PASS.

### Task 2.5: The grid edits, the bar submits

**Files:**
- Modify: `src/components/ResultGrid.vue`
- Create: `src/components/EditBar.vue`
- Modify: `src/components/ValueInspector.vue`
- Modify: `src/components/ResultOutput.vue`
- Modify: `src/style.css`

**Interfaces:**
- Consumes: `useTableEdits` (Task 2.3) through a `GridEdits` adapter built in `App.vue` (Task 2.6).
- Produces (exported from `src/queries/useTableEdits.ts` so both components import one type):

```ts
/** What the grid and the bar need of the active tab's edits. */
export interface GridEdits {
  state: TabEdits["state"];
  reason: string;
  error: string;
  submitting: boolean;
  count: number;
  editable(column: string): boolean;
  value(row: number, column: string): CellValue | undefined;
  /** Read the row exactly and return the original text of `column` (null = NULL). */
  begin(row: number, column: string): Promise<string | null | undefined>;
  set(row: number, column: string, value: CellValue): void;
  revertCell(row: number, column: string): void;
  revertAll(): void;
  submit(): Promise<boolean>;
  script(): string;
}
```

Behaviour of `ResultGrid` when the new optional prop `edits: GridEdits | null` is set and `edits.state === "editable"`:
- **Start editing** the focused cell of an editable column on double-click, Enter, F2, or a printable key without ⌘/Ctrl/⌥ (the key replaces the value). Starting calls `edits.begin(row, column)` and opens the editor with, in order of preference, the pending text, the original text, or `""` for NULL.
- **Multi-line or long values** (the start text contains `\n` or is longer than 1,000 characters) open the value inspector in edit mode instead of the inline editor.
- **Inline editor**: an `<input class="cell-editor" aria-label="Edit <column>">` absolutely positioned over the cell (same `left`/`top`/`width`/`height` as the cell), `autocapitalize="off" autocorrect="off" spellcheck="false"`. Enter → `set` and close; Tab / ⇧Tab → `set`, close, focus the next / previous editable column in the row and open it; Escape → close without `set`; blur → `set` and close. `set` is called with `{ text: input.value }` — an empty input is `''`, never NULL.
- **Tints**: a cell whose `edits.value(row, name) !== undefined` gets class `cell-changed` and shows the pending value (`NULL` in the null style for `null`).
- **Menu**: when editable, the cell menu gains, above *Copy*, `Set NULL` (disabled for a `notNull` column is **not** done — the server's error is the answer, per the Review Focus) and `Revert` (only when the cell is changed), separated from the copy items.
- The row numbers, sorting and copying behave as before; copying a changed cell copies the retained (original) value — say so in a comment.

`EditBar.vue` (props: `edits: GridEdits`; no emits): renders above the grid, inside ResultOutput, only on a page tab:
- `state === "loading"` → nothing;
- `readonly` → `<p class="edit-readonly" role="note">{{ reason }}</p>`;
- `editable` with `count === 0` and no error → nothing;
- otherwise a `role="group" aria-label="Pending changes"` bar: `{{ count }} change(s)`, buttons `Submit` (title `Submit changes (⌘Enter)`, disabled while `submitting`), `Revert` (`revertAll`), `Preview SQL` (opens a `<dialog aria-label="Pending changes as SQL">` with the `script()` in a `<pre>` and a `Copy` and `Close` button), and the error in `<p role="alert">` when set.

`ValueInspector.vue` gains optional props `editable: boolean` and `pending: CellValue | undefined`, and emits `apply: [value: CellValue]`. When editable it shows a `<textarea aria-label="Edit value">` prefilled with the pending text, else the exact value it already loads, plus `Apply` (emits `{ text }`) and `Set NULL` (emits `null`) buttons.

- [ ] **Step 1: Implement `EditBar.vue`** and mount it in `ResultOutput.vue` between the `ClauseBar` and the find bar: `<EditBar v-if="page && edits" :edits="edits" />`, with a new optional prop `edits: GridEdits | null` on `ResultOutput`, forwarded to the grid only for `setIndex === 0`.
- [ ] **Step 2: Implement the grid editing** described above. Keep the editor logic in a small block of `ResultGrid.vue` (`editing = ref<{ row: number; column: number; text: string } | null>(null)`); positioning uses the same `offsets`/`widths`/`ROW_HEIGHT` arithmetic the cells use. Style `.cell-changed { background: #2a4a7a55; }`, `.cell-editor { position: absolute; z-index: 2; box-sizing: border-box; }`, `.edit-readonly`, and the bar in `src/style.css`.
- [ ] **Step 3: Type-check** `npm run build` → PASS.

### Task 2.6: Wiring, guards, ⌘Enter, WebKit, tracker, commit

**Files:**
- Modify: `src/App.vue`, `src/platform/useAppLifecycle.ts`
- Create: `tests/ui/data-editing.spec.ts`
- Modify: `docs/tasks/M2.md`

**Interfaces:**
- Consumes: everything above.
- Produces: `LifecycleOptions.submitEdits?: (target: HTMLElement | null) => boolean` — asked on ⌘Enter; returns true when it handled the shortcut.

- [ ] **Step 1: Wire it in `App.vue`.**
  - `const edits = useTableEdits({ relation: metadataApi.relation, copyRange: resultApi.copyRange, run: (id, sql) => sessions.run(id, sql), session: (id) => sessions.get(id), reloadPage })` where `reloadPage` comes from `useTableBrowser` (declare `useTableBrowser` first).
  - `useTableBrowser({ …, onOpened: (id, source, profile) => profile.engine === "postgresql" ? void edits.load(id, profile.id, source.nodeId, source.from) : edits.readonly(id, "ClickHouse tables are read-only here.") })`. The `runQuery` handed to `useTableBrowser` stays the unguarded one: `reloadPage` goes through it and must never ask about pending changes.
  - After every page landing, relocate: `watch(() => session.value.outcome?.result?.resultId, …)` for the active tab when `activePage` is set and `edits.count(id) > 0` → `edits.relocate(id, resultId, rowCount, columnNames)`.
  - Build the `GridEdits` adapter for `activeId` as a `computed`, pass it as `:edits` to `ResultOutput` only when `activePage` is non-null.
  - `closeTab` calls `edits.forget(id)`.
- [ ] **Step 2: Guards.** Add one `<dialog ref="pendingDialog" aria-label="Unsaved changes">` to `App.vue`: text `You have {{ n }} unsaved change(s) in {{ title }}.`, buttons `Submit`, `Discard`, `Cancel`. `async function guarded(action: () => Promise<void> | void)` shows it when `edits.count(activeId) > 0`: Submit → `await edits.submit(id)` and run the action only when it returned true; Discard → `edits.revertAll(id)` then the action; Cancel → nothing. Wrap the handlers bound to `@goto`, `@resize`, `@count`, `@sort`, `@filter`, `@order`, `@database` (the `QueryControls` database choice) and `runFromKeyboard` when the active tab has a page. For closing, `needsProtection: (id) => sessions.needsProtection(id) || edits.count(id) > 0`, and the close dialog's tab text gains ` Unsaved changes to its table will be lost.` when `edits.count(id) > 0`.
- [ ] **Step 3: ⌘Enter in the grid.** In `useAppLifecycle.ts`'s `shortcuts`, directly after the `run`/`runAll` input-field early return:

```ts
    if (shortcut === "run" && options.submitEdits?.(target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
```

In `App.vue`: `submitEdits: (target) => !!target?.closest(".grid-scroll") && edits.count(activeId.value) > 0 && (void edits.submit(activeId.value), true)`. The inline editor is an `<input>`, which the lifecycle ignores for `run`; its own keydown handles ⌘Enter as *set, close, submit*. Add a unit test in `tests/shortcuts.test.ts` if that file tests `shortcuts` routing; otherwise the WebKit test below covers it.
- [ ] **Step 4: WebKit test** `tests/ui/data-editing.spec.ts`. Start from `tests/ui/table-pager.spec.ts`'s mock and extend it:
  - `metadata_relation` → the `accounts`-like `RelationInfo` of Task 2.1 (keyed by `id`), recording calls;
  - the page has three columns `id | name | note` and rows `1 a NULL`, `2 b x`; `result_viewport` and `result_copy_range` answer from that table;
  - `execute_query` records SQL; a statement starting with `DO ` or `SAVEPOINT` "succeeds" by applying nothing and returning `completed`, unless `window.__failNext` is set, then it returns `status: "failed"`, `message: "The row with id = 2 matched 0 rows, so nothing was saved."`.

  Tests:
  1. *double-click, type, Enter tints the cell; ⌘Enter in the grid submits one DO block and re-reads the page* — assert the recorded statements are `[page, DO…, page]`, the DO contains `SET "name" = E'Ann' WHERE "id" = E'1'`, and the tint is gone.
  2. *typing a letter on a focused cell starts editing with that letter*.
  3. *Set NULL and Revert from the cell menu* — the DO contains `"note" = NULL`; after Revert the bar disappears.
  4. *a refused submission keeps the change and shows the reason* — `__failNext`; the alert text; the cell still tinted.
  5. *paging with a pending change asks first* — Cancel keeps the page; Discard pages and drops the tint; Submit submits then pages.
  6. *a table without a key says so and does not edit* — `rowKey: null`; the note text; double-click opens nothing.
  7. *⌘Enter in the editor still runs the statement, not the edits*.
  8. *Preview SQL shows exactly what Submit would run*.

  Run: `npx playwright test tests/ui/data-editing.spec.ts` → PASS.
- [ ] **Step 5: Mutation check.** Point `submitEdits` at nothing (always false) — test 1 must fail; drop the guard around `@goto` — test 5 must fail. Restore; record.
- [ ] **Step 6: Tracker, verify, commit.** Add `## Editing a table's cells, 2026-09-25` (or the actual date) to `docs/tasks/M2.md`: the design in the tracker's prose style including the four deviations; `### Evidence` (counts, the live test, mutations, fixtures shared by both sides); `### Open` (not driven in the built application; rows cannot be added or deleted yet; a pending edit on a tab whose SQL the user then edits is kept but not shown; `plpgsql` required).

Run: `npm run check:all && npm run format:check && scripts/test-connections-live.sh live_postgres_edit`
Expected: PASS.

```bash
git add src src-tauri tests docs/tasks/M2.md
git commit -m "feat: a table opened from the tree edits its cells and submits them in one checked block"
```

---

# Phase 3 — Adding, deleting and duplicating rows (slice 3)

### Task 3.1: Insert and delete in the pure model

**Files:**
- Modify: `src/queries/tableEdits.ts`, `tests/table-edits.test.ts`
- Create: `tests/fixtures/edits/rows.sql`

**Interfaces:**
- Produces:

```ts
/** A row to insert: a value per column that was given one; the rest are DEFAULT. */
export interface PendingInsert { id: number; values: Record<string, CellValue> }
export interface EditBatch {
  updates: PendingRow[];
  /** Rows to delete, by key. */
  deletes: PendingRow[];
  inserts: PendingInsert[];
}
export function batchScript(table: EditableTable, batch: EditBatch): string;
```

`updateScript(table, rows)` stays and becomes `batchScript(table, { updates: rows, deletes: [], inserts: [] })`. Statement order in the block: every `DELETE`, then every `UPDATE`, then every `INSERT` (a deleted unique value is free for an update or an insert in the same submission). A deleted row's pending updates are dropped. `INSERT` lists every column of the relation that is not generated and not identity-always, in the relation's column order: `INSERT INTO t ("id", "name", "note") VALUES (E'3', E'c', DEFAULT)`; a column the row gave no value is `DEFAULT`. Delete: `DELETE FROM t WHERE <key>` checked as *The row with id = 2*; insert checked as *New row 1* (1-based among the inserts).

- [ ] **Step 1: Write `tests/fixtures/edits/rows.sql`** by hand for: delete `id = 2`; update `id = 1` `name → 'A'`; insert `{ id: '3', name: 'c' }` (note DEFAULT). Format exactly like `update.sql` (one `checked` block per statement, two-space indent).
- [ ] **Step 2: Failing tests**: `batchScript` equals the fixture; a row both deleted and updated produces only the DELETE; an insert with no values at all is `INSERT INTO t DEFAULT VALUES`; generated and identity-always columns never appear in an INSERT column list.
- [ ] **Step 3: Implement**, reusing `checked`, `where`, `literal` and `block`. Run `npx vitest run tests/table-edits.test.ts` → PASS.
- [ ] **Step 4: Live.** Add to `live_postgres_edit_scripts_save_exactly_or_nothing` (or a sibling test) a run of `rows.sql` against the `EDIT_TABLE` fixture, checking row 2 is gone, row 1 renamed and row 3 present with `note IS NULL`; then re-run it and assert `Failed` with `The row with id = 2 matched 0 rows` and that row 3 was not inserted twice. Run `scripts/test-connections-live.sh live_postgres_edit` → PASS.

### Task 3.2: Rows in the state and the grid

**Files:**
- Modify: `src/queries/useTableEdits.ts`, `tests/use-table-edits.test.ts`
- Modify: `src/components/ResultGrid.vue`, `src/components/EditBar.vue`, `src/style.css`
- Modify: `tests/ui/data-editing.spec.ts`

**Interfaces:**
- Produces on `useTableEdits`: `addRow(id): number` (returns the insert's id), `duplicateRow(id, resultId, row, columns): Promise<number | null>`, `setNew(id, insertId, column, value)`, `deleteRows(id, resultId, rows: number[], columns): Promise<void>`, `restoreRow(id, row)`, `inserts(id): PendingInsert[]`, `deleted(id, row): boolean`; `count` includes inserts and deletes; `script` uses `batchScript`. On `GridEdits`: `inserts: PendingInsert[]`, `deleted(row): boolean`, `addRow()`, `duplicate(row)`, `deleteRows(rows)`, `restoreRow(row)`, `setNew(insertId, column, value)`.

Rules: `duplicateRow` copies the exact original of every editable column **except** the row-key columns whose `hasDefault` is true (they stay `DEFAULT`, so a serial or identity key does not collide). Deleting an inserted row removes the insert. `relocate` carries deletes like updates.

- [ ] **Step 1: Failing unit tests** for each rule above, then implement, then PASS.
- [ ] **Step 2: Grid.** Inserted rows are drawn after the page's rows: the grid's row count becomes `rowCount + inserts.length`; a row `r >= rowCount` renders from `inserts[r - rowCount]` (`<default>` in the muted null style for a column with no value), its row label is `+`, it is always tinted `row-new`, and editing its cells calls `setNew`. Deleted rows get `row-deleted` (strike-through, muted). Keys while the grid has focus and the tab is editable: ⌘N add row (select its first editable cell and start editing), ⌘D duplicate the focused row, ⌘⌫ delete the selected rows (a second ⌘⌫ on a deleted row restores it). Row menu (right-click on a row number) gains `Add Row`, `Duplicate Row`, `Delete Row(s)` / `Restore Row`. `EditBar` shows e.g. `1 update · 1 insert · 1 delete`.
- [ ] **Step 3: WebKit** tests in `data-editing.spec.ts`: ⌘N, type into the new row, Submit → the DO contains the `INSERT … DEFAULT`; ⌘⌫ strikes the row and Submit contains the `DELETE`; duplicate a row leaves the key `DEFAULT` when the mock's `id` has `hasDefault: true`. Run → PASS.
- [ ] **Step 4: Mutation check**: order INSERT before DELETE in `batchScript` — the fixture test fails; restore.
- [ ] **Step 5: Tracker, verify, commit.** `## Adding, deleting and duplicating rows, <date>` with Evidence/Open; `npm run check:all && npm run format:check && scripts/test-connections-live.sh live_postgres_edit`; commit `feat: a table's rows are added, duplicated and deleted in the same checked block`.

---

# Phase 4 — Foreign-key navigation (slice 4)

### Task 4.1: Filters for a referenced and a referencing row

**Files:**
- Create: `src/queries/references.ts`, `tests/references.test.ts`

**Interfaces:**
- Consumes: `RelationInfo`, `literal` (Task 2.1), `quoteIdentifier`.
- Produces:

```ts
export interface RowTarget {
  namespace: string;
  relation: string;
  /** The `WHERE` text the pager is opened with. */
  filter: string;
  /** Menu label. */
  label: string;
}
/** Where a foreign-key cell points, or null when any part of it is NULL. */
export function referencedRow(info: RelationInfo, column: string,
  row: Record<string, string | null>): RowTarget | null;
/** Every foreign key elsewhere that points at this row. */
export function referencingRows(info: RelationInfo,
  row: Record<string, string | null>): RowTarget[];
```

`referencedRow` finds the first foreign key whose `columns` include `column`; the filter pairs `targetColumns[i]` with `row[columns[i]]`: `"id" = E'42'` joined by ` AND `; label `Go to public.users`. `referencingRows` maps each `referencedBy` entry: the filter pairs the entry's `columns[i]` with `row[targetColumns[i]]`; label `public.orders (user_id)`; entries whose values include NULL are left out.

- [ ] **Step 1: Failing tests**: a single-column FK; a composite FK (`"a" = E'1' AND "b" = E'x'`); a NULL part → null; a value with a quote is escaped; two referencing keys give two targets in catalog order.
- [ ] **Step 2: Implement; run** `npx vitest run tests/references.test.ts` → PASS.

### Task 4.2: Open the target from the grid

**Files:**
- Modify: `src/queries/useTableBrowser.ts` (`openTableRows(request, filter?)`), `tests/use-table-browser.test.ts`
- Modify: `src/queries/useTableEdits.ts` (keep the loaded `RelationInfo` on the tab as `info`, exposed on `GridEdits` as `info`)
- Modify: `src/components/ResultGrid.vue`, `src/App.vue`
- Modify: `tests/ui/data-editing.spec.ts` (or create `tests/ui/references.spec.ts`)

**Interfaces:**
- Consumes: Task 4.1; `relationId` from `src/metadata/tree.ts`; `parseRelationId` from `src/metadata/tableData.ts`.
- Produces: `openTableRows(request: { profile; node }, filter?: string)` — with a filter, the new page starts with `page.filter = filter` so the first statement already carries the `WHERE`.

- [ ] **Step 1: Failing browser test**: `openTableRows(request, `"id" = E'42'`)` runs `SELECT * FROM "public"."users" WHERE "id" = E'42' LIMIT 500` first and the clause box shows the filter. Implement: in `openTableRows`, after `newPage(source)`, `if (filter) { page.filter = filter; page.sql = pageSql(page); }` and open the tab with `page.sql`. PASS.
- [ ] **Step 2: Grid.** On a page tab whose `RelationInfo` is loaded (editable or not — a view has no foreign keys, a table without a key still has them): the cell menu gains `Go to Referenced Row  ⌘B` for a foreign-key column (disabled when `referencedRow` is null), and the row menu gains a `Referencing Rows` section with one item per `referencingRows` target. Both read the focused row exactly with one `copyRange` of the whole row. A foreign-key column header shows a small `↗` after its type (`aria-label="Foreign key to public.users"`). ⌘B on a focused foreign-key cell does the same as the menu item. The grid emits `open-row: [target: RowTarget]`.
- [ ] **Step 3: App.** On `open-row`, build the node for the target in the tab's database — `database` from `parseRelationId(page.source.nodeId)` — as `{ id: relationId(database, target.namespace, target.relation), kind: "table", name: target.relation, detail: "", expandable: true }` and call `openTableRows({ profile, node }, target.filter)`.
- [ ] **Step 4: WebKit**: on `orders` (FK `user_id → public.users(id)`), right-click the `user_id` cell `42` → `Go to Referenced Row` → a new tab `public.users` whose first statement is `SELECT * FROM "public"."users" WHERE "id" = E'42' LIMIT 500` and whose WHERE box shows `"id" = E'42'`; ⌘B does the same; on `users`, the row menu lists `public.orders (user_id)` and opens `WHERE "user_id" = E'42'`; a NULL `user_id` disables the item. Run → PASS.
- [ ] **Step 5: Mutation check**: swap `columns`/`targetColumns` in `referencingRows` — the unit and WebKit tests fail; restore.
- [ ] **Step 6: Tracker, verify, commit.** `## Go to Referenced Row and Referencing Rows, <date>` with Evidence/Open (not driven in the built application; a target in a schema the role cannot read opens a tab that fails with the server's error; referencing keys capped at 200). `npm run check:all && npm run format:check`; commit `feat: a foreign-key value opens the row it references, and a row the rows that reference it`.

---

## After the last phase

Update the M2 paragraph in both ROADMAP files with one sentence per phase and a link to each tracker section, and record in `### Open` of the last section that the whole feature still needs a native run in the built application against the user's own server behind the VPN.
