# M2.3 — Query history and JSON export

Status: **Delivered**, 2026-09-15. All four tasks are done. The native pass found one defect — the history list collapsed to nothing on the packaged app's WebKit, because a percentage flex basis has no definite height to resolve against — which is fixed and guarded by a test. User authorized `start M2.3 (история запросов и JSON-экспорт)` on 2026-09-14, after [M2.2](M2-ssh-tunnel.md) closed; the open parameters are settled in this plan rather than during implementation, as they were for [M2.1](M2-schema-explorer.md) and M2.2.

**Goal:** Every submission a user makes is recoverable afterwards — what was run, against which connection, when, for how long and how it ended — and a retained result set can leave NimbleDB as JSON with the same exactness the CSV export already guarantees.

**Architecture:** A `HistoryStore` owns its own SQLite file in the application-private data directory, opened per operation on a blocking thread behind a gate, exactly as the profile store and the metadata cache are. `execute_query` appends one entry after the outcome is built; the frontend reads pages of entries through IPC and never holds the whole history. JSON export reuses the export machinery M1.4 delivered — the metadata-only `ExportPlan`, the generation check, the bounded `ExactCell` paging, the temporary-file-then-persist write and the single-export guard — with a second writer and a second command beside `save_csv`.

**Tech stack:** existing. No dependency is added: `rusqlite` already carries the store, and the JSON writer escapes its own strings rather than materializing a `serde_json::Value` per row.

**Spec:** accepted [DESIGN](../architecture/DESIGN.md) sections 2 (`HistoryManager`, `ExportManager`), 3, 13 and 14; [ADR-002](../architecture/ADR/ADR-002-result-type-system.md) on exactness at the JavaScript boundary and [ADR-003](../architecture/ADR/ADR-003-result-lifecycle.md) on result lifetime. Roadmap block [M2](../../ROADMAP.md#m2--real-database-usability), deliverables *query history* and *JSON export*.

## Decisions taken for this block

| Decision | Choice | Why, and what was rejected |
|---|---|---|
| Where history lives | A new `history.sqlite3` under the application data directory, `user_version = 1`, 0600 in a 0700 directory, opened per operation on a blocking thread behind a gate | The two existing stores set the pattern and it applies unchanged. Rejected: the `query_history` table DESIGN section 10 lists inside the metadata cache — that file is deliberately discardable, is keyed by a connection *target* so a changed bastion or role drops it, and the [README](../../README.md) states it holds "no values, no SQL, no credentials". History is durable, is nothing but SQL, and must survive a cache discard. This is a recorded deviation from DESIGN's table grouping, not from any of its rules. Rejected: the profile store — history is written on every submission and must never contend with the file that holds credential references |
| What an entry holds | DESIGN section 13's fields exactly — profile id, database, SQL, started-at, duration, status, row count, error summary — plus the rowid that orders and pages them | The design already fixed the shape. Nothing about the result is stored: no columns, no values, no descriptor. A history entry must never become a second copy of data the result store bounds |
| What is recorded | Every submission the session manager accepted, including ones that failed before reaching the server and ones cancelled while connecting. Never a connection test, a metadata query or a cancellation | "It failed before it connected" is exactly what a user needs when looking back at a bad afternoon. Submissions rejected by local validation never became executions and have no timing, status or session to report. Catalog reads are the application's own traffic, not the user's SQL |
| Where the entry is written | In `execute_query`, after `run` returns its `QueryOutcome`, on a blocking thread | `run` returns an outcome on every path — a failed connect, a cancellation and even a panicking adapter all become one — so a single call site records every case without touching the adapters. Rejected: recording in the frontend — a closed window or a failed IPC round trip would lose the entry, and the per-profile switch would then be enforced by the caller rather than by the store |
| The database name and the per-profile switch | Read from the profile store at record time | A live session loads its draft only when it connects, so a session opened an hour ago carries a stale copy. Reading at record time also makes the switch immediate: turning history off stops recording on the next submission rather than at the next reconnect. The cost is one extra SQLite open per submission, after the query, on a blocking thread. A profile deleted mid-session records nothing, because its history is deleted with it anyway |
| Per-connection disable | `historyEnabled` on `ConnectionDraft`, defaulting to **true**, one checkbox in the connection form; turning it off offers to clear what that profile already recorded | DESIGN section 13 requires the per-connection switch. Defaulting to true means profiles stored before this block keep behaving like new ones instead of silently recording nothing. Rejected: a global switch only — one production connection whose SQL must not be kept on disk should not cost the user their history everywhere else |
| Bounds | Per profile: 2,000 entries and 16 MiB of SQL, oldest evicted first at append. Whole file: entries older than 90 days swept at open, as the metadata cache sweeps its retention window | Three bounds with one job each: a runaway loop cannot fill the disk, a single enormous statement cannot either, and history a season old is not recall, it is residue. Rejected: truncating stored SQL to a fixed size — a recalled query that no longer runs is worse than one the store honestly forgot |
| Deleting a profile | Deletes its history rows in the same operation that removes its Keychain entries | Deleting a connection is the gesture a user makes to be rid of it; leaving its literals behind in a file they cannot see would be the opposite of what they asked for. Rejected: keeping orphaned entries for later re-attachment — a new profile with a recycled id would inherit a stranger's SQL |
| Filtering | Substring match, case-insensitive through Rust's `to_lowercase`, applied over the profile's bounded rows | Checked, not assumed: SQLite's `lower()` and `LIKE` fold ASCII only in this build — `lower('ÄÖÜ')` returns `ÄÖÜ` and `'ä' LIKE 'Ä'` is 0 — and `libsqlite3-sys` 0.35's bundled build enables FTS3/FTS5/JSON1/RTREE/STAT4 but **not** ICU, so a SQL-side filter would silently miss every non-ASCII match. The rows are capped at 2,000 per profile by the bound above, so Rust can fold them correctly. Rejected: FTS5, which is compiled in — an index over SQL text roughly doubles what the store keeps and needs its own invalidation, to search a set this small |
| Paging | Keyset, newest first, by rowid: a page asks for entries `before` the last id it saw, 100 at a time | Rowids are monotonic, so a page boundary cannot shift or duplicate when a query finishes while the dialog is open. Rejected: `LIMIT/OFFSET` — an append during browsing shifts every later page by one row. Rejected: ordering by `started_at` — a clock that steps backwards would interleave entries; the started-at is displayed, never trusted for order |
| What a page carries | A bounded SQL preview per entry — the first 4 KiB on a UTF-8 boundary — with the full text fetched by id only when the user recalls or copies it | DESIGN section 3 keeps frontend state shallow, and a page of 100 entries must not be able to carry 100 MiB of SQL across the IPC boundary |
| Recall | Opens the entry's full SQL in a **new** editor tab. Copy puts it on the clipboard | A tab holds an unsaved document and possibly a live session; replacing its text or splicing at the cursor edits something the user did not ask to change. A new tab is never destructive, and the existing tab model already carries one |
| History UI | One `<dialog>` opened from the editor toolbar, listing newest first with a substring filter, a connection filter defaulting to the active tab's profile, and Clear for the scope shown | It is the pattern the connection form already uses, and it keeps the result region's vertical budget for results. Rejected: a third panel beside Results and Messages — history is not this query's output. Rejected: a sidebar section — the sidebar belongs to the schema explorer, and M2.4 puts session status there |
| JSON value typing | Every value is a JSON string except SQL `NULL`, which is JSON `null`; binary is `"\x<hex>"`, the convention the CSV export already uses | ADR-002 forbids exact values passing through a floating-point `number`, and JSON's number type is exactly that in every mainstream parser: a `bigint`, a `numeric(38,10)` or a `UInt64` would change value on the way in. Every column in the store is `textOrBinary` today, so the backend has no exact type classification to emit even if it wanted one. A typed JSON export for types that are exactly representable is a candidate for M4's export work, deferred rather than dropped. JSON does beat CSV on one axis here, and the block should keep it: `null` and `""` are distinct without needing the CSV path's `\N` convention |
| JSON document shape | A streamed array of row objects: `[`, one object per retained row, `]`. Keys are column names; a duplicate or empty name takes `_<1-based column index>`, then trailing `_` until unique, and the outcome reports how many keys were renamed | PostgreSQL permits duplicate output column names (`SELECT 1 AS a, 2 AS a`) and the result store records whatever the server described, so the writer cannot assume unique keys; what ClickHouse does with the same statement is confirmed live in Task 3 rather than assumed here. RFC 8259 only says names *should* be unique: every mainstream parser keeps one of the pair and drops the other, which is silent data loss in a file whose whole purpose is exactness. Renaming is stated in the UI rather than hidden. Rejected: a `{columns, rows}` envelope — exact, but it makes the ordinary case harder for every tool a user would pipe this into. Rejected: JSON Lines — one line per row streams just as well, but a partial file is then indistinguishable from a complete one, and an aborted export must not look finished |
| Export scope and machinery | The retained rows of the selected result set, through the same `ExportPlan`, generation check, single-export guard, temporary-file-then-persist write and native Save panel as CSV, defaulting to `result.json` | The rules M1.4 argued for — a result released or replaced mid-export aborts, a failed write leaves the destination untouched, disk IO never holds the result mutex — are format-independent, and a second format must not get a second, weaker path. The guard's message stops naming CSV |
| Export UI | The existing button becomes two: `Export CSV` and `Export JSON`, sharing the status line, both disabled while either runs | Two buttons hold no state that a format select would add, and the row must stay usable at the 420 px minimum the connection form already meets |

## Global constraints

- macOS stays the validated platform. Nothing here may weaken the M1 or M2.2 credential, TLS, session, cancellation or result-lifetime guarantees, and every existing test keeps passing unchanged.
- A history write must never fail, delay or alter a query. It happens after the outcome exists, on a blocking thread; a storage failure loses the entry and is surfaced when the history dialog is opened, never as a query error.
- History holds SQL, not data. No result value, column name, password, passphrase, host, CA or connection setting beyond the profile id and database name is written to it, and the error summary is the safe string the outcome already carries, capped.
- The file is application-private: 0600 inside a 0700 directory, and it never appears in a benchmark report, a diagnostics snapshot or any log.
- Exports keep JavaScript out of the data path. A row is never materialized in the frontend, and the JSON writer streams cells in ≤64 KiB pages like the CSV writer, escaping each page independently — sound because `ResultStore::cell` only ever returns UTF-8 boundaries.
- A profile with history disabled leaves no trace of a submission anywhere on disk.
- Connection and session status indicators and the PostgreSQL idle-in-transaction timer stay in M2.4. Full-result export that re-reads from the server, Parquet and typed JSON stay in M4.

## Shared IPC contract

```typescript
type QueryStatus = "completed" | "cancelled" | "timedOut" | "truncated" | "failed";
interface HistoryEntry {
  id: number;                 // rowid: the display order and the paging cursor
  profileId: string;
  database: string;           // empty when the submission never reached a database
  sqlPreview: string;         // first 4 KiB, cut on a UTF-8 boundary
  sqlTruncated: boolean;      // the stored SQL is longer than its preview
  startedAtMs: number;
  durationMs: number;
  status: QueryStatus;
  rowsSeen: string | null;    // decimal string, as QueryOutcome already sends it
  errorSummary: string | null;
}
interface HistoryPage {
  entries: HistoryEntry[];
  nextCursor: number | null;  // pass back as `before`; null when the end is reached
}
// query_history_page({ profileId: string | null, filter: string, before: number | null })
// query_history_sql({ id: number }) -> string        // full text, for recall and copy
// query_history_clear({ profileId: string | null }) -> number
interface ConnectionDraft {
  /* unchanged fields */
  historyEnabled: boolean;    // absent in profiles stored before this block; treated as true
}
interface ExportOutcome {
  status: "saved" | "cancelled";
  rowsExported: number;
  incomplete: boolean;
  resultStatus: string;
  renamedKeys: number;        // JSON only; 0 for CSV
}
// export_result_json({ resultId, set }) beside export_result_csv, sharing one guard.
```

`ConnectionDraft` keeps `deny_unknown_fields`, so `historyEnabled` is `#[serde(default)]` with a `true` default and profiles stored before this block decode unchanged — the same shape the `ssh` field took in M2.2.

## Task 1: History store and recording — delivered 2026-09-14

Files: `src-tauri/src/history/{mod,store}.rs`, `src-tauri/src/queries/mod.rs`, `src-tauri/src/connections/{model,store}.rs`, `src-tauri/src/lib.rs`.

- [x] Write failing tests for the store: the schema opens at `user_version = 1`, an append round-trips every DESIGN field, the entry cap evicts oldest-first, the byte cap evicts on a single huge statement, the 90-day sweep runs at open, and a file from a future version is refused rather than silently rewritten.
- [x] Write failing tests for the read paths: keyset paging is stable across an append made between two pages, the preview cuts on a UTF-8 boundary and sets its flag, the filter matches non-ASCII case-insensitively, and clearing one profile leaves the others intact.
- [x] Implement the store and the three commands, on the blocking gate pattern the profile store and metadata cache already use.
- [x] Add `historyEnabled` to `ConnectionDraft` with a test that a profile stored before this block decodes as enabled, and delete a profile's history in the same operation that removes its Keychain entries.
- [x] Record from `execute_query`: read the database and the switch from the profile store, append, and assert by test that a failing store returns the query outcome unchanged.

## Task 2: History UI — delivered 2026-09-14

Files: `src/queries/history.ts`, `src/components/QueryHistory.vue`, `src/components/QueryControls.vue`, `src/components/ConnectionForm.vue`, `src/connections/{types,form,useConnectionForm}.ts`, `tests/query-history.test.ts`, `tests/ui/history.spec.ts`.

- [x] Add failing tests: the dialog lists newest first, filters, pages on demand, recalls into a new tab without touching the active document, copies, clears after a confirmation, and reports a storage error instead of an empty list.
- [x] Add failing tests for the form: the switch shows on for a profile saved before this block, turning it off offers to clear that profile's entries, and the offer is not made when there is nothing to clear.
- [x] Implement both in the existing visual language, usable at the 420 px minimum, with the toolbar entry point beside the session controls.
- [x] Verify with unit tests, WebKit tests at the IPC boundary, TypeScript and the production build.

## Task 3: JSON export — delivered 2026-09-14

Files: `src-tauri/src/queries/{export,mod}.rs`, `src/queries/results.ts`, `src/components/ResultOutput.vue`, `tests/ui/results.spec.ts`.

- [x] Confirm live what each engine does with duplicate output column names, and record it. Both engines return them: PostgreSQL accepts two expressions under one alias, ClickHouse refuses that (code 179) and produces the same shape from one expression selected twice. A live test asserts the rename on both.
- [x] Write failing tests for the writer: `NULL` is `null` and an empty string is `""`, quotes, backslashes and control characters escape as RFC 8259 requires, binary is hex with the CSV path's prefix, a multi-page Unicode cell escapes identically to a single-page one, an empty result set writes `[]`, and duplicate and empty column names are renamed by the stated rule with the count reported.
- [x] Write failing tests for the shared machinery: a result released mid-export aborts, a failed write leaves the destination and the directory untouched, and disk IO never holds the result mutex — the CSV suite's three guarantees, asserted again for JSON rather than assumed to carry over.
- [x] Implement `save_json` and `export_result_json`, sharing `ExportPlan`, the guard and the Save panel, and make the guard's message format-neutral.
- [x] Add the second button, keep the status line and the existing CSV behaviour unchanged, and prove a real exported file parses — `json.load` on the bytes, not an assertion about them.

## Task 4: Review, verification, measurements and tracking

- [x] Review for what this block can leak: history holding anything beyond SQL, a preview crossing the IPC boundary unbounded, an entry written for a disabled profile, and a JSON export that differs from the CSV of the same result in any cell.
- [x] Run `npm run check:all`, Clippy with `--all-targets` and warnings denied, both formatters and the desktop build.
- [x] Exercise both engines live: record history against real PostgreSQL and ClickHouse through the existing harness, export the same result set to CSV and JSON and compare them cell by cell, and confirm a deleted profile takes its entries with it.
- [x] Measure JSON export throughput against CSV on the same large result, and the history page latency with a profile at its entry cap, in `docs/benchmarks/`. See [what history and JSON export cost](../benchmarks/2026-09-14-m2-history-export.md).
- [x] Drive the built application by hand: record submissions, recall one into a new tab, clear one profile's history, and export a real result to JSON. Run on 2026-09-15: recording, clearing and the JSON export pass; the run found a defect that blocked recall — the dialog loaded its entries and drew none of them — which was [fixed the same day](../tasks/M2.md#m23-defect-fix--the-history-lists-flex-basis-2026-09-15), after which recall and the empty state were driven by hand too.
- [x] Update `ROADMAP.md`, `docs/architecture/ROADMAP.md`, `docs/tasks/M2.md` and `README.md`.

## Sources to check during implementation

- [RFC 8259 — JSON](https://www.rfc-editor.org/rfc/rfc8259) (section 4 on duplicate names, section 7 on string escaping)
- [SQLite core functions](https://sqlite.org/lang_corefunc.html) and [the LIKE operator](https://sqlite.org/lang_expr.html#like) — ASCII-only case folding without ICU
- [SQLite `PRAGMA user_version`](https://sqlite.org/pragma.html#pragma_user_version)
- [SQLite keyset pagination](https://sqlite.org/cvstrac/wiki?p=ScrollingCursor)
