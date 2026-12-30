# PostgreSQL Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a PostgreSQL user end a blocking session, see the most expensive queries, and see large or bloated tables from the Session monitor.

**Architecture:** Extend the existing `database_diagnostics` command with two sections and a server-side order, and add one `terminate_session` command. Both run on the shared metadata connection through `MetadataManager::poll_catalog`. A new `PostgresDiagnostics.vue` renders the two sections, as `RedshiftDiagnostics.vue` does for Redshift.

**Tech Stack:** Rust, tokio-postgres, Tauri 2, ts-rs, Vue 3, TypeScript, Vitest, Playwright WebKit, Docker for the live tests.

**Spec:** [PostgreSQL Diagnostics design](../specs/2026-12-22-postgres-diagnostics-design.md)

## Global Constraints

- English for all UI text, accessibility labels, documentation, comments and test descriptions.
- PostgreSQL only. ClickHouse and Redshift behaviour does not change.
- At most 100 rows per section (`LIMIT` in `diagnostics/mod.rs`); read 101 to detect truncation.
- No new dependencies. No application rows are read and no server setting is changed.
- `poll_catalog` drops the metadata connection when its closure returns `Err`. Expected states (not installed, not loaded, not permitted, session changed) are therefore `Ok` values.
- After any Rust payload or command change, run `node scripts/check.mjs --ipc` twice. The first run regenerates `src/ipc/generated` and exits 1; the second must exit 0. Commit the generated files with the change.
- Live tests need Docker running. They start disposable containers and remove them.

## Review Focus

1. The blocker commits and its pooled connection starts a new transaction before the user confirms: nothing is terminated. Task 1.
2. A profile is changed to read-only while the monitor is open: the backend refuses, because the check reads the saved profile. Task 1.
3. A table is locked by `ALTER TABLE` or `VACUUM FULL` when **Tables** opens: estimates appear, and the next read on the same connection works normally. Task 3.
4. The user changes the order while a slow read is still running: the late reply never replaces the newer list. Task 3.
5. `pg_stat_statements` lives in a schema outside `search_path`, as on Supabase: it is found. Task 4.

## Files

| File | Responsibility |
| --- | --- |
| `src-tauri/src/metadata/postgres/activity.rs` | Send the termination signal after matching the session |
| `src-tauri/src/metadata/monitor.rs` | `terminate_session` command and its types |
| `src-tauri/src/metadata/diagnostics/postgres.rs` | Session identity fields on blockers and transactions |
| `src-tauri/src/metadata/diagnostics/postgres_tables.rs` (new) | Exact sizes with fallback to estimates |
| `src-tauri/src/metadata/diagnostics/postgres_statements.rs` (new) | Locate and read `pg_stat_statements` |
| `src-tauri/src/metadata/diagnostics/mod.rs` | Sections, order, dispatch |
| `src/queries/postgresDiagnostics.ts` (new) | Pure formatting and eligibility rules |
| `src/components/PostgresDiagnostics.vue` (new) | Render the two sections |
| `src/components/DatabaseDiagnostics.vue` | Confirmation, order control, manual refresh |
| `src/components/SessionMonitor.vue`, `src/App.vue` | Pass **Open in console** to `openConsole` |

- [ ] **Before Task 1:** create branch `postgres-diagnostics` from `main` and run `npm run check:all`. Expected: exit 0. Stop and report if the unchanged checkout fails.

---

### Task 1: Terminate a session in the backend

**Files:**
- Modify: `src-tauri/src/metadata/postgres/activity.rs`, `src-tauri/src/metadata/monitor.rs`, `src-tauri/src/metadata/diagnostics/{mod,postgres}.rs`, `src-tauri/src/lib.rs`
- Test: `src-tauri/src/metadata/wiring_tests.rs`, `src-tauri/src/metadata/diagnostics/live_tests.rs`, fixtures in `tests/ui/database-diagnostics.spec.ts`

**Interfaces — produces:**

```rust
// monitor.rs; both derive ts_rs::TS with export, camelCase
pub struct SessionIdentity { pub pid: String, pub user: String,
    pub backend_started_at: String, pub transaction_started_at: Option<String> }
pub enum TerminationOutcome { Requested, SessionChanged, NotPermitted }
#[tauri::command]
pub async fn terminate_session<R: tauri::Runtime>(app: tauri::AppHandle<R>, profile_id: String,
    target_key: String, session: SessionIdentity) -> Result<TerminationOutcome, String>
// activity.rs, impl PostgresCatalog
pub(in crate::metadata) async fn terminate_session(&mut self, session: &SessionIdentity)
    -> Result<TerminationOutcome, String>
// diagnostics/mod.rs: added to PostgresBlocker and PostgresDiagnosticSession
pub backend_started_at: Option<String>, pub transaction_started_at: Option<String>
```

- [ ] **Step 1: Write the offline test** in `wiring_tests.rs`, reusing `offline_draft` and `saved_profile`: `termination_is_refused_on_a_read_only_profile_before_any_network_access`. Obtain the target key from `crate::connections::profile_target(..).await.unwrap().target_key()`. Wrap the call in a 2-second timeout and assert the error contains `read-only`. Repeat with a writable ClickHouse profile and assert the error contains `PostgreSQL only`.

- [ ] **Step 2: Write the live tests** in `diagnostics/live_tests.rs`, using its `draft` and `postgres` helpers. Each opens a holder with `BEGIN; SELECT pg_advisory_xact_lock(847259010633)` and a waiter on the same key, then takes the blocker from `DiagnosticSection::Blocking`.

```rust
// live_postgres_termination_ends_an_idle_blocker
assert_eq!(catalog.terminate_session(&identity).await.unwrap(), TerminationOutcome::Requested);
waiting.await.unwrap().unwrap(); // the blocked statement completes
assert!(holder.simple_query("SELECT 1").await.is_err());

// live_postgres_termination_skips_a_session_whose_transaction_changed
holder.batch_execute("COMMIT; BEGIN; SELECT pg_advisory_xact_lock(847259010633)").await.unwrap();
assert_eq!(catalog.terminate_session(&identity).await.unwrap(), TerminationOutcome::SessionChanged);
assert!(holder.simple_query("SELECT 1").await.is_ok());

// live_postgres_termination_reports_missing_privilege_and_keeps_the_connection
// reader role: LOGIN plus pg_read_all_stats, without pg_signal_backend
assert_eq!(reader.terminate_session(&identity).await.unwrap(), TerminationOutcome::NotPermitted);
assert!(reader.active_queries().await.is_ok());
```

- [ ] **Step 3: Run them.** `cargo test --manifest-path src-tauri/Cargo.toml --locked termination`. Expected: compile errors for the missing types.

- [ ] **Step 4: Add the identity fields** to the SQL in `diagnostics/postgres.rs`: `backend_start::text` and `xact_start::text`. For a blocker, return `backend_start` only when `a.backend_type = 'client backend'`, otherwise null, so background workers can never be offered.

- [ ] **Step 5: Implement `PostgresCatalog::terminate_session`** with this statement and `QUERY_TIMEOUT`. No row or `false` is `SessionChanged`; SQLSTATE `42501` is `NotPermitted`; other failures go through `catalog_error`.

```sql
SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
WHERE pid = $1 AND usename::text = $2 AND backend_start::text = $3
  AND xact_start::text IS NOT DISTINCT FROM $4
  AND backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid()
```

- [ ] **Step 6: Implement the command.** Order: `validate_id`; read `connections::profile_target` and refuse `read_only` with `This connection is read-only. Session termination is disabled.`; `validate_identity` for the fields, with the limits `cancel` uses; then `poll_catalog`. Its engine check returns `Session termination is available for PostgreSQL only.` for other engines. Register it in `lib.rs` after `cancel_active_query`.

- [ ] **Step 7: Update the UI fixtures.** Add `backendStartedAt: "2026-12-01 14:00:00+00"` and `transactionStartedAt: "2026-12-01 14:58:00+00"` to the session and its blocker, then regenerate IPC as in Global Constraints.

- [ ] **Step 8: Verify.** `cargo test --manifest-path src-tauri/Cargo.toml --locked termination` passes, `npm run typecheck:tests` passes, and `bash scripts/test-connections-live.sh --server live_postgres_termination` reports 3 passed.

- [ ] **Step 9: Commit** `feat: terminate a verified PostgreSQL session`.

---

### Task 2: Terminate session in the monitor

**Files:**
- Create: `src/queries/postgresDiagnostics.ts`, `tests/postgres-diagnostics.test.ts`
- Modify: `src/queries/monitor.ts`, `src/components/DatabaseDiagnostics.vue`, `tests/ui/database-diagnostics.spec.ts`

**Interfaces:**
- Consumes: `terminate_session`, `SessionIdentity`, `TerminationOutcome` from Task 1.
- Produces: `terminateSession(profileId: string, targetKey: string, session: SessionIdentity): Promise<TerminationOutcome>` in `monitor.ts`; `terminable(session: { pid: string; user: string; backendStartedAt: string | null }, readOnly: boolean): boolean` in `postgresDiagnostics.ts`.

- [ ] **Step 1: Write the unit test** `only visible client sessions on writable profiles can be terminated`.

```ts
const session = { pid: "741", user: "writer", backendStartedAt: "2026-12-01 14:00:00+00" };
expect(terminable(session, false)).toBe(true);
expect(terminable(session, true)).toBe(false);
expect(terminable({ ...session, backendStartedAt: null }, false)).toBe(false);
expect(terminable({ ...session, user: "" }, false)).toBe(false);
expect(terminable({ ...session, pid: "0" }, false)).toBe(false); // prepared transaction
```

- [ ] **Step 2: Write the WebKit tests.** Add a `terminate_session` mock that stores its arguments in `window.__terminated` and returns `state.termination` (default `"requested"`).
  - `an idle blocker can be terminated after confirmation`: on a writable profile click **Terminate session** in the blocker, expect `Terminate the session from writer (PID 741)? Its connection closes and any open transaction is rolled back.`, press Escape and expect no call, then repeat and confirm. Assert the stored `session` equals the fixture identity and the notice below appears.
  - `termination reports a changed session and a missing privilege`: assert both other notices.
  - `a waiting session and a read-only profile offer no termination`.

- [ ] **Step 3: Run** `npx vitest run tests/postgres-diagnostics.test.ts` and `npx playwright test tests/ui/database-diagnostics.spec.ts -g "terminat"`. Expected: FAIL.

- [ ] **Step 4: Implement.** Make the component's `pending` value carry `action: "cancel" | "terminate"` so both actions share one confirmation, Escape handling and generation guard. Show **Terminate session** on blockers and on rows of `transactions`, never on the waiting session. Confirmation buttons: **Keep session** and **Terminate session** (busy: **Terminating…**). Refresh after every outcome.

| Outcome | Notice |
| --- | --- |
| `requested` | `Termination requested. PostgreSQL rolls back any open transaction.` |
| `sessionChanged` | `That session has ended or started another transaction. Nothing was terminated.` |
| `notPermitted` | `This account cannot terminate that session.` |

- [ ] **Step 5: Verify.** Both commands from Step 3 pass, and so does the whole `database-diagnostics.spec.ts`, including the existing test that an idle blocker has no cancel action.

- [ ] **Step 6: Commit** `feat: end blocking and long-running sessions from diagnostics`.

---

### Task 3: Tables section

**Files:**
- Create: `src-tauri/src/metadata/diagnostics/postgres_tables.rs`, `src/components/PostgresDiagnostics.vue`
- Modify: `src-tauri/src/metadata/diagnostics/{mod,live_tests}.rs`, `src-tauri/src/metadata/monitor_tests.rs`, `src/queries/{monitor,postgresDiagnostics}.ts`, `src/components/DatabaseDiagnostics.vue`, `tests/postgres-diagnostics.test.ts`, `tests/ui/database-diagnostics.spec.ts`

**Interfaces — produces:**

```rust
// mod.rs
pub enum DiagnosticOrder { Size, DeadRows } // Task 4 adds TotalTime, MeanTime, Calls
// DiagnosticSection::Tables, DiagnosticData::Tables(PostgresTables)
// database_diagnostics gains a last argument `order: Option<DiagnosticOrder>`
// read_catalog(catalog: &mut Catalog, section, order) also takes it; read() passes None
// cfg(test) read_ordered(draft, password, tunnel, section, order) opens its own connection
// postgres_tables.rs
pub struct PostgresTables { pub estimated: bool, pub tables: Vec<PostgresTable> }
pub struct PostgresTable { pub schema: String, pub table: String,
    pub total_bytes: Option<String>, pub index_bytes: Option<String>,
    pub live_rows: String, pub dead_rows: String,
    pub vacuumed_ago_ms: Option<u64>, pub analyzed_ago_ms: Option<u64>, // ts type "number | null"
    pub autovacuum_off: bool }
pub(super) async fn read(client: &Client, order: DiagnosticOrder) -> Result<(PostgresTables, bool), String>
```

```ts
databaseDiagnostics(profileId, targetKey, section, order?: DiagnosticOrder)
deadShare(live: string, dead: string): string
agoText(ms: number | null): string
```

- [ ] **Step 1: Write the Rust tests.**
  - `diagnostics_reject_an_order_from_another_section` in `monitor_tests.rs`, without a server: `Blocking` with `Size` returns `This sort order is not available for this diagnostic.`
  - `live_postgres_tables_report_sizes_and_dead_rows`: create a table with `autovacuum_enabled = off`, insert 1,000 rows, delete 400, run `ANALYZE`. Statistics arrive asynchronously, so poll up to 10 seconds. Assert `dead_rows == "400"`, `autovacuum_off`, `total_bytes` equal to `pg_total_relation_size`, `analyzed_ago_ms.is_some()`, `vacuumed_ago_ms.is_none()`, `!estimated`, and that `DeadRows` puts this table before a larger table with no dead rows.
  - `live_postgres_tables_fall_back_to_estimates_behind_an_exclusive_lock`: another client runs `BEGIN; LOCK TABLE … IN ACCESS EXCLUSIVE MODE`. Call `read_catalog` on one `Catalog::Postgres` and assert the read finishes within 3 seconds with `estimated == true` and lists the locked table. After `ROLLBACK`, the same connection returns `estimated == false`, and `SHOW lock_timeout` returns `0`.

- [ ] **Step 2: Write the frontend tests.**

```ts
expect(deadShare("41000000", "9200000")).toBe("18%");
expect(deadShare("0", "0")).toBe("0%");
expect(deadShare("1000000", "1")).toBe("<1%");
expect(agoText(null)).toBe("Not recorded");
expect(agoText(30_000)).toBe("Less than a minute ago");
expect(agoText(3_600_000)).toBe("1 hour ago");
expect(agoText(518_400_000)).toBe("6 days ago");
```

  WebKit, with the mock also recording `args.order` in `state.orders`:
  - `tables show sizes, dead rows and maintenance ages`: rows with known, estimated and null sizes show `Estimated` and `Size unknown`.
  - `tables refresh only on demand`: with the clock installed, `fastForward(15000)` adds no call and the auto-refresh checkbox is absent. Returning to **Blocking sessions** restores it.
  - `a late reply for the previous order is ignored`: hold the `size` reply, choose **Dead rows**, release, and assert the dead-rows list stays.

- [ ] **Step 3: Run** `cargo test --manifest-path src-tauri/Cargo.toml --locked diagnostics`, `npx vitest run tests/postgres-diagnostics.test.ts` and `npx playwright test tests/ui/database-diagnostics.spec.ts -g "tables|late reply for the previous order"`. Expected: FAIL.

- [ ] **Step 4: Implement the exact read.** Run `BEGIN READ ONLY; SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '5s'`, then the query, then `ROLLBACK`. Return `Err` if `ROLLBACK` fails, so the connection is discarded. Source: `pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid`, keeping `relkind IN ('r','m')` and `relpersistence <> 't'`. Rank and limit in a subquery, then compute `pg_indexes_size`, and for `DeadRows` also `pg_total_relation_size`, only for the returned rows. Order nulls last, then by schema and name. Ages use `GREATEST(last_vacuum, last_autovacuum)`, and the same pair for analyze, against `clock_timestamp()`. Autovacuum state:

```sql
NOT pg_catalog.current_setting('autovacuum')::boolean OR EXISTS (
  SELECT 1 FROM pg_catalog.pg_options_to_table(c.reloptions) o
  WHERE CASE WHEN o.option_name = 'autovacuum_enabled' THEN NOT o.option_value::boolean ELSE false END)
```

  Keep the `CASE`: PostgreSQL may evaluate `AND` operands in any order, and casting another option such as `fillfactor=70` to boolean fails.

- [ ] **Step 5: Implement the fallback** for SQLSTATE `55P03` and `57014` only. Use the same columns and order outside the transaction, with sizes from the catalog. The grouped CTE keeps this linear on large schemas:

```sql
WITH index_pages AS (
  SELECT i.indrelid, sum(x.relpages::bigint)::bigint AS pages
  FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid GROUP BY i.indrelid)
-- own = index_pages of c.oid, toast = pg_class of c.reltoastrelid, toast_own = index_pages of toast
CASE WHEN c.relpages = 0 AND c.reltuples < 0 THEN NULL ELSE
  (c.relpages::bigint + COALESCE(own.pages, 0) + COALESCE(toast.relpages, 0) + COALESCE(toast_own.pages, 0))
  * pg_catalog.current_setting('block_size')::bigint END AS total_bytes
```

  Index bytes are `own.pages * block_size`, null under the same condition.

- [ ] **Step 6: Implement the UI.** Add the **Tables** tab for PostgreSQL. `DatabaseDiagnostics.vue` keeps one order per section, shows a **Sort by** select (**Size**, **Dead rows**), reloads through the existing generation guard when it changes, and hides auto-refresh for manual sections. `PostgresDiagnostics.vue` renders the rows with `formatByteCount` and `formatCount`. Copy:
  - Hint: `Tables and materialized views in this database. Row counts are PostgreSQL estimates.`
  - Estimated notice: `A table is locked or sizes took too long to read. Sizes are estimates from the last vacuum or analyze.`
  - Empty: `No tables in this database.`
  - Mark: `Autovacuum off`

- [ ] **Step 7: Verify.** Regenerate IPC, pass `None` in the two existing `database_diagnostics` calls in `monitor_tests.rs`, and rerun Step 3: PASS. Then run `bash scripts/test-connections-live.sh --server live_postgres_tables`: 2 passed.

- [ ] **Step 8: Commit** `feat: show PostgreSQL table sizes and vacuum health`.

---

### Task 4: Slow queries section

**Files:**
- Create: `src-tauri/src/metadata/diagnostics/postgres_statements.rs`
- Modify: `src-tauri/src/metadata/diagnostics/{mod,live_tests}.rs`, `scripts/test-connections-live.sh`, `src/queries/postgresDiagnostics.ts`, `src/components/{PostgresDiagnostics,DatabaseDiagnostics,SessionMonitor}.vue`, `src/App.vue`, `tests/postgres-diagnostics.test.ts`, `tests/ui/database-diagnostics.spec.ts`

**Interfaces:**
- Consumes: `DiagnosticOrder`, `read_ordered`, the per-section order and `PostgresDiagnostics.vue` from Task 3; `redact::for_history` from `queries/redact.rs`; `quote_identifier` from `metadata/objects`.
- Produces:

```rust
pub enum StatementAvailability { Ready, NotInstalled, NotLoaded, NotPermitted }
pub struct SlowQueries { pub availability: StatementAvailability,
    pub collecting_for_ms: Option<u64>, pub statements: Vec<SlowStatement> }
pub struct SlowStatement { pub query_id: Option<String>, pub user: String, pub calls: String,
    pub total_ms: f64, pub mean_ms: f64, pub rows: String,
    pub query: Option<String>,  // None when the server hides the text
    pub text_complete: bool }   // full, visible and unredacted
fn statements_sql(schema: &str, exec_columns: bool, order: DiagnosticOrder) -> Result<String, String>
fn statement_text(raw: &str) -> (Option<String>, bool)
```

  `PostgresDiagnostics.vue`, `DatabaseDiagnostics.vue` and `SessionMonitor.vue` each emit `console: [sql: string]`. `SessionMonitor` adds the profile: `console: [profile: ConnectionProfile, sql: string]`.

- [ ] **Step 1: Write the Rust unit tests.**

```rust
// older extension versions name the columns total_time and mean_time
assert!(statements_sql("extensions", true, TotalTime).unwrap().contains("\"extensions\".pg_stat_statements"));
assert!(statements_sql("public", true, MeanTime).unwrap().contains("ORDER BY s.mean_exec_time DESC"));
assert!(statements_sql("public", false, MeanTime).unwrap().contains("ORDER BY s.mean_time DESC"));
assert!(statements_sql("public", true, Size).is_err());
assert_eq!(statement_text("SELECT $1"), (Some("SELECT $1".into()), true));
assert_eq!(statement_text("<insufficient privilege>"), (None, false));
assert!(!statement_text("ALTER ROLE a PASSWORD 'secret'").0.unwrap().contains("secret"));
assert!(!statement_text("ALTER ROLE a PASSWORD 'secret'").1);
let (text, complete) = statement_text(&"x".repeat(16_385));
assert_eq!((text.unwrap().len(), complete), (16_384, false));
```

- [ ] **Step 2: Prepare the live runner.** Append `-c shared_preload_libraries=pg_stat_statements` to the PostgreSQL 16 `docker run`. Start the PostgreSQL 15 container, which stays without the library, also when the filter matches `live_pg15_statistics_report_an_unloaded_extension`.

- [ ] **Step 3: Write the live tests.**
  - `live_postgres_statements_rank_queries_from_a_custom_schema`: assert `NotInstalled` first. Create the extension in a new schema, call `pg_stat_statements_reset()`, run `SELECT pg_sleep(0.2)` once and `SELECT 1` twenty times. Assert the first row by `TotalTime` contains `pg_sleep`, the first by `Calls` contains `SELECT $1`, and `collecting_for_ms.is_some()`. Create a second database, run a distinct statement there, and assert it is absent. Drop the extension, schema and database.
  - `live_postgres_statements_hide_other_users_text`: a plain role gets `limited_visibility == true` and a row with `query == None` and `text_complete == false`.
  - `live_pg15_statistics_report_an_unloaded_extension`: `CREATE EXTENSION` succeeds, and the read returns `NotLoaded`.

- [ ] **Step 4: Write the frontend tests.**

```ts
expect(statementTime(0.042)).toBe("0.04 ms");
expect(statementTime(12.34)).toBe("12.3 ms");
expect(statementTime(1_500)).toBe("1.5 s");
expect(statementTime(90_000)).toBe("1m 30s");
expect(statementTime(18_720_000)).toBe("5h 12m");
```

  WebKit:
  - `slow queries open in a console without running`: click **Open in console**, expect the monitor to close, a tab `Slow query` bound to Warehouse and `analytics` with `SELECT * FROM events WHERE id = $1`, and no `execute_query` call.
  - `incomplete or hidden query text cannot be opened`: the row shows `Query text hidden from this account` and has no **Open in console**.
  - `slow queries explain each unavailable state`: one assertion per message below.

- [ ] **Step 5: Run** `cargo test --manifest-path src-tauri/Cargo.toml --locked postgres_statements`, `npx vitest run tests/postgres-diagnostics.test.ts` and `npx playwright test tests/ui/database-diagnostics.spec.ts -g "slow quer|query text"`. Expected: FAIL.

- [ ] **Step 6: Implement the read.** Find the extension's schema through `pg_extension` and `pg_namespace`; no row is `NotInstalled`. In the same query use `pg_attribute` to test for `total_exec_time`, and `pg_class` to test for `pg_stat_statements_info`. Filter by the current database's OID, join `pg_roles` for the user, and read `left(query, 16385)`. Break ties by `queryid`. When the info view exists, derive `collecting_for_ms` from `stats_reset`. SQLSTATE `55000` is `NotLoaded`, `42501` is `NotPermitted`, anything else is `Err("PostgreSQL could not read query statistics.")`. `limited_visibility` uses the superuser or `pg_read_all_stats` check already in `diagnostics/postgres.rs`; move that check into a shared function.

- [ ] **Step 7: Implement the UI.** Tab order: **Blocking sessions**, **Long transactions**, **Slow queries**, **Tables**. **Slow queries** is a manual section with orders **Total time**, **Mean time**, **Calls**. Show SQL with `ExpandableSql`. In `App.vue`, handle `console` with `openConsole({ profile, database: profile.database, sql, title: "Slow query" })`; `SessionMonitor` closes itself first. Copy:

| State | Text |
| --- | --- |
| Hint | `Statements recorded by pg_stat_statements in this database.` followed by `Collected for {duration}.` when known |
| `notInstalled` | `pg_stat_statements is not installed in this database. After the library is preloaded, an administrator can run CREATE EXTENSION pg_stat_statements.` |
| `notLoaded` | `pg_stat_statements is installed but not loaded. Add it to shared_preload_libraries and restart the server. Managed services set this in their parameter settings.` |
| `notPermitted` | `This account cannot read pg_stat_statements.` |
| Empty | `No statements recorded for this database yet.` |
| Limited visibility | `Limited visibility: query text from other users is hidden.` |

- [ ] **Step 8: Verify.** Regenerate IPC and rerun Step 5: PASS. Then run `bash scripts/test-connections-live.sh --server live_postgres_statements` (2 passed) and `bash scripts/test-connections-live.sh --server live_pg15_statistics` (1 passed).

- [ ] **Step 9: Commit** `feat: rank slow PostgreSQL queries from pg_stat_statements`.

---

### Task 5: Documentation and full verification

**Files:** Modify `README.md`.

- [ ] **Step 1: Update the monitor paragraph** in the README's Editor section. Rename **Database monitor…** to **Session monitor…**, which is the label the app uses. Replace `Diagnostics never cancel work or change server settings.` with a description of **Terminate session** and its checks, **Slow queries** with its extension requirement, and **Tables** with estimated sizes. State that the two new sections refresh on demand. Extend the **History and monitoring** feature bullet to match.

- [ ] **Step 2: Run everything.** `npm run check:all` exits 0. `bash scripts/test-connections-live.sh --server` passes, which also shows that the preload setting does not disturb the other live tests.

- [ ] **Step 3: Check the built app** with `npm run tauri dev` against a disposable PostgreSQL. Block one console with another, terminate the blocker, and confirm that its tab reports lost session state on the next run. Look at both new sections in the dark and light themes at the minimum window size. Record anything not checked.

- [ ] **Step 4: Commit** `docs: describe PostgreSQL diagnostics and session termination`.
