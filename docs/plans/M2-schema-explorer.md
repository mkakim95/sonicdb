# M2.1 — Schema explorer and metadata cache

Status: In progress. Tasks 1, 2 and 3 are delivered; Task 4 (review, native verification and measurements) remains. User authorized `начинай план M2.1` on 2026-09-12 and delegated the open parameter choices to this plan.

**Goal:** Browse PostgreSQL and ClickHouse objects lazily from the sidebar, find them by server-side search, and keep the result usable on schemas far too large to load eagerly.

**Architecture:** Rust owns catalog access and the cache. A `MetadataManager` opens its own lazily-created connection per profile, independent of editor sessions, and answers one node expansion at a time. A separate `metadata.sqlite3` caches object names; the frontend holds only expansion state and the currently rendered nodes.

**Tech stack:** existing only — Tauri/Vue/TypeScript, rusqlite, tokio-postgres, reqwest. No new dependency.

**Spec:** accepted [DESIGN](../architecture/DESIGN.md) sections 2–4, 8, 9, 10 and 17; ADR-001 and ADR-005. Roadmap block [M2](../../ROADMAP.md#m2--real-database-usability).

## Decisions taken for this block

The roadmap left these open. Each is chosen here, with the reason and the rejected alternative, so the implementation does not relitigate them.

| Decision | Choice | Why, and what was rejected |
|---|---|---|
| Tree depth | Three lazy levels below the connection: namespaces, then tables/views, then columns. DESIGN L1–L3 | Columns are what everyday work and later autocomplete need. L4 indexes/constraints and L5 detailed objects are deferred to a later M2 slice: they diverge sharply per engine and would widen this block past one verifiable delivery |
| Namespace level | PostgreSQL shows schemas inside the profile's database; ClickHouse shows databases visible to the user. Both render as one uniform level | A PostgreSQL connection is bound to one database, so cross-database browsing would need extra connections. ClickHouse databases occupy the same functional position as PostgreSQL schemas |
| Connection used | A dedicated metadata connection per profile, never an editor session | Reusing a tab session would run catalog queries inside the user's open transaction and would collide with the one-operation-per-tab rule delivered in M1.2. Accepted cost: metadata does not observe a user's uncommitted DDL, which is stated in the UI limits |
| Cache key | Profile id, plus a target fingerprint over engine, host, port, database, username, TLS mode and CA hash | Visibility depends on the role, so a username change must not reveal a previous role's objects. One fingerprint also delivers the DESIGN requirement that connection config changes invalidate the cache |
| Cache location | A separate `metadata.sqlite3`, `user_version = 1`, mode 0600, in the existing application-private directory | `profiles.sqlite3` holds credential references and must never be discardable. The cache is disposable by design and is written far more often; keeping them apart means a corrupt cache can be deleted without touching profiles |
| TTL | 15 minutes per cached node. An expired node is a miss: load from the server and show that node loading | A single TTL is predictable and easy to reason about. Serving stale data while revalidating in the background was rejected for this block; it needs a second refresh path and a way to show two states at once |
| DDL invalidation | After a statement that the detector flags as likely DDL succeeds on a session bound to a profile, discard every cached node for that profile | DESIGN section 17 rules out a semantic resolver in v1, so the affected schema cannot be known. Discarding the profile is at least schema level, which is what DESIGN section 10 requires, and errs toward a slower correct tree |
| DDL detection | Leading keyword of the submitted SQL after comments and whitespace are stripped: CREATE, ALTER, DROP, TRUNCATE, RENAME, COMMENT, GRANT, REVOKE, REFRESH, plus ClickHouse ATTACH, DETACH, EXCHANGE, OPTIMIZE. Ambiguity invalidates | Conservative by construction. A false invalidation costs one reload; a missed one shows a wrong tree until the TTL expires |
| Per-node cap | 1,000 children, with an explicit truncation marker that points at search | Keeps rendered nodes bounded without tree virtualization, which is deferred. A schema with more than 1,000 tables is not browsable by scrolling anyway, which is what search exists for |
| Search | Server-side only, never cached. Minimum two characters, debounced in the UI, at most 200 hits, matched against object and column names | DESIGN section 9 requires server-side execution. Caching search would need its own invalidation for no everyday benefit |
| Metadata timeouts | Profile connect timeout for connecting; catalog queries bounded at 15 seconds regardless of the profile's query timeout | A profile's query timeout is chosen for user SQL and can be long. A tree expansion that hangs for minutes is a worse failure than one that reports a timeout |
| Connection lifetime | At most 8 metadata connections; each closes after 5 idle minutes (found by a 30-second sweep, so idleness alone closes it), on profile edit or delete, and on application close | Bounds production connection use, which is the reason DESIGN makes editor sessions lazy in the first place |

## Global constraints

- macOS stays the validated platform. Nothing here may weaken the M1 credential, TLS or session guarantees.
- Identifiers are never interpolated into SQL. PostgreSQL uses bound parameters; ClickHouse uses HTTP query parameters with typed placeholders. Catalog queries are fully qualified and never depend on `search_path`.
- The cache stores object names and native type text only. No values, no credentials, no SQL. It is user data, so file permissions match `profiles.sqlite3`.
- The metadata connection issues read-only catalog queries. It never opens a transaction, sets session state, or runs user SQL.
- One expansion or search per profile at a time; a superseded request is discarded rather than queued. Expanding a node must not load its siblings' children.
- ClickHouse metadata requests carry no `session_id`, so they cannot expire a user's logical session or be affected by it.
- Browser preview reports desktop-only functionality instead of simulating a tree.
- Query history, JSON export, status indicators, the idle-in-transaction timer and the SSH tunnel stay in later M2 blocks. This block adds no editor behavior.

## Shared IPC contract

```typescript
type MetadataKind = "namespace" | "table" | "view" | "column";
interface MetadataNode {
  id: string;            // unit-separated path; identifiers containing U+001F are rejected
  kind: MetadataKind;
  name: string;
  detail: string;        // native column type, or ClickHouse table engine; "" otherwise
  expandable: boolean;
}
interface MetadataChildren {
  nodes: MetadataNode[];
  truncated: boolean;    // more children exist than the per-node cap
  source: "cache" | "server";
  loadedAtMs: number;    // when the underlying server load happened
}
interface MetadataSearchHit {
  namespace: string;
  object: string;
  column: string | null; // null when the object itself matched
  kind: MetadataKind;
}
interface MetadataSearchResult { hits: MetadataSearchHit[]; truncated: boolean }
// metadata_children({profileId, parentId: string | null, refresh: boolean}) -> MetadataChildren
// metadata_search({profileId, term}) -> MetadataSearchResult
// metadata_refresh({profileId}) -> void       discards cached nodes and the fingerprint
// metadata_disconnect({profileId}) -> void    closes the metadata connection now
// metadata-invalidated event: string profileId; emitted after query-driven cache invalidation
// Errors reject with a safe user-readable string; no raw driver or server body.
```

`parentId: null` requests namespaces. `refresh: true` bypasses the cache for exactly that node. A node id encodes its own level, so the backend never infers depth from the caller.

## Task 1: Metadata connection and engine catalog queries

Files: `src-tauri/src/metadata/{mod,model,postgres,clickhouse}.rs`, `src-tauri/src/lib.rs`.

- [x] Write failing tests for node id encoding and rejection: unit-separator and NUL in identifiers, over-long ids, ids whose level does not match the requested operation.
- [x] Write failing fixture tests asserting catalog SQL is fixed text with bound parameters, that no identifier reaches the SQL string, and that responses are bounded by the per-node cap and a byte ceiling.
- [x] Implement PostgreSQL namespace, relation and column queries against `pg_catalog`, carrying native type text and relation kind, excluding system schemas unless requested, ordered stably.
- [x] Implement ClickHouse queries against `system.databases`, `system.tables` and `system.columns` using typed HTTP query parameters, `FORMAT JSONCompactEachRow`, no `session_id`, and the existing bounded-body and no-redirect client rules.
- [x] Implement the per-profile metadata connection: lazy creation, the 8-connection and 5-minute idle bounds, one in-flight operation per profile, close on profile edit, delete, disconnect and application close.
- [x] Implement server-side search for both engines with the two-character minimum, 200-hit cap and bounded response.
- [x] Run Rust tests; exercise both engines against disposable local servers, including a schema large enough to trigger truncation, and a role that cannot see every object.

## Task 2: Metadata cache and invalidation

Files: `src-tauri/src/metadata/cache.rs`, `src-tauri/src/queries/mod.rs`.

- [x] Write failing tests for the fingerprint: a changed username, database, host, port, TLS mode or CA discards cached nodes; an unchanged target keeps them.
- [x] Write failing tests for TTL expiry, manual refresh of one node and of a whole profile, and for a cache miss never returning partial children.
- [x] Implement `metadata.sqlite3` with the DESIGN table shapes, opened lazily with 0600 permissions and `user_version = 1`, and a sweep that drops entries older than seven days on open.
- [x] Implement the DDL detector as a pure function with its own table-driven tests, including comment stripping, leading whitespace, string literals that begin with a keyword, and every engine-specific keyword listed above.
- [x] Hook successful execution in `SessionManager` to discard the profile's cached nodes when the detector fires. A failed or cancelled statement must not invalidate.
- [x] Verify a corrupt or unreadable cache file degrades to server loads with a warning rather than failing the tree, and that deleting the file is always safe.

## Task 3: Schema explorer UI and search

Files: `src/metadata/{types,api,tree}.ts`, `src/components/SchemaExplorer.vue`, `src/App.vue`, UI tests.

- [x] Add failing WebKit tests: expanding a node loads only its children, collapsing keeps state, truncation is visible, search shows hits and reveals the object, refresh reloads, and an unreachable server shows an actionable error on the node.
- [x] Implement the pure tree model — expansion state, node insertion, truncation, stale-response rejection — outside the component, with unit tests, following the `useConnections` and `WindowCache` separation.
- [x] Implement the sidebar component below the existing profile list in the current visual language: lazy disclosure, per-node loading and error states, engine-appropriate namespace label, column type text, manual refresh, and a debounced search field.
- [x] Discard superseded expansions and searches by generation, exactly as the result viewport does; a late reply must never populate the wrong node.
- [x] Keep the sidebar usable at the existing minimum width and preserve all editor and result behavior. Verify against the dark palette, which is now the only theme.
- [x] Verify UI tests with IPC mocked at the native boundary, plus TypeScript and the production build.

## Task 4: Review, verification and tracking

- [x] Review the catalog SQL for injection and privilege assumptions, the cache for staleness windows, and the connection bounds for leaks on every failure path.
- [ ] Run frontend unit and build, Rust tests, WebKit tests, formatting, Clippy with warnings denied, and the desktop build.
- [ ] Exercise the tree natively against disposable PostgreSQL and ClickHouse, including a DDL statement run from the editor followed by an unaided correct tree.
- [x] Record measured expansion times and the largest schema exercised. A tree that is merely functional on a small database is not evidence for the M2 exit criterion.
- [x] Update `ROADMAP.md`, `docs/architecture/ROADMAP.md`, `docs/tasks/M2.md` and `README.md` with delivered behavior, evidence and remaining limits. Do not mark M2 complete.

## Sources to check during implementation

- [PostgreSQL system catalogs](https://www.postgresql.org/docs/current/catalogs.html)
- [ClickHouse system tables](https://clickhouse.com/docs/operations/system-tables)
- [ClickHouse HTTP query parameters](https://clickhouse.com/docs/interfaces/http#cli-queries-with-parameters)
