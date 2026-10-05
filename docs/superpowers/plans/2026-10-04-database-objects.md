# Database Objects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Browse, search, inspect and prepare Create/Edit/Drop SQL for the approved PostgreSQL and ClickHouse object types in SonicDB.

**Architecture:** Extend the existing metadata subsystem with scoped object identities and focused engine adapters. Keep definitions and SQL generation in Rust, route prepared scripts to ordinary consoles, and retain the existing execution/safety path. Rebuild only the discardable metadata cache to store arbitrary tree nodes by parent and full identity.

**Tech Stack:** Rust, tokio-postgres, reqwest, rusqlite, Tauri 2, Vue 3, TypeScript, Vitest, Playwright WebKit and disposable Docker services. No new runtime dependency.

**Spec:** [Approved database object design](../specs/2026-10-04-database-objects-design.md).

## Global Constraints

- New text, tooltips, accessible labels, comments and tests use English.
- Retain existing caps, timeouts, TTL, connection limits and stale-response guards.
- Preserve existing ID encodings and reject malformed or inappropriate IDs before executing a catalog request.
- Catalog reads use the existing metadata connections and transport, never the editor's transaction.
- Definitions are fetched on demand and are not added to the metadata cache.
- Drop never adds CASCADE by default; Edit never performs an implicit DROP/CREATE sequence.
- The normal Run path retains read-only enforcement, destructive-query confirmation, transactions and cancellation.
- Live acceptance uses disposable PostgreSQL 16 and ClickHouse 26.3.
- No new runtime dependency, GUI property editor, ER diagram, schema diff, backup tool, new database engine, push or deployment is required.

## Review Focus

- A delayed definition/action reply after a profile edit or tree refresh must not open SQL against a different target; pin it in Task 7.
- Named, variadic and array routine arguments must select the exact overload independently of metadata search_path; pin it in Tasks 1, 3 and 4.
- A parent listing at its cap must still expose object groups and report actual object truncation; pin it in Tasks 2 and 3.
- A failed optional catalog group must remain visibly failed while tables and successful search scopes remain usable; pin it in Tasks 5 and 6.
- A constraint-owned index and an identity-owned sequence must not receive invalid independent lifecycle scripts; pin it in Tasks 4 and 8.

## Files and responsibility boundaries

| Files | Responsibility |
| --- | --- |
| `src-tauri/src/metadata/model.rs` | Existing wire kinds and node IDs; compatible additions |
| `src-tauri/src/metadata/objects/mod.rs` | Shared scopes, identities, capabilities, action types and pure quoting helpers |
| `src-tauri/src/metadata/objects/postgres_catalog.rs` | Fixed PostgreSQL listing, visibility and identity lookup queries |
| `src-tauri/src/metadata/objects/postgres_definition.rs` | Native deparsers and catalog-based definition reconstruction |
| `src-tauri/src/metadata/objects/postgres_actions.rs` | PostgreSQL starter scripts, ALTER templates and exact drops |
| `src-tauri/src/metadata/objects/clickhouse.rs` | ClickHouse object listings, origins, definitions and actions |
| `src-tauri/src/metadata/objects/search.rs` | Bounded object search collection and explicit paths |
| `src-tauri/src/metadata/objects/tests.rs` | Shared identity, quoting and action regressions |
| `src-tauri/src/metadata/objects/live_tests.rs` | Real object DDL and permission acceptance |
| `src-tauri/src/metadata/cache.rs` | Generic node cache schema and rebuild |
| `src-tauri/src/metadata/{mod,postgres,clickhouse,relation}.rs` | Existing adapters delegate to the focused object modules |
| `src-tauri/src/lib.rs`, `src/ipc/generated/*` | Registered and generated IPC contract |
| `src/metadata/{types,api,tree}.ts` | Frontend contract and tree data handling |
| `src/metadata/objectActions.ts` | Menu capability decisions, action request and console route |
| `src/components/{SchemaExplorer,MetadataIcon,GoToTable}.vue` | Object discovery, menus and icons; relation-only navigation |
| `tests/database-objects.test.ts`, `tests/metadata-tree.test.ts` | Object menu/routing and tree regressions |
| `tests/ui/database-objects.spec.ts` | Native-boundary WebKit acceptance |
| `tests/fixtures/objects/{postgres,clickhouse}.sql` | Disposable engine fixtures |
| `scripts/test-connections-live.sh`, `.github/workflows/check.yml` | Provision fixture configuration and select new live tests |
| `README.md` | Delivered coverage and verified limitations |

## Task 1: Scoped identity and wire contracts

**Files:** Create `metadata/objects/mod.rs` and `metadata/objects/tests.rs`; modify `metadata/model.rs`, `metadata/mod.rs`, `src/metadata/types.ts`, `src/metadata/tree.ts`, existing node constructors and generated payloads.

**Interfaces:** Add `ObjectScope { database: Option<String>, namespace: Option<String>, relation: Option<String> }`, `ObjectIdentity { kind: MetadataKind, name: String, signature: Option<String> }` and `ObjectGroup`. Implement `ObjectScope::server()`, `ObjectScope::database(&str)`, `ObjectScope::schema(&str, &str)` and `ObjectScope::relation(&str, &str, &str)`. Extend `NodeId` with `ObjectGroup { scope, group }` and `Object { scope, identity }`; preserve every existing variant. Add `ObjectAction::{Create,Edit,Drop}`, `ObjectSql { sql: String, title: String, database: String }` and `ObjectCapabilities { create_kinds: Vec<MetadataKind>, show_ddl: bool, edit_sql: bool, drop_sql: bool }` with ts-rs exports. Nodes get optional `capabilities`; serialize absent values compatibly with existing fixtures.

- [x] Write identity tests that start with the concrete overload collision:

```rust
#[test]
fn overload_identity_survives_encoding_and_decoding() {
    let make = |signature: &str| NodeId::Object {
        scope: ObjectScope::schema("sonicdb", "public"),
        identity: ObjectIdentity {
            kind: MetadataKind::Function,
            name: "lookup".into(),
            signature: Some(signature.into()),
        },
    };
    let integer = make("\"pg_catalog\".\"int4\"");
    let text = make("\"pg_catalog\".\"text\"");
    assert_ne!(integer.encode(), text.encode());
    assert_eq!(NodeId::parse(&integer.encode()).unwrap(), integer);
    assert_eq!(NodeId::parse(&text.encode()).unwrap(), text);
}
```

Also pin old relation/group encodings, equal names in different kinds/scopes, server roles without a fabricated database, named/variadic/array signatures, malformed scope combinations and separator rejection.

- [x] Run `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::objects::tests`; observe the missing model/variants before implementing them.
- [x] Implement the model and encoding. Use a new tag for each added variant, encode optional scope parts in fixed positions, validate group-to-scope and kind-to-scope combinations, and keep routine identity type-only and fully qualified. Existing identity limits remain explicit; an oversized signature returns an error rather than being truncated into another overload. Add kinds `Function`, `Procedure`, `Sequence`, `Enum`, `Domain`, `CompositeType`, `RangeType`, `Trigger`, `Constraint`, `Extension`, `Role`, `User`, `Dictionary`, `MaterializedView` and `ForeignTable`.

The payload additions use this shape; add Deserialize to cached MetadataNode
and MetadataKind, and default absent capabilities for old fixture/cache data:

```rust
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObjectCapabilities {
    pub create_kinds: Vec<MetadataKind>,
    pub show_ddl: bool,
    pub edit_sql: bool,
    pub drop_sql: bool,
}

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ObjectAction { Create, Edit, Drop }

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObjectSql {
    pub sql: String,
    pub title: String,
    pub database: String,
}
```
- [x] Regenerate contracts with `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings` and `node scripts/generate-ipc.mjs`; run the Rust filter and `npm run test -- tests/metadata-tree.test.ts tests/ipc-contract.test.ts`. Extend NodeId equality derives as needed by the test, without changing wire fields.
- [x] Commit the identity/model deliverable with `feat: add scoped database object identities`.

## Task 2: Cache arbitrary nodes without collisions

**Files:** Modify `src-tauri/src/metadata/cache.rs`; extend its embedded tests and `tests/metadata-tree.test.ts`.

**Interfaces:** Preserve `MetadataCache::children/store`, fingerprint, TTL and invalidation callers. Store complete serialized `MetadataNode` values under `(profile, parent, node_id)`, in insertion order. Scope state remains `(profile,parent)` with truncation/time. Bump the discardable schema from 4 to 5. Preserve the existing uncached behavior for old key/index group entries.

- [x] Add a cache round-trip with two overload nodes, a same-name sequence and same-name group, plus an old version-4 database. Assert four distinct full IDs and preserved capability data after reopen. Assert old metadata is rebuilt while separate history/profile files remain untouched.

```sql
CREATE TABLE metadata_nodes (
  profile TEXT NOT NULL,
  parent TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_json TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (profile, parent, node_id)
);
```

- [x] Run `cargo test --manifest-path src-tauri/Cargo.toml --locked metadata::cache::tests`; observe collision or unsupported-expansion failure.
- [x] Replace object/column-specific storage with the schema above and per-scope transactions. Deserialize bounded node JSON, validate decoded IDs/kinds, and treat malformed cache entries as cache failure so existing server fallback/warnings remain effective. Do not cache DDL, action SQL or credentials. Include `metadata_nodes` in the old-schema cleanup list.

The store loop stays inside the existing fingerprint-checked transaction:

```rust
transaction.execute(
    "DELETE FROM metadata_nodes WHERE profile = ?1 AND parent = ?2",
    rusqlite::params![profile, scope],
).map_err(|_| STORAGE_ERROR)?;
for (position, node) in nodes.iter().enumerate() {
    let json = serde_json::to_string(node).map_err(|_| STORAGE_ERROR)?;
    transaction.execute(
        "INSERT INTO metadata_nodes(profile,parent,node_id,node_json,position) VALUES(?1,?2,?3,?4,?5)",
        rusqlite::params![profile, scope, node.id, json, position],
    ).map_err(|_| STORAGE_ERROR)?;
}
```
- [x] Run cache and metadata-tree tests. Add a parent with 1,000 object leaves plus group rows: groups remain reachable, and truncation reflects the object listing, with a bounded fixed overhead for known groups.
- [x] Commit with `refactor: cache metadata by scoped node identity`.

## Task 3: PostgreSQL object discovery and visibility

**Files:** Create `metadata/objects/postgres_catalog.rs`; modify `metadata/postgres.rs`, `metadata/model.rs`, `metadata/relation.rs`; create PostgreSQL fixture SQL and live tests.

**Interfaces:** `postgres_catalog::groups(&Expansion) -> Vec<MetadataNode>` returns fixed lazy group rows. `postgres_catalog::children(client: &tokio_postgres::Client, scope: &ObjectScope, group: ObjectGroup) -> Result<(Vec<MetadataNode>, bool), String>` reads one group. `postgres_catalog::resolve(client: &Client, scope: &ObjectScope, identity: &ObjectIdentity) -> Result<PgObject, String>` returns fresh validated identity and exact attributes. `PgObject` is an internal tagged enum for each supported type, with native OIDs kept in Rust and catalog numeric values stored exactly.

- [x] Add disposable fixtures for overloaded functions, a procedure, sequence, enum, checked domain, composite and range types, trigger, extension, role memberships, materialized/foreign tables, and check/index entries. Start with:

```sql
CREATE SCHEMA object_fixture;
CREATE FUNCTION object_fixture.lookup(value integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE FUNCTION object_fixture.lookup(value text) RETURNS text
LANGUAGE sql IMMUTABLE AS 'SELECT value';
CREATE TYPE object_fixture.state AS ENUM ('new', 'ready', 'done');
CREATE DOMAIN object_fixture.positive_id AS bigint CHECK (VALUE > 0);
CREATE SEQUENCE object_fixture.ticket AS bigint START WITH 17 CACHE 3;
CREATE TYPE object_fixture.point_pair AS (x integer, y integer);
CREATE TYPE object_fixture.int_span AS RANGE (subtype = integer);
```

Tests list every approved kind, distinguish overloads, exclude generated array/table-row/multirange helper types, and confirm lazy groups do not query their contents until expansion. Add a limited reader with schema USAGE but selected EXECUTE/type/sequence grants and a relation with only column-level SELECT.

- [x] Run `bash scripts/test-connections-live.sh --server live_objects_postgres`; record the missing selection or unsupported groups as the expected initial failure.
- [x] Implement fixed catalog SQL with bound scope/name/signature/limit parameters. Read `pg_proc` kinds `f` and `p`, `pg_sequence`, `pg_type`/`pg_enum`/`pg_range`, non-internal `pg_trigger`, `pg_constraint`, `pg_extension`, `pg_roles`/`pg_auth_members`. Group triggers/constraints under their relation, extensions under database and roles at server root. Return canonical input type identities from `proargtypes` with schema-qualified quoted type names, independently of displayed argument names. Preserve per-column table visibility, schema-USAGE and type-specific object privileges. Reclassify relkinds `m` and `f` without changing the relation ID or widening data editing.

Use this bounded routine query pattern, selecting prokind from the requested
group and reading canonical input types with a separate ordered type join:

```sql
SELECT p.oid, p.proname::text, p.prokind::text,
       pg_catalog.pg_get_function_identity_arguments(p.oid),
       COALESCE(pg_catalog.pg_get_function_result(p.oid), '')
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1 AND p.prokind::text = $2
  AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
ORDER BY p.proname, p.oid LIMIT $3;
```

The connection form's database picker reuses the root catalog listing. Filter
its result to `MetadataKind::Database` in `metadata/mod.rs`, so adding Roles or
Functions at root cannot make a group label selectable as a database. Add a
live regression asserting every picker entry is an actual pg_database row.
- [x] Run focused deterministic tests and the live filter. Include relations at the listing cap, identically named columns/groups, variadic/array/OUT arguments and a renamed or vanished object between listing and resolve.
- [x] Commit with `feat: browse PostgreSQL routines types sequences and roles`.

## Task 4: PostgreSQL definitions and lifecycle scripts

**Files:** Create `metadata/objects/postgres_definition.rs` and `metadata/objects/postgres_actions.rs`; extend object tests/live fixtures; delegate `PostgresCatalog::ddl` and actions to these modules.

**Interfaces:** `postgres_definition::read(client: &Client, object: &PgObject) -> Result<String, String>` reconstructs the server definition. `postgres_actions::create(scope: &ObjectScope, kind: MetadataKind) -> Result<String, String>` builds a starter. `postgres_actions::edit(object: &PgObject, definition: &str) -> Result<String, String>` builds replacement/ALTER SQL. `postgres_actions::drop_sql(object: &PgObject) -> Result<String, String>` selects exact drop syntax. Shared `quote_identifier(engine: &Engine, name: &str) -> String` and `quote_literal(value: &str) -> String` live in `objects/mod.rs`.

- [x] Add pure exact-drop/quoting tests and live definition recreation checks. Pin overload dispatch with:

```sql
DROP FUNCTION "object_fixture"."lookup"("pg_catalog"."int4");
DROP TRIGGER "validate_ticket" ON "object_fixture"."tickets";
ALTER TABLE "object_fixture"."tickets" DROP CONSTRAINT "tickets_pkey";
```

Assert no CASCADE and no implicit DROP in Edit. Copy each definition into a clean disposable fixture scope with dependencies already created, execute it, and compare corresponding catalog attributes. Assert a definition read leaves sequence `last_value/is_called` unchanged.

- [x] Run the object unit filter and PostgreSQL live filter before definition/action implementation; capture the missing-definition failures.
- [x] Use `pg_get_functiondef`, `pg_get_triggerdef`, `pg_get_constraintdef` and `pg_get_indexdef` for native definitions. Build exact enum label order, domain defaults/collation/nullability/checks, sequence config/ownership, composite attribute order and range subtype/opclass/collation/canonical/subdiff/multirange attributes from `PgObject`. Keep dependency names qualified. Extension SQL records installed schema/version; role DDL records attributes and direct memberships without password or implied object grants. Return ownership comments where an identity sequence belongs to its table and disallow invalid standalone recreation/drop.

Quote SQL identifiers/literals rather than interpolating raw display strings:

```rust
pub fn quote_identifier(engine: &Engine, name: &str) -> String {
    match engine {
        Engine::PostgreSql => format!("\"{}\"", name.replace('"', "\"\"")),
        Engine::ClickHouse => format!("`{}`", name.replace('\\', "\\\\").replace('`', "\\`")),
    }
}
pub fn quote_literal(value: &str) -> String {
    format!("E'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}
```

`quote_literal` is for PostgreSQL catalog text and uses an explicit escape
string so correctness does not depend on standard_conforming_strings. ClickHouse starter
scripts use fixed literals; any ClickHouse catalog literal uses its separate
backslash-aware quoting, covered by a fixture containing backslashes and quotes.
- [x] Implement the action matrix below and test every row:

| Kind | Create starter | Edit SQL | Drop SQL |
| --- | --- | --- | --- |
| Function / procedure | Minimal SQL-language routine in owning schema | Native CREATE OR REPLACE | DROP FUNCTION/PROCEDURE with canonical input signature |
| Sequence | CREATE SEQUENCE in owning schema | ALTER SEQUENCE settings; ownership explanation | DROP SEQUENCE unless internal identity ownership forbids it |
| Enum | CREATE TYPE AS ENUM with labelled starter values | ALTER TYPE ADD VALUE with an explicit replacement value comment | DROP TYPE |
| Domain | CREATE DOMAIN with a base type and check | ALTER DOMAIN default/check/nullability templates | DROP DOMAIN |
| Composite / range | CREATE TYPE AS / AS RANGE starter | Composite ALTER TYPE attribute template; range rename/owner template | DROP TYPE |
| Trigger | CREATE TRIGGER starter with an explicitly named routine | Native replacement where supported, plus enable/disable template | DROP TRIGGER ON exact parent |
| Constraint / key / foreign key | ALTER TABLE ADD constraint starter | Rename/validation templates where applicable | ALTER TABLE DROP CONSTRAINT |
| Index | CREATE INDEX starter | ALTER INDEX rename/settings template | DROP INDEX, or constraint action for constraint-owned index |
| Extension | CREATE EXTENSION starter | ALTER EXTENSION UPDATE | DROP EXTENSION |
| Role | CREATE ROLE NOLOGIN starter | ALTER ROLE attributes and explicit membership GRANT/REVOKE templates | DROP ROLE |
| Materialized view | CREATE MATERIALIZED VIEW AS SELECT starter | ALTER MATERIALIZED VIEW rename/owner template | DROP MATERIALIZED VIEW |
| Foreign table | CREATE FOREIGN TABLE starter naming a required server | ALTER FOREIGN TABLE column/options template | DROP FOREIGN TABLE |

Existing ordinary tables/views keep their Show DDL; create/alter/drop templates use the same quoted scope helpers when their container/actions expose them. Multi-operation templates use commented alternatives so running the starter does not execute every alternative.

- [x] Run deterministic and live tests, including constraint-owned indexes, identity sequences, collated/defaulted composite attributes, empty-argument routines, role membership admin/inherit/set options and Unicode/quoted names. Commit with `feat: generate PostgreSQL object definitions and SQL actions`.

## Task 5: ClickHouse objects and origin-aware definitions

**Files:** Create `metadata/objects/clickhouse.rs`; modify existing `metadata/clickhouse.rs`; add ClickHouse fixture SQL and tests in object live tests.

**Interfaces:** Expose `ClickHouseCatalog::object_children(&ObjectScope,ObjectGroup)`, `object_definition(&ObjectScope,&ObjectIdentity)` and `object_sql(&ObjectScope,&ObjectIdentity,ObjectAction)`, each returning the same shared model as PostgreSQL. Keep the existing HTTP client, typed parameters, timeouts and response byte bounds. Put query/schema capability selection in the focused new module and invoke it through the existing adapter.

- [x] Add live fixtures for a SQL UDF, SQL dictionary sourced from a fixture table, user, role, materialized view and configuration-backed user/function/dictionary. Verify SQL-generated dictionary origin is its UUID, while a configuration origin identifies a file. Use configuration files only inside the disposable container and its temporary runner directory.

```sql
CREATE FUNCTION object_lookup AS (value) -> value + 1;
CREATE ROLE object_reader;
CREATE USER object_user IDENTIFIED WITH sha256_password BY 'fixture-only';
GRANT object_reader TO object_user;
CREATE TABLE object_source (id UInt64, label String) ENGINE = Memory;
CREATE DICTIONARY object_dictionary (id UInt64, label String)
PRIMARY KEY id SOURCE(CLICKHOUSE(DB 'default' TABLE 'object_source'))
LAYOUT(FLAT()) LIFETIME(0);
```

- [x] Run `bash scripts/test-connections-live.sh --server live_objects_clickhouse`; capture unsupported object groups before adapter changes.
- [x] List SQL UDFs through the 26.3 function catalog and executable UDFs through their available origin metadata. Probe optional catalog columns once per catalog connection and use a compatible fixed query variant; absent optional executable metadata must fail only that group/source, not the tables listing. Classify dictionaries using their server UUID and origin, excluding dictionaries from the ordinary table-data action path. Classify users/roles by access storage so configuration-managed principals do not receive mutation actions. Distinguish materialized views by engine.
- [x] Read native SHOW CREATE with `format_display_secrets_in_show_and_select=0` as a per-request setting. Do not fall back to raw credential-bearing definition fields after a failure. When secret hiding cannot be guaranteed for a dictionary, build a catalog-based source template with credentials omitted; return a commented template as incomplete instead of unsafe replay SQL. Executable/configuration objects return a metadata-only comment and no Edit/Drop capability. Build SQL UDF replacement, user/role ALTER, dictionary replacement and materialized-view ALTER templates; replacements with hidden secrets require explicit re-entry instead of copying hidden literals.

Add the setting only to the definition-read URL, without changing editor
sessions or enabling secret display on the server:

```rust
definition_url.query_pairs_mut()
    .append_pair("format_display_secrets_in_show_and_select", "0");
```
- [x] Run HTTP fixture tests for bounded/invalid responses, unsupported catalog columns and a denied optional group. Run the live filter for every kind/action and secret masking, including when the server account has permission to display secrets. Commit with `feat: browse ClickHouse functions dictionaries and access objects`.

## Task 6: Bounded search and metadata command integration

**Files:** Create `metadata/objects/search.rs`; modify `metadata/mod.rs`, engine adapters, `metadata/model.rs`, `src-tauri/src/lib.rs`, frontend metadata API/types and IPC tests/generated contracts.

**Interfaces:** Register `metadata::metadata_object_sql(app, state, profile_id: String, node_id: String, action: ObjectAction, create_kind: Option<MetadataKind>) -> Result<ObjectSql,String>`. The optional create kind selects one allowed starter when the Types/container group supports more than one kind; reject it on Edit/Drop. Add optional `relations_only: Option<bool>` to general metadata search while preserving existing `objects_only` semantics for old callers. Add `MetadataSearchFailure { database: Option<String>, group: String, message: String }` and a default empty `failures` array to search results. `objects/search.rs` creates explicit leaf/ancestor paths and collects within the existing shared cap.

Also register `metadata_object_definition(app, state, profile_id: String,
node_id: String) -> Result<ObjectSql,String>`. It delegates to the same fresh
definition reader as the compatible string-returning `metadata_ddl`, adding
only the verified database route and tab title. This lets the frontend open
Show DDL without decoding opaque IDs or treating a role as a relation. It
remains available on read-only profiles.

- [x] Add IPC-boundary tests that reject a mutation script request on a read-only profile before any network access, reject inappropriate create kinds and preserve existing metadata command arguments.

```ts
import { expect, it } from "vitest";
import type { CommandArgs } from "../src/ipc/commands";
it("types an object action independently of execution", () => {
  const args: CommandArgs<"metadata_object_sql"> = {
    profileId: "fixture", nodeId: "fixture-node", action: "drop",
    createKind: null,
  };
  expect(args.action).toBe("drop");
});
```

Also test role search once across two open databases, failed-group search with successful table hits and nonempty failures, and role/function hits carrying exact group paths.

- [x] Run Rust wiring tests plus `npm run test -- tests/ipc-arguments.test.ts tests/metadata-tree.test.ts`; observe missing command or paths before integration.
- [x] Wire new group expansions and DDL/action dispatch through `MetadataManager`. Use fresh object resolution and existing catalog lease/target revision guards. For read-only profiles reject all Create/Edit/Drop requests; Show DDL remains allowed. Search roles once, local objects in selected databases and relations-only when requested. Add an explicit failed-scope list instead of converting permission/unsupported-query errors into successful empty hits. Keep object group errors independent of parent/table loading.

The new command follows the existing generic-runtime command shape:

```rust
#[tauri::command]
pub async fn metadata_object_sql<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, MetadataManager>,
    profile_id: String,
    node_id: String,
    action: ObjectAction,
    create_kind: Option<MetadataKind>,
) -> Result<ObjectSql, String> {
    state.inner().clone()
        .object_sql(app, profile_id, node_id, action, create_kind).await
}
```

Implement the corresponding `MetadataManager::object_sql` with that same
argument order and return type. Its profile lookup/read-only check occurs
before taking a network catalog lease. Reuse `settle` for target-generation
validation at the end of the request.
- [x] Generate IPC and run freshness with `node scripts/check.mjs --ipc`. Extend metadata wiring live tests for refresh/commit invalidation, roles and membership changes, vanished objects and read-only rejection; invalidation remains profile-local, with other profiles using their own refresh/TTL. Commit with `feat: integrate object search and typed SQL action commands`.

## Task 7: Explorer actions, icons and correct console routing

**Files:** Create `src/metadata/objectActions.ts`, `tests/database-objects.test.ts` and `tests/ui/database-objects.spec.ts`; modify `SchemaExplorer.vue`, `MetadataIcon.vue`, `GoToTable.vue`, metadata API/tree/types and typed native UI fixtures.

**Interfaces:** `isDataRelation(kind: MetadataKind): boolean` centralizes relation-only actions; `objectMenu(node: MetadataNode, readOnly: boolean): TreeMenuItem[]` builds the new menu; `requestObjectSql(api: MetadataApi, profileId: string, nodeId: string, action: ObjectAction, createKind: MetadataKind | null): Promise<ObjectSql>` uses typed IPC. Extend `MetadataApi.objectSql` with these exact arguments. Keep the existing console emit shape `{profile,database,sql,title}`.

Extend `MetadataApi.definitionSql(profileId: string,nodeId: string):
Promise<ObjectSql>` for routed Show DDL and use the same stale-response guard
for it. Define `objectProfileTarget(profile: ConnectionProfile): string` in
`objectActions.ts`, serializing engine, host, port, default database, username,
TLS mode/certificate, SSH route/authentication and read-only status in fixed
property order. It excludes labels, folder/color and stored-secret flags.

- [x] Write menu/routing tests before UI changes:

```ts
it("opens SQL for a routine without exposing Open Data", () => {
  const menu = objectMenu({
    id: "fixture-function", kind: "function", name: "lookup", detail: "(integer)",
    expandable: false,
    capabilities: { createKinds: [], showDdl: true, editSql: true, dropSql: true },
  }, false);
  expect(menu.map(item => item.id)).toContain("ddl");
  expect(menu.map(item => item.id)).toContain("object:edit");
  expect(menu.map(item => item.id)).not.toContain("open");
});
```

Add read-only menu tests, create-kind menus, configuration-object menus, server-role routing and a delayed response after target/profile change. Extend each typed metadata mock with `objectSql`, `definitionSql` and default search failures; do not bypass command typing with unrestricted `unknown` returns.

- [x] Run `npm run test -- tests/database-objects.test.ts tests/metadata-tree.test.ts`; record the missing helper/behavior failure.
- [x] Implement the pure menu/helper layer and delegate to it from explorer. Add icons for every added kind. Display function signatures and object-origin details without interpreting them as relation names. Double-click nonrelation leaves opens DDL; groups expand; existing relation actions remain intact. Ask backend for the console database, and retain a profile-target/tree-generation request token so late replies cannot open SQL after refresh, deletion or route change. Read-only hides mutation entries while server validation still enforces it.

The relation predicate used in both the menu and Go to Table is:

```ts
export function isDataRelation(kind: MetadataKind): boolean {
  return ["table", "view", "materializedView", "foreignTable"].includes(kind);
}
```

`requestObjectSql` delegates to `api.objectSql`; the explorer captures the
`objectProfileTarget` value, profile existence and tree generation immediately
before awaiting it, and compares all three immediately before emitting the
new console. It discards a stale reply without executing SQL or changing tabs.
- [x] Set Go to Table's search request to relations-only and filter returned kinds defensively. Include materialized/foreign tables in data-opening relations without enabling their edits. Render `failures` alongside successful search results with accessible English status text.
- [x] Run focused Vitest and `npm run test:ui -- tests/ui/database-objects.spec.ts tests/ui/schema-explorer.spec.ts tests/ui/navigation.spec.ts`. WebKit tests assert create/edit/drop produce SQL tabs on correct database with zero `execute_query` calls until Run, keyboard/pointer equivalence, overload selection, lazy expansion and safe tab behavior on a delayed reply.
- [x] Commit with `feat: expose database object menus and navigation`.

## Task 8: Live lifecycle acceptance and runner coverage

**Files:** Extend `metadata/objects/live_tests.rs`, PostgreSQL/ClickHouse fixture SQL, `metadata/wiring_tests.rs`, `scripts/test-connections-live.sh`, runner tests and `.github/workflows/check.yml`.

**Interfaces:** Name live tests `live_objects_postgres_*` and `live_objects_clickhouse_*`, ignored with the existing engine environment requirements. Register their module under `#[cfg(test)]`. The existing server runner must select the `live_objects_` filter without requiring Keychain. Use unique fixture schemas/object names; cleanup affects only these disposable services.

- [x] Write ignored tests that use `mock_app`, save a temporary connection profile, list objects through metadata commands, request SQL through `metadata_object_sql`, then execute the returned script through `queries::execute_query`. Assert an explicit Run request is required and then check the engine catalog.

```sql
SELECT p.prokind, pg_catalog.pg_get_function_identity_arguments(p.oid)
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'object_fixture' AND p.proname = 'lookup';
```

Cover create/edit/drop per action strategy: replaceable routine/view, ALTER-only type/sequence/role, owner-bound trigger/constraint, foreign table, extension and ClickHouse SQL objects. Membership and extension edits use fixture-specific alternatives to the commented starter. Dropping one overload must leave the other intact.

- [x] Run `bash scripts/test-connections-live.sh --server live_objects_` and capture any missing fixtures or invalid SQL before fixing the owned adapter/action code.
- [x] Add tmp-directory XML fixtures for executable UDFs and configuration-managed dictionaries/users to the disposable ClickHouse runner. Set a bounded container-only dictionary source and fixture executable path. Add coverage for quoted names, denied metadata access, cap/truncation, native secret masking, unsupported groups, fresh resolve after object recreation and cache invalidation after committed DDL.
- [x] Add the new live filter to the existing CI server coverage without introducing an extra credential source. Run shell syntax (`bash -n`), runner unit tests and the full server live selection. If Docker storage is exhausted, report it; do not prune user containers/volumes/images or claim an empty selection passed.
- [x] Commit with `test: verify database object workflows on disposable engines`.

## Task 9: Documentation and complete verification

**Files:** Modify `README.md`; update this plan's checkboxes/evidence. Fix only failures caused by this feature in their owning files.

**Interfaces:** Delivered documentation matches the object/action coverage observed in deterministic and live checks, distinguishes metadata-only configuration objects and explicitly describes role credential/grant and ALTER-template limits.

- [x] Add README sections for the object hierarchy, searching, Show DDL and SQL-producing menus, exact supported engine kinds, SQL-managed origins and read-only behavior. State that generated templates may need editing and definitions with unavailable secrets are not complete restore scripts.
- [x] Regenerate bindings, then run the required complete checks:

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings
node scripts/generate-ipc.mjs
npm run check:all
bash scripts/test-connections-live.sh --server
bash scripts/test-results-live.sh
bash scripts/test-completion-live.sh
git diff --check
```

First regeneration changes are reviewed and retained before the freshness gate. Repeat only affected checks after a correction; run one final complete check on the final implementation.

- [x] Build with `npm run build:desktop`. Use only the new disposable database fixtures for native-app verification of an overloaded function, server role, dictionary and generated SQL tab. Report native verification separately from WebKit's mocked IPC. If native interaction is unavailable, preserve the build and state the unverified native flows.
- [x] Inspect the complete diff against the implementation starting commit. Check all spec acceptance points, especially secrets in persisted workspace/history, function identity, route races, object caps and read-only execution. Use the review method selected during the execution handoff. Correct supported findings and re-run affected validation.
- [x] Commit the verified documentation/final corrections with `docs: describe database object coverage and validation`. Record actual commands, outcomes and limitations here. No push or deployment.

## Coverage map

| Specification requirement | Plan tasks |
| --- | --- |
| Approved object coverage and exact scopes | 1, 3, 5 |
| Lazy explorer, icons, keyboard and pointer behavior | 3, 5, 7 |
| Compatible opaque IDs and fresh action resolution | 1, 3, 6 |
| Definitions, secret boundaries and catalog visibility | 3, 4, 5, 8 |
| Create/Edit/Drop through ordinary consoles | 4, 5, 6, 7, 8 |
| General search and relation-only Go to Table | 6, 7 |
| Generic cache, collisions, caps and invalidation | 2, 3, 6, 8 |
| Focused modules, generated IPC and English copy | 1 through 9 |
| Engine fixtures, complete checks and truthful evidence | 8, 9 |

## Execution handoff

The written spec is approved. This plan must be reviewed before product code
changes. Recommend native execution in this session because the tasks share
identity, scope, cache and IPC contracts and need serial integration. The
alternative is subagent-driven execution with a separate implementer/reviewer
for each task. Preserve the user's selected method when executing the plan.

## Primary implementation references

- [PostgreSQL deparsers](https://www.postgresql.org/docs/16/functions-info.html)
- [PostgreSQL sequence catalog](https://www.postgresql.org/docs/16/catalog-pg-sequence.html)
- [PostgreSQL range catalog](https://www.postgresql.org/docs/16/catalog-pg-range.html)
- [ClickHouse SHOW and secret visibility](https://clickhouse.com/docs/reference/statements/show)
- [ClickHouse dictionary origins](https://clickhouse.com/docs/reference/system-tables/dictionaries)
- [ClickHouse function catalog](https://clickhouse.com/docs/reference/system-tables/functions)
- [ClickHouse executable function catalog](https://clickhouse.com/docs/reference/system-tables/user_defined_functions)

## Execution record

Executed inline on `main` (no worktree, at the user's choice). Commits: `feat: add scoped database object identities`, `refactor: cache metadata by scoped node identity`, `feat: browse PostgreSQL routines types sequences and roles`, `feat: generate PostgreSQL object definitions and SQL actions`, `feat: browse ClickHouse functions dictionaries and access objects`, `feat: integrate object search and typed SQL action commands`, `feat: expose database object menus and navigation`, `test: verify database object workflows on disposable engines`, `docs: describe database object coverage`. Nothing was pushed or deployed.

Verified on the final tree:

| Check | Result |
| --- | --- |
| `npm run check:all` (IPC freshness, prettier, vitest 815, typecheck, build, `cargo fmt --check`, `cargo test` 441, `cargo clippy -D warnings`, WebKit 293, CSP 1) | passed |
| `bash scripts/test-connections-live.sh --server` (PostgreSQL 16, ClickHouse 26.3, SSH bastion; 120 ignored tests, 40 selected by `live_objects_`) | passed |
| `bash scripts/test-results-live.sh`, `bash scripts/test-completion-live.sh` | passed |
| `git diff --check` | clean |
| `npm run build:desktop` | built |

Limitations and deviations:

- **Native app:** the desktop build succeeded, but the overloaded function, role, dictionary and generated-SQL-tab flows were not driven in the native app; they are covered by the mocked-IPC WebKit tests and by live Rust tests that call the same commands, and are not verified natively.
- Object group rows are placed before a listing's own rows, not after, so a full listing can never push them out of reach.
- ClickHouse configuration dictionaries belong to no database: each database's Dictionaries group lists them with their origin, but they are not search hits.
- PostgreSQL roles are searched once, on the first readable database; a failure of that group is reported and not retried on another database.
- The live runner needed `CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1`, fixture configuration files for an executable function, a file dictionary, a file user and secret display, and `docker rm -fv` so each run no longer leaks its anonymous volumes.
