# Plan 013: Saved queries — name a query, find it again, open it in a tab

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 3425db4..HEAD -- src-tauri/src/lib.rs src-tauri/src/test_app.rs src-tauri/src/history/ src/App.vue src/components/QueryControls.vue src/components/QueryHistory.vue src/queries/history.ts docs/architecture/IPC-CONTRACT.md README.md`
> Plans 009–012 may have touched some of these files. Compare only the excerpts
> below. A mismatch in them is a STOP condition.

## Status

- **Priority**: P3
- **Effort**: L (a new Rust store with four commands, plus a dialog)
- **Risk**: LOW (new, additive feature; no existing behaviour changes)
- **Depends on**: none. If plan 011 has landed, its command-count update in
  `IPC-CONTRACT.md` comes first; recount instead of assuming.
- **Category**: direction
- **Planned at**: commit `3425db4`, 2026-10-25

## Why this matters

SonicDB has query history, but nothing a user can keep on purpose: there is
no saved query, snippet or favourite anywhere in `src/` or `src-tauri/src/`.
History is the wrong place for it. It is a log, evicted after 90 days
(`src-tauri/src/history/store.rs:11`) and after 2,000 entries per connection
(line 34), and with plan 009 it removes passwords. "Favorites" is the last
uncommitted Candidate M3 item in `ROADMAP.md`. The maintainer has asked for
this feature. After this plan, a user can save the current query under a
name, either for one connection or for any connection. They can search
saved queries by name or text and open one in a new tab bound to its
connection. They can also save a statement straight from History.

## Current state

The feature copies the shape of query history, which is the closest existing
feature. Read these files before starting:

- `src-tauri/src/history/mod.rs` (158 lines) — the pattern for the Rust side:
  - `HistoryState(Arc<Mutex<()>>)` (line 22) serializes every operation.
  - `with_history(app, gate, action)` (lines 31-48) opens the store on a
    blocking worker under `app_data_dir()/history`.
  - Commands `query_history_page`, `query_history_sql` and
    `query_history_clear` (lines 115-158) validate ids with
    `crate::connections::model::validate_id` and delegate to the store.
- `src-tauri/src/history/store.rs` (843 lines) — the pattern for the store:
  - `HistoryStore::open` (lines 128-176): directory 0700, file 0600,
    `busy_timeout`, `secure_delete = ON`, versioned schema via
    `PRAGMA user_version`, and refusal of a later version.
  - `PREVIEW_BYTES = 4096` (line 13): pages carry a preview, and the full text
    is fetched by id (`sql(id)`).
  - Search with a bounded filter (`MAX_FILTER = 256`, line 17). `page()`
    compares Unicode-lowercased strings with `contains`; `%` and `_` are
    ordinary characters. Reuse that behavior for the bounded saved-query list.
  - Tests at lines 403+ (`tempfile::tempdir()`, a fixed `NOW`, profile ids as
    UUID strings).
- `src-tauri/src/lib.rs:169-176` — state registration
  (`.manage(history::HistoryState::default())`) and `mod history;` at line 3.
  The command list is in `tauri::generate_handler![…]`, with the history
  commands as `history::query_history_page` etc.
- `src-tauri/src/test_app.rs:31-41` — `mock_app_with_ssh` registers the same
  states for wiring tests. A new state must be added there too.
- `src/queries/history.ts` — the frontend API pattern: `historyAvailable()`,
  `desktopOnly()`, and `historyApi` built on `invokeCommand`
  (`../ipc/commands`).
- `src/components/QueryHistory.vue` (236 lines) — the dialog pattern: a
  `<dialog>` opened with `showModal()` through an exposed `open()`, a
  connection scope `<select>`, a debounced search, per-row actions, a
  `notice` line, and `profileName()` falling back to "Removed connection".
- `src/App.vue`:
  - line 30 imports `QueryHistory`. Lines 139-140:
    `const historyDialog = useTemplateRef<InstanceType<typeof QueryHistory>>("history");`
  - line 475: `const activeSql = computed(() => activeTab.value.state.doc.toString());`
    `activeTab.value.state.selection.main` gives the selection
    (`from`, `to`, `empty`).
  - lines 520-536: `recallIntoNewTab(sql, entry)` opens a tab with `add(sql)`
    and binds it with `sessions.select(tab.id, profileId, database)`, or
    explains with `sessions.note(tab.id, "…")` why it could not.
    `add(sql, title)` also accepts a title (line 570).
  - line 766: `@history="historyDialog?.open()"` on `QueryControls`.
  - lines 949-955: `<QueryHistory … @recall="recallIntoNewTab" />`.
- `src/components/QueryControls.vue:471-478` — the History button:

  ```vue
  <button v-if="QUERY_HISTORY_VISIBLE" class="secondary-button" @click="emit('history')">
    History
  </button>
  ```

  Its emits are declared at line 46.
- `tests/ui/history.spec.ts` — the WebKit pattern: a typed profile literal,
  then `page.addInitScript` installing `window.__TAURI_INTERNALS__.invoke`
  that answers each command. Copy its setup.
- `tests/history-ipc.test.ts` — the pattern for an IPC boundary test with
  `vi.mock("@tauri-apps/api/core")`.
- IPC generation: Rust types exported with
  `#[cfg_attr(test, derive(ts_rs::TS), ts(export))]` land in
  `src/ipc/generated/`, and `node scripts/generate-ipc.mjs` adds every
  registered command to `src/ipc/generated/commands.ts`.
  `docs/architecture/IPC-CONTRACT.md:4` states the command count.

Conventions: comments say *why* in full sentences. User-facing text is plain
English (`AGENTS.md`). Rust tests sit in `#[cfg(test)] mod tests` in the same
file. Vue components use `<script setup lang="ts">`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Rust tests (filter) | `cargo test --manifest-path src-tauri/Cargo.toml --locked saved_queries` | all pass |
| All Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Regenerate IPC | `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs` | exit 0 |
| IPC drift check | `node scripts/check.mjs --ipc` | exit 0 after committing |
| Frontend | `npm run test`, `npm run typecheck:tests`, `npm run build`, `npm run format:check` | exit 0 |
| Rust lint | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| WebKit | `npm run test:ui -- saved-queries.spec.ts history.spec.ts` | all pass |
| Everything | `npm run check:all` | exit 0 |

Every `cargo test` rewrites `src/ipc/generated/`; follow it with
`node scripts/generate-ipc.mjs`.

## Scope

**In scope**:

- `src-tauri/src/saved_queries/mod.rs`, `src-tauri/src/saved_queries/store.rs` (create)
- `src-tauri/src/lib.rs` (`mod`, `.manage`, four commands)
- `src-tauri/src/test_app.rs` (`.manage` for wiring tests)
- `src/ipc/generated/*` (new generated files and `commands.ts`, regenerated)
- `src/queries/savedQueries.ts` (create)
- `src/components/SavedQueries.vue` (create)
- `src/components/QueryControls.vue` (one button, one emit)
- `src/components/QueryHistory.vue` (one row action, one emit)
- `src/App.vue` (dialog mount, two handlers)
- `tests/saved-queries-ipc.test.ts` (create), `tests/ui/saved-queries.spec.ts` (create),
  `tests/ui/history.spec.ts` (one test for the new row action)
- `README.md` (a short "Saved queries" paragraph), `docs/architecture/IPC-CONTRACT.md` (count)
- `plans/README.md`

**Out of scope**:

- Folders, tags, sharing, export or import of saved queries, and keyboard
  shortcuts. See Maintenance notes.
- Changing `history/` code. Copy patterns from it, do not refactor it into a
  shared helper.
- Template parameters inside saved SQL.
- Any behaviour when a profile is deleted. Saved queries stay and show
  "Removed connection", as History does. No cleanup hook in
  `delete_connection`.

## Git workflow

- Branch: `advisor/013-saved-queries`
- Commit per step, conventional subjects (`feat: add saved queries`), each
  body ending with a `Validation:` paragraph.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: The store

Create `src-tauri/src/saved_queries/store.rs`.

Schema (`user_version = 1`), in file `saved_queries.sqlite3`:

```sql
CREATE TABLE saved_queries (
  id TEXT PRIMARY KEY NOT NULL,      -- UUID
  name TEXT NOT NULL,
  sql TEXT NOT NULL,
  profile TEXT,                      -- NULL: any connection
  target_key TEXT,                   -- original route; NULL: unknown/unbound
  database TEXT NOT NULL,            -- '' : the connection's default database
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX saved_queries_name ON saved_queries (name COLLATE NOCASE);
```

Types (all `Serialize`, `#[serde(rename_all = "camelCase")]`,
`#[cfg_attr(test, derive(ts_rs::TS), ts(export))]`; numeric `u64` fields get
`#[cfg_attr(test, ts(type = "number"))]` as in `history/store.rs:59-71`):

- `SavedQuerySummary { id, name, profile_id: Option<String>, target_key: Option<String>, database, sql_preview, sql_truncated, created_at_ms, updated_at_ms }`
- `SavedQueryDraft` (`Deserialize`, `deny_unknown_fields`):
  `{ id: Option<String>, name, sql, profile_id: Option<String>, target_key: Option<String>, database }`

Constants: `PREVIEW_BYTES = 4096`, `MAX_FILTER = 256`, `MAX_QUERIES = 1_000`,
`MAX_SQL_BYTES = 1024 * 1024` (the same 1 MiB a submission may have), and
`MAX_NAME_BYTES = 128`. Store errors use one
`STORAGE_ERROR = "Saved queries are unavailable."`. Validation errors are
specific.

`SavedQueryStore` methods:

- `open(directory, …)` — copy `HistoryStore::open` exactly for permissions,
  `busy_timeout`, `secure_delete` and the version rule (0 → create;
  1 → nothing; anything else → `Err(STORAGE_ERROR)`). There is no retention
  sweep.
- `list(profile: Option<&str>, filter: &str) -> Result<Vec<SavedQuerySummary>, String>`:
  with a profile, return rows where `profile IS NULL OR profile = ?`; without
  one, return all rows. A non-empty filter matches `name` or `sql`,
  case-insensitively using Unicode lowercase plus `contains`, as History
  does, so `%` and `_` remain literal. Order by `name COLLATE NOCASE, updated_at_ms DESC`. Previews are cut
  on a character boundary (reuse the logic of history's `cut()`; copy it,
  do not import a private function).
- `sql(id: &str) -> Result<String, String>` — the full text, or
  `"This saved query no longer exists."`.
- `save(draft: SavedQueryDraft, now_ms: u64) -> Result<SavedQuerySummary, String>`:
  - Validate: the name is trimmed, then 1..=128 bytes with no control
    characters (`crate::connections::model::validate_identity("Name", …, 128)`
    does exactly this). The SQL is non-empty after trimming and at most
    `MAX_SQL_BYTES`. A `profile_id` is a valid UUID (`validate_id`). The
    database is at most 256 bytes with no control characters (it may be
    empty).
  - A connection-bound save captures the source target fingerprint. Saving
    from History preserves `entry.targetKey`, including `null` for legacy
    entries, rather than substituting the current profile target. Saving from
    the editor uses the tab's confirmed binding target. Any-connection saves
    carry no target key. Preserve the key on rename.
  - `id: None` → insert with a new `uuid::Uuid::new_v4()` and
    `created_at_ms = updated_at_ms = now_ms`. Refuse when the table already
    has `MAX_QUERIES` rows:
    `"You have 1,000 saved queries. Delete some before saving more."`.
  - `id: Some` → update name, sql, profile and database, plus
    `updated_at_ms`. Keep `created_at_ms`. An unknown id gives
    `"This saved query no longer exists."`.
- `delete(id: &str) -> Result<(), String>` — idempotent.

Tests (bottom of the file, `tempfile::tempdir()`): a round trip of every
field; update keeps `created_at_ms` and changes `updated_at_ms`; scope rules
(a query saved for profile A is listed for A and for "all", not for B; an
any-connection query is listed for every profile); the filter matches name
and SQL case-insensitively and treats `%` and `_` literally; preview
truncation sets `sql_truncated`; empty or whitespace names and SQL are
refused; a 129-byte name is refused; the 1,001st insert is refused (use a
loop); delete twice is fine; a file with `user_version = 2` is refused; the
file mode is `0o600` (`std::os::unix::fs::PermissionsExt`).

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked saved_queries`
→ all pass, then `node scripts/generate-ipc.mjs`.

### Step 2: Commands and registration

Create `src-tauri/src/saved_queries/mod.rs`, modelled on `history/mod.rs`:
`SavedQueriesState(Arc<Mutex<()>>)`, `with_store(app, gate, action)` opening
`app_data_dir()/saved-queries`, and four commands:

- `saved_query_list(profile_id: Option<String>, filter: Option<String>) -> Vec<SavedQuerySummary>`
- `saved_query_sql(id: String) -> String`
- `saved_query_save(draft: SavedQueryDraft) -> SavedQuerySummary`
- `saved_query_delete(id: String) -> ()`

Validate ids with `validate_id` before opening the store, as the history
commands do.

In `lib.rs`: `mod saved_queries;`,
`.manage(saved_queries::SavedQueriesState::default())`, and the four commands
in `generate_handler!` after the history commands. In `test_app.rs`, add the
same `.manage(…)` next to `HistoryState`.

Add one wiring test in `saved_queries/mod.rs`
(`#[cfg(test)] mod wiring_tests`, using `crate::test_app::mock_app()`):
save through `saved_query_save`, list through `saved_query_list(None, None)`,
read the SQL through `saved_query_sql`, delete, list again (empty).

Regenerate IPC and update the command count in
`docs/architecture/IPC-CONTRACT.md:4`. Count the entries in
`generate_handler!`; do not assume.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked saved_queries`
→ all pass. After `node scripts/generate-ipc.mjs`,
`grep -c "saved_query_" src/ipc/generated/commands.ts` → at least 4.
`git status --short src/ipc/generated` shows `commands.ts` plus new
`SavedQuerySummary.ts` and `SavedQueryDraft.ts` only.

### Step 3: Frontend API

Create `src/queries/savedQueries.ts`, modelled on `src/queries/history.ts`:
the `SavedQuerySummary` and `SavedQueryDraft` interfaces (hand-written, as
history does, so `tests/ipc-contract.test.ts`-style checks can compare them),
`savedQueriesAvailable = () => isTauri()`, and
`savedQueriesApi = { list, sql, save, delete }`. Each call starts with the
same desktop-only guard ("Saved queries are available in the desktop app.").

Create `tests/saved-queries-ipc.test.ts`, modelled on
`tests/history-ipc.test.ts`: `list` passes `{ profileId, filter }` and
returns what Rust sends; `save` passes `{ draft }`; and with `isTauri`
mocked to `false`, every call rejects with the desktop-only message.

**Verify**: `npm run test -- saved-queries-ipc` → pass; `npm run typecheck:tests` → exit 0.

### Step 4: The dialog

Create `src/components/SavedQueries.vue`, modelled on `QueryHistory.vue`
(same `<dialog>`, `history-*`-style classes; reuse the existing history CSS
classes where they fit, or add a small scoped block):

- Props: `profiles: ConnectionProfile[]`, `profileId: string` (the active
  tab's connection, empty when none), `database: string`,
  `targetKey: string | null` (from `getBinding(activeId.value)`, never from a
  newly edited profile). Snapshot these props into local source state in
  `open()`. `openToSave` sets the same source state from its arguments.
- Exposed: `open()` (list mode) and `openToSave(sql: string, profileId: string, database: string, targetKey: string | null)`
  (opens with the save form pre-filled).
- Emits: `open: [sql: string, query: SavedQuerySummary]`.
- Top section, **Save current query**: a "Name" input, a checkbox
  "Only for this connection" (checked by default when `profileId` is set,
  hidden when it is not), and a **Save** button. The SQL comes from the
  `sql` passed to `openToSave`, or from a `currentSql` prop when the user
  opened the dialog with the toolbar. Add `currentSql: string` to the props.
  Saving calls `savedQueriesApi.save({ id: null, name, sql, profileId: only ? profileId : null, database: only ? database : "", targetKey: only ? sourceTargetKey : null })`,
  shows `"Saved."` in the notice line, and reloads the list.
- Below: a scope select ("This connection" / "All connections", the history
  dialog's control), a debounced search (180 ms, as history), and the list.
  Each row shows the name, "Any connection" or the connection name (or
  "Removed connection"), the database when set, and the first lines of
  `sqlPreview` in the history row's `<pre>`-style element.
- Row actions: **Open** (fetch the full SQL with `sql(id)`, emit `open`,
  close), **Copy** (`writeClipboardText(savedQueriesApi.sql(id))`; pass the
  promise, as `QueryHistory.vue`'s `copy` does), **Rename** (an inline text
  input, saved with `save({ id, name, sql: await sql(id), profileId, targetKey, database })`),
  and **Delete** (a confirm step in the row, as history's "Clear" uses
  `confirming`).
- Fence asynchronous actions with an open/close lifecycle token distinct from
  list-request generations. A read completing after Close must not open a tab,
  overwrite a newer save source, or close a reopened dialog. Apply the same
  guard to History's **Save…** action.
- When `!savedQueriesAvailable()`, show "Saved queries are available in the
  desktop app." and nothing else, as history does.

**Verify**: `npm run typecheck:tests && npm run build` → exit 0.

### Step 5: Wire it into the workbench

1. `QueryControls.vue`: next to the History button, add
   `<button class="secondary-button" @click="emit('savedQueries')">Saved</button>`
   and declare `savedQueries: []` in `defineEmits`.
2. `App.vue`:
   - import `SavedQueries` and add
     `const savedQueriesDialog = useTemplateRef<InstanceType<typeof SavedQueries>>("savedQueries");`
     next to `historyDialog`;
   - add `const saveableSql = computed(() => { const state = activeTab.value.state; const range = state.selection.main; return range.empty ? state.doc.toString() : state.sliceDoc(range.from, range.to); });`
     with a one-line comment: a selection is what the user means to keep,
     otherwise the whole tab;
   - on `QueryControls`, add `@saved-queries="savedQueriesDialog?.open()"`;
   - mount
     `<SavedQueries ref="savedQueries" :profiles="profiles" :profile-id="session.profileId" :database="<the tab's database>" :current-sql="saveableSql" @open="openSavedQuery" />`
     next to `<QueryHistory>`. For the database, use the same source that
     `sessions.select` receives elsewhere in `App.vue`. Search for
     `session.value.database` or the snapshot's database. If there is no
     single obvious field, resolve it from the session snapshot; never silently
     substitute the connection default for a known active database.
   - Preserve old tab bindings when another session changes: the binding
     watcher must not certify a stale tab against a newly edited profile.
   - For a connected ClickHouse session, preserve `currentDatabase: null` as
     unknown; saved sources and inherited tabs stay unbound until a database
     can be chosen explicitly.
   - add `openSavedQuery(sql, query)`, modelled on `recallIntoNewTab`:
     `const tab = add(sql, query.name);` then:
     - for `query.profileId` set and present in `profiles`, bind only when
       `query.targetKey` is non-null and equals the current profile target;
       otherwise leave the tab unbound with the same route-mismatch notice
       as History. Do not replace an unknown historic target at save time;
     - for a matching target, use
       `sessions.select(tab.id, query.profileId, query.database)`;
     - for `query.profileId` set but missing →
       `sessions.note(tab.id, "The connection this query was saved for has been removed. Choose one before running it.")`;
     - for an any-connection query, if the previously active tab had a
       connection, capture its profile, effective database and target
       **before** `add`. Bind the new tab to that same database only while
       its route still matches the profile; otherwise leave it unbound.
3. `QueryHistory.vue`: add a **Save…** row action next to Copy. It fetches
   `history.sql(entry.id)` and emits `save: [sql: string, entry: HistoryEntry]`.
   In `App.vue`, handle it with
   `@save="(sql, entry) => savedQueriesDialog?.openToSave(sql, entry.profileId, entry.database, entry.targetKey)"`.
   Close the history dialog first (it already closes itself on recall; do
   the same on save).

**Verify**: `npm run typecheck:tests && npm run build && npm run test` → exit 0.

### Step 6: WebKit tests

Create `tests/ui/saved-queries.spec.ts`, copying the setup of
`tests/ui/history.spec.ts` (profile literal, `addInitScript` native mock).
The mock keeps an in-memory array and answers `saved_query_list`,
`saved_query_sql`, `saved_query_save` and `saved_query_delete`, plus the
commands the workbench needs at startup (copy them from history.spec's mock).
Tests:

1. Type `SELECT 1;` in the editor, click **Saved**, enter the name
   "Daily count", and save. The list shows "Daily count", and the mock
   received `profileId: null` when no connection is selected.
2. With a saved query bound to `profile-1`, click **Open**. A new tab titled
   "Daily count" contains the SQL, and its toolbar shows the "Warehouse"
   connection.
3. Rename, then delete with confirmation. The list is empty.
4. Search narrows the list (assert the `filter` the mock received).
5. Edit a profile's server after saving: Open leaves the query unbound.
6. Save an old History entry after its profile target changes: the original
   fingerprint survives save/rename/open and the query remains unbound.
7. Legacy History entries with no target stay unbound after saving.
8. Open an any-connection query from a tab using a non-default database:
   profile and database are preserved. A stale active route is not rebound.

In `tests/ui/history.spec.ts`, add one test: the **Save…** action on a history
row opens the saved-queries dialog with the name field focused, and saving
sends the history entry's SQL.

**Verify**: `npm run test:ui -- saved-queries.spec.ts history.spec.ts` → all pass.

### Step 7: README and full gate

Add a short "Saved queries" paragraph to the README's "Query sessions" or
history section:

> **Saved** keeps a query under a name, for one connection or for any. A
> selection is saved if there is one, otherwise the whole tab. Search covers
> names and SQL; **Open** puts the query in a new tab on its connection.
> Saved queries live in the application data directory beside history, are
> never evicted, and are kept when a connection is deleted.

Also add `saved-queries` to the README's uninstall sentence that lists
"Profiles, history and settings".

**Verify**: `npm run check:all` → exit 0 (if WebKit cannot run here, run the
rest and say so).

## Test plan

- Rust: store rules (11 cases in Step 1) and one wiring test through the
  commands.
- Vitest: API boundary and desktop-only guard.
- WebKit: save, open-and-bind, rename/delete, search, save-from-history.
- Pattern files: `history/store.rs` tests, `tests/history-ipc.test.ts`,
  `tests/ui/history.spec.ts`.

## Done criteria

- [x] `npm run check:all` exits 0 (or all but WebKit, stated)
- [x] `cargo test … saved_queries` passes with at least 12 tests
- [x] `grep -n "saved_queries::" src-tauri/src/lib.rs` shows the state and
      four commands
- [x] `git diff 3425db4 -- src-tauri/src/history/` shows no change made by
      this plan (plan 009 may have changed it before)
- [x] `node scripts/check.mjs --ipc` exits 0 after committing
- [x] `plans/README.md` status row updated

## STOP conditions

- `HistoryStore::open` or `with_history` differ from the excerpts in a way
  that makes them a poor template (for example, history moved to a shared
  database file).
- `add(sql, title)` or `sessions.select` / `sessions.note` no longer exist
  with those shapes in `App.vue`.
- The generated contract check (`tests/ipc-contract.test.ts`, run by
  `npm run typecheck:tests`) needs changes outside the saved-query types.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Deliberately deferred: folders or tags, export and import (JSON), a
  keyboard shortcut, and an "Update with current SQL" action. Rename plus
  save-new covers editing for a first version. Add these once usage shows
  the need, per `ROADMAP.md`'s Scope Rule.
- If plan 009 (history redaction) has landed, a statement saved from History
  carries the redaction marker in place of a password. That is intended: the
  saved copy should not hold the secret either.
- The store is never swept. `MAX_QUERIES` bounds it. If that limit is
  raised, keep previews in the list and full text by id, so the dialog stays
  small.
- Reviewers: check that opening an any-connection query never binds to a
  connection the user did not have active, and that nothing runs on open.
