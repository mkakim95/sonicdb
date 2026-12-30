# SonicDB 0.1.7 — SQL Productivity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce repetitive SQL typing with live templates, table-based SQL generation, foreign-key joins and context-aware completion.

**Architecture:** Keep parsing and SQL construction in testable TypeScript modules. Feed them from the existing CodeMirror analysis, route-scoped CompletionCatalog and diagram model. Add one bounded PostgreSQL metadata command for enum labels and send generated statements through the existing non-running console path.

**Tech Stack:** Vue 3, TypeScript, CodeMirror 6, Rust, Tauri, tokio-postgres, Vitest and Playwright WebKit.

**Spec:** [SQL Productivity scenarios A–F, capability matrix and release boundaries](../specs/2026-12-13-sql-productivity-design.md)

## Global Constraints

- Start from the checked-out Everyday UX behavior, inspected at `0639135`. The target release name does not establish the installed or packaged version. Use Node.js >=24. Run commands at the repository root.
- Use English for UI, accessibility labels, docs, code comments and test descriptions. Preserve intentional user-data fixtures.
- No automatic SQL execution, no editor-session metadata reads, no sampling application rows, no new runtime libraries. Preserve existing read-only, parameter, safety and transaction checks. Never copy a session ID into a new console.
- Keep the existing 100,000-character and 32-block analysis limits, 16 referenced relations per attempt, two in-flight catalog reads per profile, 2,000 ms deadline, 15-minute TTL, 30-second failure backoff and 1 MiB execution limit. Use UTF-8 bytes for SQL size and UTF-16 offsets for editor changes.
- Fail closed for incomplete or stale transformations. Keep ordinary local completions available on timeout. Explicit completion may retry. Discard late results after tab, document, cursor, route, dialect, search path, database or catalog generation changes.
- Run the listed red test before each implementation. Repeat it after the change, then run the wider scope indicated. Each task ends with a local commit of only its files. Keep pre-existing documents and unrelated work untouched.

## Review Focus

1. A Tab in an indented query or nested snippet must not replace unrelated text. Task 1 covers key precedence.
2. A generated DELETE for a composite primary key must include every part or be unavailable. Tasks 2–3 check both the builder and menu.
3. Two same-named tables on different search paths must never share completion data, even if a delayed request finishes last. Tasks 4–5 check invalidation and application.
4. Multiple foreign keys, reversed joins, self-references and diagram cycles can produce plausible wrong predicates. Tasks 6–8 require explicit, complete relationships.
5. A restricted PostgreSQL role must never receive labels for an unreadable column. Labels with apostrophes must remain data. Tasks 9–10 cover the native read and insertion.

---

## Delivery sequence

| Work | Task | Dependencies | Testable output |
| --- | --- | --- | --- |
| A. Live templates | 1 | Existing editor | Four offline abbreviations |
| B. Generate SQL | 2–3 | 2 before 3 | Parameterized scripts and tree menu |
| C. Richer completion | 4–5 | 4 before 5 | Safe context, aliases and wildcard expansion |
| D. JOIN completion | 6–7 | 4 and 6 before 7 | Verified ON suggestions |
| E. Generate JOIN | 8 | 3 and 6 | Table and diagram actions |
| F. PostgreSQL enum values | 9–10 | 4 and 9 before 10 | Typed IPC and literal completion |
| Integration | 11 | All | Cross-feature checks and docs |

Code excerpts are implementation anchors. Add imports from the modules named in each task. Place browser examples inside the named spec's existing fixture scope. Keep pure builders independent of Vue and Tauri.

- [ ] Before Task 1, record the baseline commit, machine and output of `npm run bench:completion` on the unchanged checkout for the comparison in Task 11.

### Task 1. Expand live templates offline

**Files** — Create `src/editor/liveTemplates.ts` and `tests/live-templates.test.ts`. Modify `src/editor/config.ts` (languageOf, sqlLanguageFor, createSqlState), `src/components/SqlEditor.vue` and `tests/ui/autocompletion.spec.ts`.

**Interface** — `templateFor(key: string, engine: Engine, readOnly: boolean): string | null` and `expandTemplate(engine: Engine, readOnly: boolean): Command`, with Command from @codemirror/view. Import snippet from @codemirror/autocomplete.

- [ ] Add the WebKit test `live templates expand offline` using the existing editor helper. Run `npx playwright test tests/ui/autocompletion.spec.ts -g "live templates"`. Today Tab indents.

```ts
await page.goto("/")
const input = editor(page)
await input.fill("sel")
await input.press("End")
await input.press("Tab")
await expect(input).toContainText("SELECT * FROM table_name")
await page.keyboard.insertText("id")
await input.press("Tab")
await page.keyboard.insertText("orders")
await expect(input).toContainText("SELECT id FROM orders")
```

- [ ] Use CodeMirror's installed snippet command and numbered fields. Add unit tests for dialect and read-only filtering.

```ts
const templates = new Map([
  ["sel", "SELECT ${1:*} FROM ${2:table_name}${0}"],
  ["ins", "INSERT INTO ${1:table_name} (${2:column_name}) VALUES (${3::value})${0}"],
  ["upd", "UPDATE ${1:table_name} SET ${2:column_name} = ${3::value} WHERE ${4:id} = ${5::id}${0}"],
  ["cte", "WITH ${1:source} AS (\n\t${2:SELECT 1}\n)\nSELECT * FROM ${1:source}${0}"],
])
export function templateFor(key: string, engine: Engine, readOnly: boolean) {
  if (readOnly && (key === "ins" || key === "upd")) return null
  if (engine === "clickhouse" && key === "upd") return null
  return templates.get(key) ?? null
}
```

- [ ] Install a Tab binding in a dedicated Compartment before indentWithTab. Reconfigure on engine or profile.readOnly changes, including offline tabs. Require a single empty cursor, exact lower-case abbreviation at the start of a statement, whitespace only before it within that statement, and a token boundary after it. Reject comments, strings, quoted identifiers, qualified names, partial analysis and multi-cursors using lexicalContextAtState and analyzeCompletionAt. Preserve the default keymap when returning false.
- [ ] Let active snippet navigation win. Close an auto-opened completion list before expanding an exact abbreviation. Dispatch `snippet(body)(view, null, from, to)`, leaving Enter acceptance and ordinary Tab indentation intact. Verify selection and immediate single-step undo, Shift+Tab, Escape, repeated CTE name, a second statement and an offline profile. Test switching to a read-only profile without remounting the editor.
- [ ] Run `npx vitest run tests/live-templates.test.ts tests/shortcuts.test.ts` and `npx playwright test tests/ui/autocompletion.spec.ts tests/ui/workbench.spec.ts`. Commit `feat: expand built-in SQL templates in the editor`.

### Task 2. Build parameterized table SQL

**Files** — Create `src/queries/generateSql.ts` and `tests/generate-sql.test.ts`. Reuse `src/metadata/tableData.ts`, `src/metadata/types.ts` and `src/queries/sqlParameters.ts`.

**Interface** — `generateSql(input: GenerationInput, action: SqlAction): string | null`. A null result makes the action unavailable. Pass qualified name parts separately.

- [ ] Add table-driven tests. Run `npx vitest run tests/generate-sql.test.ts`. Confirm the missing builder, then the missing composite predicate.

```ts
const base = {
  engine: "postgresql", namespace: "sales", name: "Order", readOnly: false,
  ordinary: true, columns: ["tenant", "id", "Order Total"].map(name => ({
    name, generated: false, identityAlways: false, hasDefault: false
  })), primary: ["tenant", "id"]
} satisfies GenerationInput
it("uses the complete key and distinct value parameters", () => {
  const sql = generateSql(base, "update")!
  expect(sql).toContain('WHERE "tenant" = :key_tenant AND "id" = :key_id')
  expect(sqlParameters(sql, "postgresql").map(p => p.name))
    .toEqual([":set_order_total", ":key_tenant", ":key_id"])
  expect(generateSql({ ...base, primary: ["id", "missing"] }, "delete")).toBeNull()
})
```

- [ ] Define the pure builder contract and deterministic parameter naming. Use one used-name set per script. Generate ASCII names with role prefixes and a numeric suffix for collisions.

```ts
export type SqlAction = "columns" | "count" | "byKey" | "insert" | "update" | "delete"
export type GenerationInput = {
  engine: Engine; namespace: string; name: string; readOnly: boolean
  ordinary: boolean; primary: string[] | null
  columns: Pick<RelationColumn, "name" | "generated" | "identityAlways" | "hasDefault">[]
}
function parameter(role: "key" | "set" | "value", name: string, used: Set<string>) {
  const base = ":" + role + "_" + (name.toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "column")
  let next = base
  for (let n = 2; used.has(next); n++) next = base + "_" + n
  used.add(next)
  return next
}
```

- [ ] Quote each identifier using quoteIdentifier. Build SELECT with explicit columns in catalog order, COUNT(*) and SELECT by key. Use only PostgreSQL `rowKey.kind === "primary"` on an ordinary table. Require every distinct key column exactly once among visible columns. Check the corresponding declared primary key from info.keys in the adapter. Refuse missing, repeated, partial or mismatched keys.
- [ ] For INSERT omit generated, identityAlways and hasDefault columns. For UPDATE omit keys, generated and identityAlways fields. Refuse empty writes, views, external targets, read-only profiles and unknown flags. Require the complete predicate for UPDATE and DELETE. Terminate each script with one semicolon. Enforce the 1 MiB UTF-8 cap before opening a tab.
- [ ] Test keyword identifiers, literal dots, embedded quotes, normalized-name collisions, defaults, unique-only identifiers, inheritance parents with no verified rowKey, empty projection and read-only profiles. Check every placeholder with sqlParameters. Run `npx vitest run tests/generate-sql.test.ts tests/sql-parameters.test.ts tests/query-safety.test.ts`. Commit `feat: generate parameterized SQL from visible table metadata`.

### Task 3. Expose Generate SQL in the tree

**Files** — Modify `src/components/SchemaExplorer.vue` (openNodeMenu, chooseFromMenu, relationConsole), `src/metadata/objectActions.ts` and `src/queries/generateSql.ts`. Test `tests/database-objects.test.ts` and `tests/ui/navigation.spec.ts`. Reuse TreeMenu, guardedScript and App.openConsole.

**Interface** — `generationInput(profile: ConnectionProfile, node: MetadataNode, info: RelationInfo): GenerationInput | null`. Use `generate:<action>` menu IDs and `scriptConsole(profile, script)`.

- [ ] Add `Generate SQL opens a draft on reporting` to navigation.spec.ts. Run `npx playwright test tests/ui/navigation.spec.ts -g "Generate SQL"`.

```ts
await native(page)
await expand(page, "Warehouse", "reporting", "marts")
await tree(page).getByRole("treeitem", { name: "revenue", exact: true })
  .click({ button: "right" })
await page.getByRole("menuitem", { name: "Generate SQL", exact: true }).click()
await page.getByRole("menuitem", { name: "SELECT with columns" }).click()
await expect(editor(page)).toContainText('FROM "marts"."revenue"')
await expect(page.getByLabel("Query database")).toHaveText(/reporting/)
expect(await calls(page, "execute_query")).toEqual([])
```

- [ ] Add the submenu beside the existing SELECT action. Opening the main menu must stay synchronous. Use a capability-based first pass. Resolve detailed eligibility lazily on action selection, with an English reason if key or column metadata prevents generation. Keep search-hit restrictions and update exact menu-order assertions.
- [ ] Use parseRelationId, isDataRelation and relationConsole. Read fresh metadataApi.relation for write flags and keys under guardedScript. Use the complete children listing for ClickHouse and other read-only SELECT projections where relation metadata is unavailable. Filter out groups and reject truncated lists. Never infer write flags from column names. COUNT needs no columns. Reread the live profile and readOnly flag before emitting.
- [ ] Emit `emit("console", scriptConsole(profile, { sql, title, database }))`. Use the relation's database, including ClickHouse namespace. Pass no run flag. Verify the editor is visible and focused even after compact Open Data. Discard late responses after menu replacement, refresh, profile edits and route changes.
- [ ] Cover denied metadata, read-only tables, views, generated columns, an alternate database and a write template opened without execution. Explicit Run must open the existing parameter dialog. Run `npx vitest run tests/database-objects.test.ts tests/generate-sql.test.ts` and `npx playwright test tests/ui/navigation.spec.ts tests/ui/database-objects.spec.ts tests/ui/query-safety.spec.ts`. Commit `feat: open generated table SQL in a bound draft console`.


### Task 4. Describe safe editor positions and guard asynchronous edits

**Files** — Modify `src/editor/completionContext.ts` (bindingsOf, projectionOf, analyzeCompletion), `src/editor/completionDocument.ts` and `src/editor/config.ts`. Create `src/editor/productivityContext.ts`. Test `tests/completion-context.test.ts`, `tests/completion-document.test.ts` and `tests/completion-large-script.test.ts`.

**Interface** — Extend CompletionAnalysis with optional `site?: ProductivitySite`. Preserve existing request.mode and completion sources. The indexed analyzer must translate every added offset to a document position.

- [ ] Add tests in the existing `at` fixture. Run `npx vitest run tests/completion-context.test.ts` and confirm site is absent.

```ts
expect(at("SELECT * FROM orders o JOIN users u ON |").site)
  .toMatchObject({ kind: "join", right: { name: "u" }, left: [{ name: "o" }] })
expect(at("SELECT o.*| FROM orders o").site)
  .toMatchObject({ kind: "star", binding: { name: "o" }, from: 7, to: 10 })
expect(at("SELECT * FROM orders o WHERE o.status = |").site)
  .toMatchObject({ kind: "value", column: "status", binding: { name: "o" } })
```

- [ ] Derive sites from the current token segment before outer bindings are merged. Record the right JOIN binding and only earlier same-block bindings. For comparison values resolve an explicit qualifier or the sole unambiguous base source. For aliases require FROM/JOIN relation position with no following alias. Exclude CTEs, derived sources, functions, column-list renames, unsafe joins, strings, comments and over-limit statements.

```ts
export type ProductivitySite =
  | { kind: "alias"; used: string[] }
  | { kind: "star"; binding: Binding; from: number; to: number; qualified: boolean }
  | { kind: "join"; left: Binding[]; right: Binding }
  | { kind: "value"; binding: Binding; column: string }
```

- [ ] Reuse analyzeCompletionAt and the incremental statement index. Detect the exact projection star, including immediately after the token. Reject COUNT(*), multiplication, NATURAL, USING, ambiguous *, ClickHouse EXCEPT/REPLACE/APPLY and neighboring comments that would be erased. Do not rescan the full document per keystroke.
- [ ] Export `captureEdit(view: EditorView, owner: () => string, loader: () => CompletionLoader | null | undefined): () => boolean`. Capture document, cursor selection, tab ID and loader identity. Return a closure comparing each at application time. Also require the initiating view to be mounted and the request generation current at the call site. Keep hintSource's existing aborted/current/unchanged checks. Recheck on accepting a suggestion. Account for function-valued Completion.apply in browser tests.
- [ ] Test nested scopes, later joins, quoted dots, cursor in another statement, astral characters before the statement, changed search path and edits arriving before a delayed response. Run `npx vitest run tests/completion-context.test.ts tests/completion-document.test.ts tests/completion-large-script.test.ts`. Commit `feat: identify safe SQL productivity actions in the current block`.

### Task 5. Offer aliases and expand projection stars

**Files** — Create `src/editor/projectionSql.ts` and `tests/projection-sql.test.ts`. Modify `src/editor/config.ts` (relationOptions), `src/components/SqlRelationActions.vue` (contextmenu, generation and close), `src/components/SqlEditor.vue`, `src/editor/workbenchCommands.ts` and `src/App.vue`. Test `tests/completion-acceptance.test.ts` and `tests/ui/autocompletion.spec.ts`.

**Interface** — `aliasFor(name: string, used: readonly string[]): string` and `projectionSql(engine: Engine, qualifier: string | null, columns: readonly ColumnHint[]): string | null`. Expose `expandWildcard(): Promise<void>` through the editor ref and palette. Add `src/components/SqlRelationActions.vue` preview controls with English labels for Apply and Cancel.

- [ ] Add tests and run `npx vitest run tests/projection-sql.test.ts`.

```ts
it("allocates distinct aliases and quotes each segment", () => {
  expect(aliasFor("order_items", ["oi", "oi2"])).toBe("oi3")
  expect(projectionSql("postgresql", "o", [
    { name: "id", type: "int8" }, { name: "Unit Price", type: "numeric" }
  ])).toBe('o.id, o."Unit Price"')
  expect(projectionSql("postgresql", null, [])).toBeNull()
})
```

- [ ] Generate lowercase initials from underscore-separated name parts, falling back to `t`. Reserve names already visible in the block, CTEs and engine keywords. Use suffixes starting at 2. Offer a separate `orders AS o` option on explicit completion, ranked after the ordinary match. Avoid evicting normal options from MAX_RELATION_OPTIONS. Preserve an existing schema qualifier and skip an unfinished quote where replacing it would corrupt SQL.
- [ ] Build the projection using identifierSql for each segment. Preserve qualification of `o.*`. Keep source order. Reject duplicate names, empty lists, unknown qualifiers, partial or stale metadata. Show **Expand wildcard** before SqlRelationActions' current early return for missing relationReferenceAt. Fetch via loader, request, resolve and columns. Always call finish in finally.
- [ ] Preview the visible column list before applying it. Use captureEdit both after loading and on **Apply**. Replace only `[site.from, site.to)` via one CodeMirror transaction. Keep manual SQL edits in Open Data subject to the existing conversion and pending-edit rules. If guarded conversion is unavailable, disable this action on generated table tabs. Announce errors without changing SQL.
- [ ] In WebKit verify keyboard and context-menu access, undo, preserving a trailing comment, qualified names, a failed read, a truncated listing and switching tabs before the read settles. Confirm all old relation options still work. Run `npx vitest run tests/projection-sql.test.ts tests/completion-acceptance.test.ts` and `npx playwright test tests/ui/autocompletion.spec.ts tests/ui/navigation.spec.ts`. Commit `feat: suggest table aliases and expand visible projection columns`.

### Task 6. Normalize foreign keys and render complete predicates

**Files** — Create `src/queries/joinSql.ts` and `tests/join-sql.test.ts`. Inspect `src/metadata/types.ts`, `src/diagram/model.ts` and `src/editor/completionApply.ts`.

**Interface** — `JoinEdge` uses the existing DiagramRelationship shape. Export `edgesFor(database: string, relation: RelationHint, info: RelationInfo): JoinEdge[]` and `renderOn(engine: Engine, edge: JoinEdge, sourceAlias: string, targetAlias: string): string | null`.

- [ ] Run `npx vitest run tests/join-sql.test.ts` with this composite-key test and a second case missing one target column.

```ts
const edge = { id: "fk", source: "orders", target: "users", name: "orders_user_fk",
  pairs: [{ source: "tenant_id", target: "tenant_id" }, { source: "user_id", target: "id" }] }
expect(renderOn("postgresql", edge, "o", "u"))
  .toBe("o.tenant_id = u.tenant_id AND o.user_id = u.id")
expect(renderOn("postgresql", { ...edge, pairs: [] }, "o", "u")).toBeNull()
```

- [ ] Normalize foreignKeys and referencedBy to source/target relationId values using the resolved database. Reject empty or unequal column arrays before zipping. Deduplicate mirror records by source ID, target ID, constraint name and ordered pairs. Preserve multiple constraints and distinct alias assignments for self-joins.

```ts
export type JoinEdge = DiagramRelationship
export function renderOn(engine: Engine, edge: JoinEdge, sourceAlias: string, targetAlias: string) {
  if (!sourceAlias || !targetAlias || sourceAlias === targetAlias ||
      !edge.pairs.length || edge.pairs.some(p => !p.source || !p.target)) return null
  const ref = (a: string, c: string) => identifierSql(engine, a) + "." + identifierSql(engine, c)
  return edge.pairs.map(p => ref(sourceAlias, p.source) + " = " + ref(targetAlias, p.target))
    .join(" AND ")
}
```

- [ ] Add `edgeVisible(edge: JoinEdge, source: readonly string[], target: readonly string[]): boolean`. Check every endpoint column against readable metadata. Fail the entire edge on one missing pair. Require matching namespace and database, including for reverse lookups. Never synthesize a relationship from matching names.
- [ ] Test cross-schema duplicate names, quoted aliases, a missing second key, reverse direction, two foreign keys to users and two bindings of employees. Run `npx vitest run tests/join-sql.test.ts tests/er-diagram.test.ts`. Commit `feat: normalize declared relationships into complete join predicates`.

### Task 7. Offer verified JOIN predicates in CodeMirror

**Files** — Modify `src/metadata/completionCatalog.ts`, `src/metadata/useConsoleMetadata.ts` and `src/editor/config.ts`. Create `src/editor/joinCompletion.ts`. Test `tests/console-completion.test.ts`, `tests/completion-acceptance.test.ts` and `tests/ui/autocompletion.spec.ts`.

**Interface** — Add optional `relationships?(relation: RelationHint): Promise<JoinEdge[] | null>` to CatalogRequest. Extend the injected API types with `Partial<Pick<MetadataApi, "relation">>`. Export `joinOptions(engine: Engine, site: Extract<ProductivitySite, { kind: "join" }>, catalog: CatalogRequest): Promise<Completion[]>`.

- [ ] Reuse the existing public.users and public.orders columns in the acceptance fixture and add a metadata_relation equivalent with `orders_user_fk`. Run `npx vitest run tests/completion-acceptance.test.ts`.

```ts
it("offers the foreign key after ON", async () => {
  const result = await at("SELECT * FROM orders o JOIN users u ON |", "postgresql")
  expect(result.catalog).toContain("o.user_id = u.id")
})
```

- [ ] For the right relation read metadataApi.relation once. Normalize outgoing and incoming links. Resolve earlier bindings with catalog.resolve and match fully qualified IDs. Check both ends with catalog.columns before rendering. Never fan out relation reads for the entire search path. Skip ClickHouse, unknown routes and unsupported providers.
- [ ] Use the existing ensure, within, generation and per-profile queue. Cache only normalized edges in a bounded map keyed by context and relation. Bound entries by MAX_COLUMN_ENTRIES, release on forget/dispose and share the attempt budget with columns. If a provider omits an incoming list, allow a bounded lookup of the actual left source for its outgoing keys. Suppress candidates when a necessary read is incomplete.
- [ ] At an explicit empty ON request or a typed predicate prefix, append verified options to ordinary expression hints. Use predicate as label, constraint name and direction as detail, with an informational marker on Redshift. Disable broad validFor reuse for structural suggestions. Check context again on apply and avoid replacing an existing ON expression.
- [ ] Test two candidates, no FK, self-join, aliased CTE shadowing, stale database, partial permissions, retry, timeout, rapid typing and offline local keywords. Assert ordinary SELECT completion adds zero relation calls. Run `npx vitest run tests/console-completion.test.ts tests/completion-acceptance.test.ts tests/use-console-metadata.test.ts` and `npx playwright test tests/ui/autocompletion.spec.ts`. Commit `feat: complete JOIN conditions from declared foreign keys`.


### Task 8. Generate JOIN scripts from a table or diagram

**Files** — Extend `src/queries/joinSql.ts`. Create `src/components/JoinBuilder.vue` using `src/platform/useModalDialog.ts`. Modify `src/components/SchemaExplorer.vue`, `src/components/ErDiagram.vue` and `src/App.vue`. Test `tests/join-sql.test.ts`, `tests/ui/navigation.spec.ts` and `tests/ui/schema-explorer.spec.ts`.

**Interface** — `joinScript(engine: Engine, root: string, tables: DiagramTable[], edges: JoinEdge[]): string | null`. JoinBuilder emits `draft: [sql: string]`. Each owner rechecks its route before opening the independent console.

- [ ] Use the existing public.orders → sales.customers diagram fixture. Run `npx playwright test tests/ui/schema-explorer.spec.ts -g "diagram generates"` with a test named `diagram generates the selected composite join`. After opening the schema diagram and focusing orders, assert the preview and zero executions.

```ts
await page.getByRole("button", { name: "Generate JOIN" }).click()
const dialog = page.getByRole("dialog", { name: "Generate JOIN" })
await dialog.getByRole("checkbox", { name: /orders_customer_fk/ }).check()
await dialog.getByRole("button", { name: "Open in SQL console" }).click()
await expect(page.getByLabel("SQL editor")).toContainText('"sales"."customers"')
await expect(page.getByLabel("SQL editor")).toContainText("customer_id")
await expect(page.getByLabel("SQL editor")).toContainText(" AND ")
expect(await executed(page)).toEqual([])
```

- [ ] Validate the graph from explicit edge IDs. Start with the chosen root, repeatedly remove the first selected edge crossing from a visited table to an unvisited table, and append the latter. Stop with an explanation when no edge crosses and edges remain. Reject cycles, disconnected selections, duplicate IDs, unavailable tables and incomplete endpoints. For one self-relationship allocate two aliases for two roles. Do not reuse one alias for both.
- [ ] Build a SELECT listing each alias's visible columns followed by qualified FROM and INNER JOIN clauses. Allocate aliases with aliasFor, render source and target in FK order via renderOn even when traversing backward. Show a read-only SQL preview and a reason for every disabled submission. Enforce the script size cap. Keep checkbox selection separate from diagram highlighting and pan/zoom state.
- [ ] In the table submenu open **JOIN related tables…** with direct incoming/outgoing relationships only. Fetch endpoint metadata lazily on selection. In ErDiagram feed graph.tables and graph.relationships to the same builder. Verify selected constraints and readable endpoints against fresh metadata before finalizing. Cancel on generation change, inactive diagram, new selection or changed profile target. Preserve the existing diagram tab and emit a draft to App.openConsole with the diagram database.
- [ ] Test three tables, multiple choices to the same target, self-join, reverse edges, restricted columns, refresh, a disconnected graph and keyboard cancellation. Run `npx vitest run tests/join-sql.test.ts tests/er-diagram.test.ts` and `npx playwright test tests/ui/schema-explorer.spec.ts tests/ui/navigation.spec.ts`. Commit `feat: turn selected table relationships into editable JOIN queries`.

### Task 9. Read PostgreSQL enum labels through typed metadata IPC

**Files** — Modify `src-tauri/src/metadata/postgres/tree.rs`, `src-tauri/src/metadata/mod.rs`, `src-tauri/src/lib.rs`, `src/metadata/types.ts`, `src/metadata/api.ts`, `tests/ipc-contract.test.ts` and `src-tauri/src/metadata/postgres/live_tests/relations.rs`. Regenerate `src/ipc/generated/commands.ts` with `scripts/generate-ipc.mjs`.

**Interface** — `metadata_enum_labels(profile_id: String, node_id: String, column: String) -> Result<Vec<String>, String>` plus AppHandle and MetadataManager state as in metadata_relation. `MetadataApi.enumLabels(profileId: string, nodeId: string, column: string): Promise<string[]>`. Read at most 101 labels so the UI can distinguish 100 from a truncated list.

- [ ] Add the IPC assertion and an isolated native test named `live_enum_labels_respect_column_access`. Run `npm run typecheck:tests` and expect the command to be missing.

```ts
expectTypeOf<CommandResult<"metadata_enum_labels">>().toEqualTypeOf<string[]>()
```

- [ ] In the native test use live_draft and a unique schema as in the existing relations fixture. Create a scalar enum with labels in non-alphabetical order including an apostrophe, an array of the same type and a plain text column. Test restricted access with a non-owner role granted SELECT only on one column. Use the same catalog client under that role. Restore the role and remove only the test-owned objects during cleanup.
- [ ] Implement `PostgresCatalog::enum_labels(&mut self, id: &NodeId, column: &str)`. Validate identifiers, require a relation node and Engine::PostgreSql, select the node database and pass the three names as parameters to the existing timeout-bound query helper. Decode labels with try_get and catalog_error.

```sql
SELECT e.enumlabel::text
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
JOIN pg_catalog.pg_enum e ON e.enumtypid = a.atttypid
WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3
  AND c.relkind IN ('r','p','v','m','f')
  AND a.attnum > 0 AND NOT a.attisdropped
  AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')
ORDER BY e.enumsortorder
LIMIT 101
```

- [ ] Call crate::connections::model::validate_id and model::identifier for the profile and column respectively. Follow MetadataManager::relation for slot, lock, until_disconnected, open and settle. Explicitly reject Redshift even though it shares Catalog::Postgres. Register the Tauri handler beside metadata_relation. Use invokeCommand from metadata/api.ts. Update any complete MetadataApi mocks listed by typecheck. Keep the new API optional on partial completion test doubles.
- [ ] Run `node scripts/generate-ipc.mjs`, `node scripts/check.mjs --ipc`, `npm run typecheck:tests` and `npx vitest run tests/ipc-contract.test.ts tests/ipc-generator.test.ts`. Verify only the intended generated contract changes. Include a non-ignored unit test for bad node kind and unsupported engine handling before database access.
- [ ] On the project's isolated PostgreSQL fixture run `cargo test --manifest-path src-tauri/Cargo.toml --locked live_enum_labels_respect_column_access -- --ignored` with SONICDB_TEST_PG_PORT configured. Require one executed passing test. Check empty results for hidden, non-enum, dropped and array columns, order and the 101-row ceiling. Record missing fixture coverage explicitly if unavailable. Commit `feat: expose bounded PostgreSQL enum labels for readable columns`.

### Task 10. Complete enum literals without sampling data

**Files** — Modify `src/metadata/completionCatalog.ts`, `src/metadata/useConsoleMetadata.ts` and `src/editor/config.ts`. Create `src/editor/enumCompletion.ts`. Test `tests/console-completion.test.ts`, `tests/completion-acceptance.test.ts` and `tests/ui/autocompletion.spec.ts`.

**Interface** — `CatalogRequest.enumLabels?(relation: RelationHint, column: string): Promise<string[] | null>` and `enumLiteral(label: string): string`.

- [ ] Add a comparison test using a dedicated `public.shipments` fixture with a status enum. Return labels from the fake metadata API, count reads, and run `npx vitest run tests/completion-acceptance.test.ts`. Expect the missing enum suggestion.

```ts
const hit = await at("SELECT * FROM shipments s WHERE s.status = |", "postgresql")
expect(hit.catalog).toContain("O'Brien")
expect(hit.accept("O'Brien")).toContain("s.status = E'O''Brien'")
```

- [ ] Add enumLabels to the optional provider pick. Use the same generation-aware bounded queue as Task 7, keyed by database, profile target, namespace, relation and column. Keep only the first 100 labels, mark 101 as truncated, cache empty results separately from failures, and clear on refresh, profile change, disconnect and committed DDL. Do not cache label lists on disk.
- [ ] Require a Task 4 value site, PostgreSQL and a resolved readable column. Run the lookup only for explicit completion or a value prefix. Import sqlValue from src/queries/gridCopy.ts. Use the existing SQL value encoder with a text type, including for labels spelled NULL, true or 123. Retain label case. Escape display control characters and give empty labels a visible display name. Use the raw label for the applied value.

```ts
export function enumLiteral(label: string): string {
  return sqlValue({ data: label, isNull: false, encoding: "utf8" }, "postgresql", "text")
}
```

- [ ] Keep declaration order within the enum section using bounded boosts. Keep ordinary expression candidates usable. Verify actual keyboard acceptance in WebKit because the Vitest accept helper handles string apply values only. Assert Enter edits the SQL without submitting it and undo restores the original token.
- [ ] Test apostrophes, backslashes, Unicode, empty labels, same type name in another schema, non-enums, ambiguous columns, strings, a delayed tab switch and no enum calls for ClickHouse or Redshift. Run `npx vitest run tests/completion-acceptance.test.ts tests/console-completion.test.ts tests/use-console-metadata.test.ts` and `npx playwright test tests/ui/autocompletion.spec.ts`. Commit `feat: complete PostgreSQL enum values as escaped SQL literals`.

### Task 11. Verify and document the full authoring workflow

**Files** — Update `README.md` under Editor, SQL completion, Schema explorer and Saved queries. Extend `tests/ui/navigation.spec.ts`. Use the existing benchmark and check scripts.

- [ ] Repeat `npm run bench:completion` on the same machine after Task 10. Compare warm, cold and large-script scenarios and read counts. Investigate any new ordinary-typing metadata requests, unbounded work or timing regression beyond normal repeated-run variance.
- [ ] Add a test named `SQL productivity authoring stays local until Run`. Open an alternate-database table, generate SELECT with columns, add an alias and JOIN, accept the verified ON candidate, then stage an enum condition and switch tabs. Confirm the draft survives, no execute_query occurred, and explicit Run submits once to the original profile and database. Keep this integration test read-only.
- [ ] Document the support matrix, four abbreviations, field navigation, alias option, wildcard preview, key requirements, named placeholders, FK ambiguity, declaration-only Redshift behavior and enum lookup limits. Include a short orders/users example and the existing Refresh escape hatch for changed metadata.
- [ ] Run `git diff --check`, `npm run check:all` and `git status --short`. Check generated IPC freshness, formatting, frontend builds, Rust tests and Clippy, WebKit, CSP and prior Everyday UX behavior. Full checks do not establish live database coverage.
- [ ] Run desktop smoke checks on disposable development profiles where available. Verify PostgreSQL composite keys and enum visibility, ClickHouse quoting after USE, Redshift informational constraints, offline templates, read-only behavior, and undo after a profile change. Record the tested engines, skipped live cases, benchmark comparison and outstanding issues by scenario A–F.
- [ ] Commit `docs: explain SQL productivity workflows and engine support`. Finish with a verification report. Keep release packaging, signing and publishing separate.
