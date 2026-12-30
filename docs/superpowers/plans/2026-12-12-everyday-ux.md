# SonicDB 0.1.6 — Everyday UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep developers in context while they open tables, refine filters and move between SQL consoles.

**Architecture:** Carry transient UI state on the lifetime of a table page, retained outcome or open tab. Reuse the current query, metadata and workspace APIs. Persist only explicit favorites in one new local store.

**Tech Stack:** Vue 3, TypeScript, CodeMirror 6, Tauri, Vitest and Playwright WebKit. Use the repository's Node.js >=24 toolchain.

**Spec:** [Everyday UX acceptance scenarios and proposed defaults](../specs/2026-12-12-everyday-ux-design.md)

## Global Constraints

- Use English for product text, documentation, code comments and test descriptions. Keep non-English fixtures only for intentional data or input tests.
- Preserve read-only checks, pending-edit guards, metadata permissions and explicit Load data after workspace restore. Never run SQL on tab activation, layout change, favorite selection highlight or console creation.
- No workspace format migration, new IPC command or dependency is planned. Do not retain rows, cell values or component instances in the view-state cache.
- Keep local history in memory only. Use ten distinct recent filters per live table tab, ten recent relations and up to 100 persistent favorites per profile.
- Use baseline `982e17f` for navigation. Match named functions if line numbers move. Run commands from the repository root. Keep commits local and stage only the task files.

## Review Focus

1. A pinned older result and the current page of the same table must never share a row position. Test in Task 2.
2. A restored table whose profile changed must remain unloaded with its connection warning visible. Test in Task 3.
3. A late cell read or cancelled edit prompt must leave the current draft and filter history intact. Test in Task 5.
4. Two profiles can contain the same qualified table. Reusing a saved profile ID with a new target must never open the old favorite against it. Test in Task 6.
5. An unknown ClickHouse database after USE must never fall back to the default on console creation. Test in Task 8.

---

## Sequence and ownership

| Scenario | Tasks | State owner | Depends on |
| --- | --- | --- | --- |
| A. Return to a table | 1, 2 | PageState for drafts, retained outcome and set for grid position | Independent of each other |
| B. Compact tables | 3 | Workbench layout by live tab ID | Recheck 1 and 2 after changing visibility |
| C. Compound filters | 4, 5 | Pure SQL builder and live page history | 5 uses 1 and 4 |
| D. Favorites and recents | 6, 7 | Shared relation list scoped to profile and target | 7 uses 6 |
| E. Independent console | 8 | App route resolution and existing openConsole | 3 for focus and visibility |
| Release review | 9 | README and verification record | 1–8 |

Run each red test against the current behavior before changing production code. For new helper modules, a missing import is the first expected failure. After adding the signature, verify the behavior assertion also fails. Repeat the listed command after the change. Playwright starts Vite on 127.0.0.1:1420 and uses the existing mocked IPC fixtures. Keep the same fixture helpers in the named spec files.

### Task 1. Preserve unapplied table clauses

**Files** — Create `src/queries/tableViewState.ts`. Modify `src/components/ResultOutput.vue` (clauseDraft watcher, lines 94–125 and both ClauseBar bindings). Test `tests/ui/table-pager.spec.ts` around line 665.

**Interface** — `tableView(page: PageState): TableView` owns one reactive draft and its last applied pair per live page. Expose `draft: { filter: string; order: string }` for Task 5.

- [ ] Replace the existing test that expects both fields to clear on switch. Keep its setup and use the following assertions around the switch.

```ts
const before = await statements(page)
await page.getByRole("button", { name: "New SQL tab" }).click()
await tableTab.click()
await expect(page.getByLabel("WHERE clause")).toHaveValue("id > 700")
await expect(page.getByLabel("ORDER BY clause")).toHaveValue("id desc")
expect(await statements(page)).toEqual(before)
```

- [ ] Run `npx playwright test tests/ui/table-pager.spec.ts -g "switching tabs"`. Expect empty strings before the change.
- [ ] Import reactive and toRaw from vue and PageState from ./paging. Store only strings in a reactive record. Use the page object's raw identity, because two tabs can show the same node. Read the record in the existing watcher whenever the page returns, including after a temporary null page.

```ts
type Clauses = Pick<PageState, "filter" | "order">
type TableView = { draft: Clauses; applied: Clauses }
const views = new WeakMap<PageState, TableView>()
export function tableView(page: PageState): TableView {
  const key = toRaw(page)
  let view = views.get(key)
  if (!view) {
    const applied = { filter: page.filter, order: page.order }
    view = reactive({ applied, draft: { ...applied } })
    views.set(key, view)
  }
  for (const field of ["filter", "order"] as const) {
    if (page[field] !== view.applied[field])
      view.draft[field] = view.applied[field] = page[field]
  }
  return view
}
```

- [ ] Assign `clauseDraft.value = tableView(page).draft` when a page exists. Remove the component-local appliedClauses owner check. Leave Esc, separate Apply buttons and the existing Enter behavior intact.
- [ ] Extend the test with a second Open Data tab for the same relation. Assert its draft is empty, Escape restores only the focused field, and applying ORDER BY preserves the first tab's WHERE draft. Reload and check that only applied clauses survive.
- [ ] Run `npx playwright test tests/ui/table-pager.spec.ts tests/ui/workspace-restore.spec.ts`. Expect all cases green with no extra execute_query.
- [ ] Commit `fix: keep table clause drafts across tab switches`.

### Task 2. Restore the grid and Inspector on return

**Files** — Create `src/queries/resultViewState.ts`. Modify `src/App.vue`, `src/components/ResultGrid.vue`, `src/components/ResultOutput.vue` and `src/queries/useResultViewport.ts`. Inspect `src/queries/localResultSort.ts`, `useResultColumnSizing.ts` and `useResultGridSelection.ts` in that directory. Test `tests/ui/table-pager.spec.ts` and `tests/ui/results.spec.ts`.

**Interface** — `saveGrid(owner: object, set: number, value: GridView): void` and `readGrid(owner: object, set: number): GridView | undefined`. Use `props.outcomeKey` and `props.setIndex`, never the shared column pin key. Import toRaw from vue, GridSelection from gridCopy and shapeKey from columnSizing.

- [ ] Add a WebKit test after `await native(page, ROWS)` and `await openOrders(page)`. The fixture has 1,203 rows and a 500-row first page.

```ts
const grid = page.getByRole("grid", { name: "Query results" })
await grid.evaluate(el => { el.scrollTop = 5600 })
const row = grid.getByRole("gridcell", { name: /^Row 202, id:/ })
await row.click()
await page.getByRole("button", { name: "Inspector", exact: true }).click()
const top = await grid.evaluate(el => el.scrollTop)
await page.getByRole("button", { name: "New SQL tab" }).click()
await page.getByRole("tab", { name: "public.orders", exact: true }).click()
await expect.poll(() => grid.evaluate(el => el.scrollTop)).toBe(top)
await expect(row).toHaveAttribute("aria-selected", "true")
await expect(page.getByRole("button", { name: "Inspector", exact: true }))
  .toHaveAttribute("aria-pressed", "true")
expect(await statements(page)).toHaveLength(1)
```

- [ ] Run `npx playwright test tests/ui/table-pager.spec.ts -g "restores grid"` with the test titled `restores grid and inspector after switching tabs`. Expect scrollTop zero.
- [ ] Capture a small snapshot on grid unmount before host removal. Clone the two plain selection endpoints, never a Vue proxy. Store panel open state and width separately by live tab ID in App's tab state or a WeakMap keyed by the live tab object, preserving the existing behavior while paging. Pass that state to ResultOutput for both Inspector models.

```ts
type GridView = {
  resultId: string; revision: number; shape: string
  top: number; left: number; selection: GridSelection | null
}
const positions = new WeakMap<object, Map<number, GridView>>()
export function saveGrid(owner: object, set: number, value: GridView) {
  const key = toRaw(owner)
  const map = positions.get(key) ?? new Map<number, GridView>()
  map.set(set, value)
  positions.set(key, map)
}
export function readGrid(owner: object, set: number) {
  return positions.get(toRaw(owner))?.get(set)
}
```

- [ ] Restore once after the immediate viewport reset and first nonzero ResizeObserver measurement, after Vue has rendered scroll dimensions. Recheck result ID, set, `shapeKey(columns.value)`, local sort revision, live host and non-evicted status. Reject out-of-range row endpoints and hidden columns. Set host offsets, call `scroll()`, then restore `selection.value` without focusing the grid. Skip restoration after user input or if the grid unmounts before measurement.
- [ ] Add the Inspector tab-state wiring to `src/App.vue`. Keep the existing discard guard for edits. Reuse resultPins, resultHidden and persisted column widths. Do not restore pending clipboard work, editing buffers or Inspector cell contents from the snapshot.
- [ ] Extend the pinned-page test with independent selections on pages 1 and 2. In the wide result fixture check horizontal scroll, range selection, resized columns and pin order. Check fresh runs, eviction and local sorting never resurrect old row coordinates.
- [ ] Run `npx playwright test tests/ui/table-pager.spec.ts tests/ui/results.spec.ts tests/ui/data-editing.spec.ts`. Expect restored state and the existing Inspector resize and pending-edit tests to pass.
- [ ] Commit `fix: restore the viewport and selection for retained results`.

### Task 3. Give Open Data its own compact layout

**Files** — Modify `src/editor/useWorkbenchLayout.ts`, `src/App.vue` (layout consumers, addTab and workspace template), `src/components/QueryControls.vue` and `src/styles/workbench.css`. Reuse `.results-expanded` in `src/styles/output.css`. Test `tests/ui/workbench.spec.ts`, `tests/ui/table-pager.spec.ts`, `tests/ui/workspace-restore.spec.ts` and `tests/ui/workspace-zoom.spec.ts`.

**Interface** — Keep `VerticalMode = "split" | "results" | "editor"`. Derive compact mode from activePage and an unset per-tab override. Expose `revealEditor(): void` for Task 8.

- [ ] Add a test named `compact table gives the grid twelve full rows`. Set the viewport before calling native and openOrders. Count visible cells in the single-column fixture by geometry, excluding virtual overscan and the sticky header.

```ts
await page.setViewportSize({ width: 1280, height: 800 })
await native(page, ROWS)
await openOrders(page)
await expect(page.getByRole("button", { name: "Show SQL" })).toBeVisible()
await expect.poll(() => page.getByRole("grid").evaluate(grid => {
  const bottom = grid.getBoundingClientRect().bottom
  const top = grid.querySelector(".grid-column")!.getBoundingClientRect().bottom
  return Array.from(grid.querySelectorAll('[role="gridcell"]')).filter(cell => {
    const rect = cell.getBoundingClientRect()
    return rect.top >= top && rect.bottom <= bottom
  }).length
})).toBeGreaterThanOrEqual(12)
```

- [ ] In workbench.spec.ts add a test named `new tab shows editor after expanding results`. Expand results, open a new tab via the keyboard and assert `await expect(editor(page)).toBeFocused()`. Return to the original tab and check its expanded mode. Run `npx playwright test tests/ui/workbench.spec.ts tests/ui/table-pager.spec.ts -g "compact table|new tab shows editor"`.
- [ ] Keep the existing persisted layout for geometry and the active SQL tab on reload. Replace the shared vertical ref in App with a computed mode after useTableWorkspace initialization. Read the restored preference once for the launch tab only when it is a SQL tab. Store explicit choices by tab ID. Keep a reference to the original stored mode for persistence.

```ts
const modes = reactive(new Map<string, VerticalMode>())
const verticalMode = computed<VerticalMode>(() =>
  modes.get(activeId.value) ?? (activePage.value ? "results" : "split"))
function toggleVertical(mode: Exclude<VerticalMode, "split">) {
  modes.set(activeId.value, verticalMode.value === mode ? "split" : mode)
}
function revealEditor() {
  if (verticalMode.value === "results") modes.set(activeId.value, "split")
  void nextTick(() => editor.value?.focus())
}
```

- [ ] Expose the persisted mode ref from useWorkbenchLayout and remove its old global toggle. Seed the map after workspace hydration. Watch active ID, table ownership and mode. Persist the active SQL choice only for SQL tabs, saving split for an active table on exit. Drop entries on close and reset table-specific overrides on conversion to SQL. Use getTable(activeId.value) to distinguish actual conversion from temporary absence of activePage. Avoid reading activePage in immediate watchers before initialization.
- [ ] In table mode show **Show SQL** or **Hide SQL** in the toolbar with aria-expanded and aria-controls pointing to the editor region. Route all existing expand buttons and palette actions through the per-tab toggle. Keep one mounted CodeMirror instance. Reveal the editor before focus, SQL insertion, error navigation and editing generated SQL. Keep connection warnings, Load data, WHERE, ORDER BY, edit guards and pagination reachable.
- [ ] Update tests that directly click, fill or read a hidden SQL editor in Open Data to click Show SQL first. Include the edit-while-counting and workspace-restore cases. Assert a restored changed route stays unloaded. Test at 900px width and 150% scale for reachable controls.
- [ ] Run `npx playwright test tests/ui/workbench.spec.ts tests/ui/table-pager.spec.ts tests/ui/workspace-restore.spec.ts tests/ui/workspace-zoom.spec.ts tests/ui/data-editing.spec.ts`. Verify split geometry, reload, visible row count and no query on toggling.
- [ ] Commit `feat: default table tabs to compact results and isolate panel modes`.

### Task 4. Build typed cell predicates

**Files** — Create `src/queries/tableFilters.ts` and `tests/table-filters.test.ts`. Reuse `src/queries/gridCopy.ts`, `src/metadata/tableData.ts` and `src/queries/paging.ts`.

**Interface** — `combine(base: string, predicate: string, op: "AND" | "OR"): string` and `predicate(engine: Engine, name: string, type: string, cells: DisplayCopyCell[], mode: FilterMode): string`.

- [ ] Add Vitest cases for precedence, NULL and duplicate values.

```ts
it("groups an existing disjunction", () => {
  expect(combine("WHERE a OR b;", "c", "AND")).toBe("(a OR b) AND (c)")
})
it("matches NULL separately in a selection", () => {
  const one = { data: "1", encoding: "utf8" as const, isNull: false }
  const nil = { ...one, data: "", isNull: true }
  expect(predicate("postgresql", "id", "int8", [one, nil, one], "in"))
    .toBe('("id" IN (1) OR "id" IS NULL)')
})
```

- [ ] Run `npx vitest run tests/table-filters.test.ts`. Expect missing builder, then failing SQL comparisons.
- [ ] Implement the pure functions using exact cells, identifier quoting and the existing dialect value encoder. Use SQL three-valued logic for exclusion. Keep whitespace within literals.

```ts
export type FilterMode = "equal" | "exclude" | "null" | "notNull" | "in"
export function combine(base: string, term: string, op: "AND" | "OR") {
  const left = clauseText("where", base)
  const end = left.includes("--") || left.includes("#") ? "\n)" : ")"
  return left ? "(" + left + end + " " + op + " (" + term + ")" : term
}
export function predicate(engine: Engine, name: string, type: string,
  cells: DisplayCopyCell[], mode: FilterMode) {
  const col = quoteIdentifier(engine, name)
  const nil = col + " IS NULL"
  const present = col + " IS NOT NULL"
  if (mode === "null") return nil
  if (mode === "notNull") return present
  if (!cells.length || cells.some(c => c.isDefault))
    throw new Error("Select cells with available values.")
  if (mode !== "in") {
    const c = cells[0]!
    if (c.isNull) return mode === "exclude" ? present : nil
    return col + (mode === "exclude" ? " <> " : " = ") + sqlValue(c, engine, type)
  }
  const values = [...new Set(cells.filter(c => !c.isNull).map(c => sqlValue(c, engine, type)))]
  if (!values.length) return nil
  const list = col + " IN (" + values.join(", ") + ")"
  return cells.some(c => c.isNull) ? "(" + list + " OR " + nil + ")" : list
}
```

- [ ] Cover empty base, all NULL, nullable exclusion, DEFAULT refusal, embedded quotes, binary values, quoted identifiers, ClickHouse escaping and Redshift literals. Cover a trailing line comment in the left operand. For drafts containing -- or ClickHouse #, put the closing parenthesis on the next line to keep it outside the comment. Preserve manual editing.
- [ ] Run `npx vitest run tests/table-filters.test.ts tests/grid-copy.test.ts tests/paging.test.ts`. Expect precise SQL for all three engines.
- [ ] Commit `feat: build typed table filter predicates from exact cells`.

### Task 5. Apply filters safely and make changes reversible

**Files** — Modify `src/components/ResultGrid.vue` (filterCell and cell menu), `src/components/ResultOutput.vue` (filter-value handler), `src/components/ClauseBar.vue`, `src/queries/tableViewState.ts`, `src/queries/useTableBrowser.ts` and `src/App.vue` (guarded actions). Test `tests/ui/data-editing.spec.ts`, `tests/ui/table-pager.spec.ts` and `tests/use-table-browser.test.ts`.

**Interface** — Emit `filterValue: [change: { term: string; action: "replace" | "AND" | "OR" | "stage" }]`. Reuse Task 1's page draft, Task 4's builder and the existing filterPage/applyClauses execution path.

- [ ] In the accounts fixture add a test titled `compound filters preserve drafts`. Keep the existing single-value and NULL replacement assertions.

```ts
await native(page)
await openTable(page, "accounts")
const where = page.getByLabel("WHERE clause")
await where.fill("id = 1 OR id = 2")
const before = await sql(page)
await cell(page, 1, "id").click({ button: "right" })
await page.getByRole("menuitem", { name: "Add to filter (AND)" }).click()
await expect(where).toHaveValue('(id = 1 OR id = 2) AND ("id" = 1)')
expect(await sql(page)).toEqual(before)
await page.getByLabel("Apply WHERE").click()
await expect.poll(async () => (await sql(page)).length).toBe(before.length + 1)
```

- [ ] Run `npx playwright test tests/ui/data-editing.spec.ts -g "compound filters"`. Expect the AND action to be missing.
- [ ] Offer **Filter by value**, **Filter IS NULL**, **Add to filter (AND)**, **Add to filter (OR)**, **Exclude value**, **Filter IS NOT NULL** and **Filter IN selected values** only on sortable table cells. Keep the first two as direct replacement when the draft is clean. When dirty, disable direct replacement with an explanation. Stage the other actions. Restrict IN to one column and use `readGridCopy` from `src/queries/gridCopyRead.ts` with the captured bounds and edit overlay. Refuse missing or truncated reads, DEFAULT, and generated SQL beyond the existing execution limit.
- [ ] Capture result, set, selection, draft version and mount generation before async reads. Drop stale responses after tab, result, selection or draft changes. For AND and OR call combine on the visible draft. Show **Not applied** after staging. Keep the current ORDER BY draft intact.
- [ ] Add `recent: string[]` and `undo: string[]` to TableView with empty initial arrays. Record previous draft text before menu changes and Clear. For applied changes update history only after the existing edit guard accepts and the page completes. Capture the previous filter before runPage mutates it. Use the same completion hook for Apply, Enter, clear and direct replacements. Keep failed input editable.

```ts
function remember(view: TableView, filter: string) {
  if (filter) view.recent = [filter, ...view.recent.filter(x => x !== filter)].slice(0, 10)
}
function undoFilter(view: TableView) {
  const previous = view.undo.pop()
  if (previous !== undefined) view.draft.filter = previous
}
```

- [ ] In both ClauseBar instances add **Recent filters**, **Undo filter** and the existing Clear control. Cap undo at ten entries. Choosing a recent filter or undo only changes the field. Remove eager draft clearing before a pending guard resolves. Avoid executing a second request from the draft watcher.
- [ ] Delay the mock range response via `window.__editTest.cellDelayMs` using the existing fixture cast. Switch tabs while it is pending. Assert no extra SQL. Cancel the pending edits dialog on Clear, verify draft/history unchanged, then apply a filter and check page one, count invalidation, unchanged ORDER BY, undo, and recent-filter deduplication.
- [ ] Run `npx playwright test tests/ui/data-editing.spec.ts tests/ui/table-pager.spec.ts` and `npx vitest run tests/use-table-browser.test.ts tests/table-filters.test.ts`. Expect all tests green.
- [ ] Commit `feat: compose table filters and restore recent conditions`.

### Task 6. Keep favorites and recent relations scoped to their destination

**Files** — Create `src/metadata/relationLibrary.ts` and `tests/relation-library.test.ts`. Modify `src/queries/useTableBrowser.ts` and `src/queries/useTableWorkspace.ts`. Test `tests/use-table-browser.test.ts`. Reuse parseRelationId, tableSource, isDataRelation and the existing profile types.

**Interface** — `useRelationLibrary()` returns shared reactive favorites and recents plus `toggle(entry: RelationEntry): void`, `visit(entry: RelationEntry): void` and `removeProfile(id: string): void`. Export `entryFor(profile: ConnectionProfile, node: MetadataNode): RelationEntry | null` and `resolveEntry(entry: RelationEntry, profiles: readonly ConnectionProfile[]): { profile: ConnectionProfile; node: MetadataNode } | null`.

- [ ] Add unit tests using a real relation ID from `src/metadata/tree.ts` and small typed routing inputs. Run `npx vitest run tests/relation-library.test.ts` to confirm failure.

```ts
it("refuses a profile moved to a different server", () => {
  const entry: RelationEntry = { profileId: "p", targetKey: "old",
    engine: "postgresql", kind: "table", nodeId: relationId("db", "public", "orders") }
  expect(sameRoute(entry, { id: "p", targetKey: "new", engine: "postgresql" })).toBe(false)
  expect(sameRoute(entry, { id: "p", targetKey: "old", engine: "postgresql" })).toBe(true)
})
```

- [ ] Define the minimal record. Derive names from parseRelationId, including ClickHouse's namespace. Validate stored input as unknown, checking engine-specific node shape, a nonempty profile and target, allowed kinds and a valid node ID. Rebuild a minimal MetadataNode with detail empty, expandable true and primaryKey false. Reject Data API profiles and respect current database restrictions.

```ts
export type RelationEntry = {
  profileId: string; targetKey: string; engine: Engine
  kind: MetadataNode["kind"]; nodeId: string
}
export function sameRoute(e: RelationEntry,
  p: Pick<ConnectionProfile, "id" | "targetKey" | "engine">) {
  return !!p.targetKey && p.id === e.profileId &&
    p.targetKey === e.targetKey && p.engine === e.engine
}
export const relationKey = (e: RelationEntry) =>
  JSON.stringify([e.profileId, e.targetKey, e.engine, e.nodeId])
```

- [ ] Persist only favorites under `sonicdb:relation-favorites:v1` in localStorage. Catch parse, availability and quota errors, keeping the in-memory list usable with a visible save warning. Refuse overflow with **Remove a favorite before adding another.** Deduplicate by relationKey. Preserve favorites across renames, remove on confirmed profile deletion, exclude changed targets and let users remove stale entries.
- [ ] Add `onRelationOpened?: (profile: ConnectionProfile, node: MetadataNode) => void` to TableBrowserOptions. Invoke once from openTableRows after the first successful runPage. Capture the reactive identity from pages[id] before awaiting. Afterward require pages[id] to match, page SQL to match the editor and the outcome to be completed. Use sessions.get(id).outcome since runPage returns void. Keep onOpened's existing edit initialization timing. Pass a callback from useTableWorkspace that rechecks the live profile and calls visit for a valid entry. Never record opens for paging, failed reads, tab activation or restored unloaded pages. Keep the ten most recent per profile in memory, excluding favorites only when rendering.
- [ ] Test two profiles sharing a node ID, invalid persisted data, quota failure, deletion, renamed profiles, stale asynchronous reads and reload. Assert no SQL, cell data, passwords or connection objects enter the serialized records.
- [ ] Run `npx vitest run tests/relation-library.test.ts tests/use-table-browser.test.ts tests/use-table-workspace.test.ts`. Commit `feat: keep route-scoped table favorites and session recents`.

### Task 7. Surface both lists in the sidebar and Go to table

**Files** — Modify `src/components/SchemaExplorer.vue` (openNodeMenu, chooseFromMenu, GoToTable), `src/components/ConnectionManager.vue` (confirmed deletion and sidebar), `src/components/GoToTable.vue`, `src/styles/explorer.css` and `src/styles/navigation.css`. Create `src/components/RelationShortcuts.vue`. Test `tests/ui/navigation.spec.ts` and `tests/ui/schema-explorer.spec.ts`.

**Interface** — Consume Task 6's store. Both entry points emit the existing `open` payload with a freshly resolved profile and node.

- [ ] In navigation.spec.ts add a test titled `favorites open in their own database`. Run `npx playwright test tests/ui/navigation.spec.ts -g "favorites open"`. Expect a missing menu action.

```ts
await native(page)
await expand(page, "Warehouse", "reporting", "marts")
await tree(page).getByRole("treeitem", { name: "revenue", exact: true })
  .click({ button: "right" })
await page.getByRole("menuitem", { name: "Add to favorites" }).click()
const before = await calls(page, "metadata_search")
await page.keyboard.press("Meta+o")
const dialog = page.getByRole("dialog", { name: "Go to table" })
await expect(dialog.getByRole("option").first()).toContainText("revenue")
expect(await calls(page, "metadata_search")).toEqual(before)
expect(await calls(page, "execute_query")).toEqual([])
await page.keyboard.press("Enter")
await expect.poll(async () => (await calls(page, "execute_query")).at(-1))
  .toMatchObject({ profileId: "profile-1", database: "reporting" })
```

- [ ] Add **Add to favorites** or **Remove from favorites** for supported relation nodes, including search hits and read-only profiles. Update exact menu-order assertions. In ConnectionManager call removeProfile only after deletion is confirmed. Place two collapsible, height-limited sections outside the virtual tree. Use buttons with qualified names and connection labels. Keep the tree scrollable with both sections expanded.
- [ ] In GoToTable derive a single keyboard-addressable list. For an empty term use favorites then recents filtered by covered profiles and databases. Keep one-character guidance and normal server search for longer input. Use the existing debounce token to discard late server results. Recompute selection and aria-activedescendant when scope or list changes.

```ts
function openShortcut(item: RelationEntry) {
  const current = resolveEntry(item, props.sources().map(source => source.profile))
  if (!current) {
    failures.value = ["This table is no longer available on this connection."]
    return
  }
  close()
  emit("open", current)
}
```

- [ ] Recheck the selected scope immediately before opening. The sidebar must use the same resolver against live profiles. A dropped table should use the ordinary Open Data error and remain removable. Test filter-by-connection, keyboard arrows, Escape, hidden sidebar, reloading favorites, clearing a search while pending and stale-route refusal.
- [ ] Run `npx playwright test tests/ui/navigation.spec.ts tests/ui/schema-explorer.spec.ts`. Verify other go-to searches still rank exact names first. Commit `feat: show favorites and recents in table navigation`.

### Task 8. Open an independent console on the current connection

**Files** — Create `src/editor/consoleTarget.ts` and `tests/console-target.test.ts`. Modify `src/App.vue` (openConsole, paletteCommands), `src/components/ConnectionMenu.vue`, `src/components/QueryControls.vue` and `src/editor/workbenchCommands.ts`. Test `tests/ui/navigation.spec.ts` and `tests/ui/query-sessions.spec.ts`.

**Interface** — `currentConsoleTarget(profile: ConnectionProfile | undefined, binding: ConsoleBinding | undefined, database: string, confirmed: string | null | undefined, table?: TableSource): { profile: ConnectionProfile; database: string } | null`. Pass activeDatabase and sessionDatabase from App. Use revealEditor from Task 3.

- [ ] Add a test named `independent console keeps reporting database` and run `npx playwright test tests/ui/navigation.spec.ts -g "independent console"`. Expect the new action to be missing.

```ts
await native(page)
await expand(page, "Warehouse", "reporting", "marts")
await tree(page).getByRole("treeitem", { name: "revenue", exact: true }).dblclick()
await expect.poll(async () => (await calls(page, "execute_query")).length).toBe(1)
await page.getByRole("button", { name: /^Query connection:/ }).click()
await page.getByRole("menuitem", { name: "New console on current connection" }).click()
await expect(editor(page)).toBeFocused()
await expect(editor(page)).toHaveText("")
await expect(page.getByLabel("Query database")).toHaveText(/reporting/)
expect(await calls(page, "execute_query")).toHaveLength(1)
```

- [ ] Resolve a fresh target when invoked. In App make the action unavailable on diagrams, a missing binding, a switching or closing session, an unverified profile, or an unknown ClickHouse session database. Require the current binding database to match the tab route. Use tableRouteMatches from src/queries/tableRoute.ts and parseRelationId from src/metadata/tableData.ts. Check the table's own database and route for Open Data.

```ts
export function currentConsoleTarget(profile: ConnectionProfile | undefined,
  binding: ConsoleBinding | undefined, database: string,
  confirmed: string | null | undefined, table?: TableSource) {
  if (!profile?.targetKey || !binding || binding.profileId !== profile.id ||
      binding.targetKey !== profile.targetKey ||
      (binding.database || profile.database) !== database) return null
  if (table && !tableRouteMatches(profile, binding, table)) return null
  if (profile.engine === "clickhouse") {
    if (confirmed === null) return null
    database = table ? parseRelationId(table.nodeId)?.namespace ?? "" : confirmed ?? database
  }
  return database ? { profile, database } : null
}
```

- [ ] Render the menu action only when the target is available. Add the command to the connection dropdown and command palette. Propagate a separate `newConsole` event through QueryControls, close the menu, call `openConsole(target)` then `revealEditor()`. Send no SQL, run flag, transaction mode, parameters or session ID. Preserve the existing unbound new-tab shortcut.
- [ ] Test known ClickHouse USE, unknown currentDatabase, alternate PostgreSQL database, Redshift, changed target and a read-only profile. In the transaction fixture run BEGIN, open the new console and run SELECT 1. Assert distinct tab IDs and that the old transaction stays open with no COMMIT, ROLLBACK or disconnect. Test the palette and ordinary new-tab shortcut independently.
- [ ] Run `npx vitest run tests/console-target.test.ts tests/query-sessions.test.ts` and `npx playwright test tests/ui/navigation.spec.ts tests/ui/query-sessions.spec.ts tests/ui/workbench.spec.ts`. Commit `feat: open an independent console on the verified current route`.

### Task 9. Verify the complete workflow and document it

**Files** — Update `README.md` under Editor, Results, Table data and Schema explorer. Run `scripts/check.mjs` through the existing npm command. Use the five spec scenarios as the release checklist.

- [ ] Explain Show SQL, per-tab layout, transient drafts, direct replacement versus staged composition, NULL behavior, undo, history lifetime, shortcut scope and independent sessions. Include one worked example of an OR expression narrowed with AND.
- [ ] Run `git diff --check` before committing documentation, then `npm run check:all`. Require successful IPC freshness, formatting, type checks, frontend tests, production build, Rust tests and lint, WebKit and CSP suites. Inspect `git status --short` for unintended generated changes.
- [ ] In the desktop build use disposable development profiles and read-only queries. Open a long table, favorite it, stage a filter, switch consoles and return. Verify row position, focus and query count. Repeat at 1280×800 and at narrow width with increased scale. Restart and verify favorites, unloaded table tabs and the absence of transient drafts.
- [ ] Check PostgreSQL alternate databases, ClickHouse USE and Redshift routes where test instances are available. Record engine, OS, viewport, test result and any missing live coverage separately from mock results. Do not infer desktop or live verification from WebKit.
- [ ] Recheck each scenario A–E. Commit `docs: describe everyday table and console workflows`. Report test results and remaining limitations. Leave versioning and publishing to the release workflow.
