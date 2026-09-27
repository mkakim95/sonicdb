# Plan 005: Extract App.vue's table-route check and edit-mode start into single helpers

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat 898d48d..HEAD -- src/App.vue src/metadata/tableData.ts src/editor/workspace.ts src/connections/types.ts`
> `src/App.vue` changes often. If it changed, re-locate each excerpt below by
> its code (the line numbers are approximate) and continue only if every
> excerpt is still present word for word. Otherwise STOP.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED. `App.vue` orchestrates tabs, sessions and table edits, and it has no unit tests (only WebKit tests).
- **Depends on**: none
- **Category**: tech-debt
- **Planned at**: commit `898d48d`, 2026-09-27

## Why this matters

`src/App.vue` is the most frequently changed file in the repository (38
commits between 2026-09-15 and 2026-09-27). Its `<script setup>` block is
about 975 lines. The same two decisions are written out by hand in several
places:

- **"Does this saved table page still belong to this connection route?"**
  appears 4 times, and the copies have already drifted apart. Only the CSV
  import copy also checks `binding.profileId === profile.id`.
- **"Start editing a table page as far as its connection allows"** is copied
  3 times.

A change to either rule, such as a new engine or a new read-only reason, has
to touch every copy, and a missed copy becomes a silent bug. After this plan
the route check is a pure function with unit tests, the edit start is one
function, and every call site keeps its current behaviour.

## Current state

Relevant types:

- `src/editor/workspace.ts:32`:
  ```ts
  export interface ConsoleBinding {
    profileId: string;
    database: string;
    targetKey: string;
  }
  ```
  A saved binding always has a non-empty `targetKey` (validated in
  `src/editor/workspace.ts:~107`).
- `src/connections/types.ts:~47`: `ConnectionProfile extends ConnectionDraft`
  with `targetKey?: string` (computed by Rust) and `readOnly`, `engine`,
  `database`, `id`.
- `src/metadata/tableData.ts:41`: `TableSource { nodeId; from; engine; title; database }`.
- `src/queries/tableTabSnapshot.ts:9`: `TableTabSnapshot { engine; nodeId; sql; size; offset; filter; order }`.
- `src/metadata/tableData.ts:17`: `parseRelationId(id): RelationRef | null`
  (`.database` is the relation's database).

The four route checks in `src/App.vue`:

**A (~lines 195–220), restoring bindings when profiles load:**
```ts
    const profile = available.find((item) => item.id === binding.profileId);
    const table = getTable(tab.id);
    const relation = table ? parseRelationId(table.nodeId) : null;
    const tableMatches =
      !table ||
      (profile?.engine === table.engine &&
        (table.engine !== "postgresql" ||
          relation?.database === (binding.database || profile?.database)));
    if (
      profile?.targetKey &&
      profile.targetKey === binding.targetKey &&
      tableMatches
    )
```

**B (~lines 612–630), `loadRestoredPage`:**
```ts
  if (
    !page ||
    !profile ||
    !binding ||
    profile.targetKey !== binding.targetKey ||
    profile.engine !== page.source.engine ||
    (profile.engine === "postgresql" &&
      parseRelationId(page.source.nodeId)?.database !==
        (binding.database || profile.database)) ||
    !canRunQuery(sessions.get(id), desktop, !!getState(id)?.doc.length)
  )
    return;
```

**C (~lines 699–712), the result watcher:**
```ts
    if (
      !profile ||
      !binding ||
      profile.targetKey !== binding.targetKey ||
      profile.engine !== page.source.engine ||
      (profile.engine === "postgresql" &&
        parseRelationId(page.source.nodeId)?.database !==
          (binding.database || profile.database))
    )
      return;
```

**D (~lines 815–831), `activeCsvTarget`:**
```ts
  if (
    !page ||
    !profile ||
    !binding ||
    profile.engine !== "postgresql" ||
    profile.readOnly ||
    !profile.targetKey ||
    binding.targetKey !== profile.targetKey ||
    binding.profileId !== profile.id ||
    parseRelationId(page.source.nodeId)?.database !==
      (binding.database || profile.database)
  )
    return null;
```

The three edit-mode starts:

- **E1 (~lines 598–601), inside `onOpened`:**
  ```ts
      if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
      else if (profile.engine === "postgresql")
        void edits.load(id, profile.id, source.nodeId, source.from);
      else edits.readonly(id, "ClickHouse tables are read-only here.");
  ```
- **E2 (~lines 640–645), inside `loadRestoredPage`:**
  ```ts
    if (!edits.tabs[id]) {
      if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
      else if (profile.engine === "postgresql")
        await edits.load(id, profile.id, page.source.nodeId, page.source.from);
      else edits.readonly(id, "ClickHouse tables are read-only here.");
    }
  ```
- **E3 (~lines 713–716), in the result watcher:** the same as E1, but using
  `page.source.nodeId` and `page.source.from`.

`edits.load(id, profileId, nodeId, from)` is `async` and returns
`Promise<void>` (`src/queries/useTableEdits.ts:122`).
`edits.readonly(id, reason)` is synchronous.

Why the existing differences are safe to unify:
- `targetKey` truthiness: B and C compare `profile.targetKey !== binding.targetKey`,
  and `binding.targetKey` is never empty, so an undefined `profile.targetKey`
  already fails in B and C. Requiring `!!profile.targetKey` changes nothing.
- The engine check in D: D forces `profile.engine === "postgresql"` but never
  compares `page.source.engine`. `targetKey` encodes the engine
  (`src-tauri/src/connections/model.rs:109`), so a PostgreSQL profile with a
  matching key and a ClickHouse page cannot occur. Adding the check changes
  nothing reachable.
- `binding.profileId === profile.id`: **only D checks it. Keep it at D as an
  extra condition. Do not add it to A, B or C.** Whether A–C should also have
  it is a product question for the maintainer (see Maintenance notes).

Conventions:
- Small pure modules under `src/queries/` with unit tests under `tests/`. For
  example, `src/queries/tableTabSnapshot.ts` is tested by
  `tests/table-tab-snapshot.test.ts`, which uses Vitest `describe`/`it`/`expect`.
- Doc comments explain *why* in full sentences (see the comments already in `App.vue`).
- Prettier formatting (`npm run format`).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| New unit tests | `npx vitest run tests/table-route.test.ts` | all pass |
| Full frontend check | `npm run check` | exit 0 |
| WebKit UI tests (**required**, since App.vue has no unit tests) | `npx playwright install webkit && npm run test:ui` | all pass (273 at planning time) |
| Format | `npm run format:check` | passes |

## Scope

**In scope:**
- `src/queries/tableRoute.ts` (create)
- `tests/table-route.test.ts` (create)
- `src/App.vue`: only sites A–D and E1–E3, plus the new import and one new local function

**Out of scope:**
- The `watch(profiles, …)` that rebinds sessions when read-only mode flips
  (~lines 221–256). It has a different flow (load or `forget`).
- `restoreTab()` and `recallIntoNewTab()`. They check only `targetKey` and have no table page.
- Any other refactoring of App.vue, even if it looks tempting.
- `useTableEdits.ts` and `useTableBrowser.ts`

## Git workflow

- Branch: `advisor/005-app-vue-table-route-helpers`
- Conventional commits: `refactor: check a table page's route in one place`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Create the pure helper with tests

Create `src/queries/tableRoute.ts`:

```ts
import type { ConnectionProfile } from "../connections/types";
import type { ConsoleBinding } from "../editor/workspace";
import { parseRelationId } from "../metadata/tableData";

/**
 * Whether a saved table page still belongs to this connection: the same
 * route, the same engine, and — on PostgreSQL, where a connection reaches one
 * database — the database the relation lives in. A reused profile id alone is
 * not evidence that it is the same server.
 */
export function tableRouteMatches(
  profile: Pick<ConnectionProfile, "engine" | "database" | "targetKey">,
  binding: ConsoleBinding,
  source: { engine: ConnectionProfile["engine"]; nodeId: string },
): boolean {
  return (
    !!profile.targetKey &&
    profile.targetKey === binding.targetKey &&
    profile.engine === source.engine &&
    (source.engine !== "postgresql" ||
      parseRelationId(source.nodeId)?.database ===
        (binding.database || profile.database))
  );
}
```

Check that the import paths match the real exports: `ConsoleBinding` is
exported from `src/editor/workspace.ts`, and `parseRelationId` from
`src/metadata/tableData.ts`.

Create `tests/table-route.test.ts` with at least these cases. Build node ids
with `relationId(database, namespace, relation)` from `../src/metadata/tree`.
- matches: PostgreSQL, same targetKey, relation database equals `binding.database`
- matches: PostgreSQL, `binding.database` empty and relation database equals `profile.database`
- no match: different targetKey
- no match: `profile.targetKey` undefined
- no match: `profile.engine` differs from `source.engine`
- no match: PostgreSQL relation in another database
- matches: ClickHouse, same targetKey, database not considered

**Verify**: `npx vitest run tests/table-route.test.ts` → 7+ tests pass.

### Step 2: Use it at sites A–D

Import `tableRouteMatches` in `src/App.vue`. Replace only the route logic:

- **A:** delete `relation` and `tableMatches`, and make the condition
  ```ts
      if (
        profile &&
        (table
          ? tableRouteMatches(profile, binding, table)
          : !!profile.targetKey && profile.targetKey === binding.targetKey)
      )
  ```
  Keep the `if`/`else if` bodies unchanged.
- **B:** `if (!page || !profile || !binding || !tableRouteMatches(profile, binding, page.source) || !canRunQuery(sessions.get(id), desktop, !!getState(id)?.doc.length)) return;`
  Let Prettier format it.
- **C:** `if (!profile || !binding || !tableRouteMatches(profile, binding, page.source)) return;`
- **D:** keep `!page || !profile || !binding || profile.engine !== "postgresql" || profile.readOnly || binding.profileId !== profile.id`,
  and replace the targetKey and database conditions with
  `!tableRouteMatches(profile, binding, page.source)`.

Keep the `parseRelationId` import. `openRelatedRow` (~line 850) still uses it.

**Verify**: `npm run check` → exit 0.
**Verify**: `grep -n "parseRelationId(page.source.nodeId)" src/App.vue` → no output.

### Step 3: One function for starting edits

Add this function declaration to `src/App.vue` next to `loadRestoredPage`.
It is a declaration, so it is hoisted and can be passed to `useTableBrowser`
before `edits` is initialised. It reads `edits` only when called.

```ts
/**
 * Start editing a table page as far as its connection allows: read-only
 * connections and ClickHouse stay read-only, PostgreSQL reads the table's keys.
 */
function beginTableEdits(
  id: string,
  profile: ConnectionProfile,
  source: { nodeId: string; from: string },
): Promise<void> {
  if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
  else if (profile.engine === "postgresql")
    return edits.load(id, profile.id, source.nodeId, source.from);
  else edits.readonly(id, "ClickHouse tables are read-only here.");
  return Promise.resolve();
}
```

Replace the three copies:
- **E1:** `void beginTableEdits(id, profile, source);`
- **E2:** `if (!edits.tabs[id]) await beginTableEdits(id, profile, page.source);`
- **E3:** `void beginTableEdits(id, profile, page.source);`

The reason strings must stay byte-for-byte the same. WebKit tests assert them.

**Verify**: `grep -c "ClickHouse tables are read-only here." src/App.vue` → `1`.
**Verify**: `grep -c "This connection is read-only." src/App.vue` → `1`
(at planning time the string appeared only in E1–E3).
**Verify**: `npm run check` → exit 0.

### Step 4: Full regression run

**Verify**: `npm run test:ui` → all pass. This is the only automated coverage
for `App.vue`, so it is required.
**Verify**: `npm run format:check` → passes.

## Test plan

- New: `tests/table-route.test.ts` (Step 1), structured like `tests/table-tab-snapshot.test.ts`.
- Regression: the WebKit specs that exercise these paths are
  `tests/ui/workspace-restore.spec.ts` (A, B, E2), `tests/ui/table-pager.spec.ts`
  and `tests/ui/data-editing.spec.ts` (C, E1, E3, D). All must pass unchanged.

## Done criteria

- [ ] `npm run check` exits 0 and `tests/table-route.test.ts` has at least 7 passing tests
- [ ] `npm run test:ui` passes with the same count as before
- [ ] `grep -c "tableRouteMatches(" src/App.vue` → `4`
- [ ] `grep -c "beginTableEdits(" src/App.vue` → `4` (one declaration, three calls)
- [ ] No WebKit spec or existing unit test was edited (`git diff --stat -- tests/ui` is empty)
- [ ] `plans/README.md` status row updated

## STOP conditions

- An excerpt above cannot be found word for word in `src/App.vue`.
- A WebKit test fails after Step 2 or Step 3. Do not change the test. Report
  which site you changed last, since the "safe to unify" reasoning may be
  wrong for that path.
- You are tempted to add `binding.profileId === profile.id` to A, B or C, or
  to remove it from D. That is a product decision, so leave it and report.
- `beginTableEdits` cannot be a hoisted function declaration because of how
  `edits` is initialised (for example, a `ReferenceError` at startup).

## Maintenance notes

- **Open question for the maintainer:** CSV import (D) refuses when the tab's
  saved binding names a different profile id than the session, even when the
  route matches. Loading, reloading and editing (A–C) do not. Decide whether
  that asymmetry is intended. If not, add the condition inside
  `tableRouteMatches` and update the unit tests.
- New engines or new read-only reasons belong in `tableRouteMatches` and
  `beginTableEdits`, not in new inline copies.
- A further step, not planned here: move the table-tab lifecycle (restore,
  load, relocate, edits) out of `App.vue` into a composable. The helpers
  above are the pieces such a composable would use.
