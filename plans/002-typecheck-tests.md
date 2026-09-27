# Plan 002: Type-check the test suites and fix the fixtures that drifted

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat 55643bc..HEAD -- tsconfig.json package.json tests/ src/queries/sessions.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Changes to `tests/query-sessions.test.ts`
> and `src/queries/sessions.ts` made by plan 001 are expected. Only new tests
> and one helper function should have been added there.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: none. If plan 001 is in progress, finish it first, because both touch `tests/query-sessions.test.ts`.
- **Category**: tests
- **Planned at**: commit `55643bc`, 2026-09-27

## Why this matters

`vue-tsc --noEmit` checks only `src/`, and Vitest and Playwright strip
TypeScript types without checking them. As a result, about 24,000 lines under
`tests/` are never type-checked. When checked, they report **52 type errors**.
Most of them are fixtures that no longer match production types: a
`ConnectionProfile` without `readOnly`, a `TableSource` without `nodeId`, a
`MetadataApi` stub without `searchPath`, and API calls with the wrong number
of arguments. Such a test can pass while exercising a shape that production
never produces. After this plan, `npm run check`, which CI already runs, fails
whenever a test fixture drifts from the real types.

## Current state

- `tsconfig.json:23` covers only `src`:
  ```json
  "include": ["src/**/*.ts", "src/**/*.d.ts", "src/**/*.tsx", "src/**/*.vue"],
  "references": [{ "path": "./tsconfig.node.json" }]
  ```
  It already sets `strict`, `noUnusedLocals`, `noUnusedParameters` and
  `resolveJsonModule`.
- `package.json` scripts (relevant lines):
  ```json
  "build": "vue-tsc --noEmit && vite build",
  "test": "vitest run",
  "test:ui": "playwright test",
  "check": "npm run test && npm run build",
  ```
  CI (`.github/workflows/check.yml`) runs `npm run check`, and so does
  `scripts/check.mjs` (`npm run check:all`).
- `vitest.config.ts` includes `tests/**/*.test.ts`. `playwright.config.ts` uses
  `testDir: "./tests/ui"` (files `*.spec.ts`, plus the helper `tests/ui/rowMenu.ts`).
- The 52 errors, grouped by cause (measured at `55643bc` with a tsconfig that
  extends the root one and adds `tests/**/*.ts`):
  1. **UUID-typed id generator (2 errors).** `QuerySessions` declares
     `private uuid = () => crypto.randomUUID(),` at `src/queries/sessions.ts:157`,
     so TypeScript infers the return type as the template literal type
     `` `${string}-${string}-${string}-${string}-${string}` ``. Tests pass
     `` () => `query-${++sequence}` `` (`tests/query-sessions.test.ts:45`,
     `tests/query-safety.test.ts:69`).
  2. **Untyped `vi.fn` for `execute` (about 23 errors).** In `tests/query-sessions.test.ts`
     `fixture()` (lines 24–47), `execute: vi.fn(() => execution.promise)` takes
     zero parameters. So `mockImplementation(async (_tab, _profile, queryId, sql) => …)`
     gets implicit-`any` parameters (TS7006, lines 52, 236, 701, 734), argument
     mismatches (TS2345), and `mock.calls.map((call) => call[3])` indexes an
     empty tuple (TS2493, lines 69, 78).
  3. **Fixtures missing required fields (TS2741/TS2739/TS2322/TS2345):**
     - `tests/paging.test.ts:24`: `TableSource` without `nodeId`
     - `tests/sidebar-rows.test.ts:7`: `ConnectionProfile` without `readOnly`
     - `tests/table-data.test.ts:22`, `tests/use-table-browser.test.ts:19`: `ConnectionProfile` missing fields
     - `tests/metadata-tree.test.ts:40`, `tests/use-schema-explorer.test.ts:57`: `MetadataApi` stub without `searchPath`
     - `tests/query-status.test.ts:31`: `QueryTab` fixture missing fields
     - `tests/connection-form.test.ts:151,155`: `ssh` object literal does not satisfy the SSH settings type
     - `tests/table-edits.test.ts:134,137`: row literals do not satisfy the row edit type
  4. **Wrong arity:** `tests/metadata-tree.test.ts:357,403` pass three arguments
     (`load(profileId, parentId, refresh)`) to a helper that takes two.
  5. **Union not narrowed:** `tests/sidebar-rows.test.ts:68` reads `row.profile`
     and `row.depth` after excluding only `kind === "folder"`.
  6. **Unused parameters (TS6133):** `tests/sidebar-rows.test.ts:102`,
     `tests/use-schema-explorer.test.ts:74,75`.
  7. **Implicit any:** `tests/use-workspace.test.ts:73` (`getItem: (key) => …`).
  8. **Library type:** `tests/editor-appearance.test.ts:38` reads `attrs.class`
     on CodeMirror's `AttrSource`.
  9. **Browser global in Playwright specs (7 errors):** `window.__TAURI_INTERNALS__`
     in `tests/ui/autocompletion.spec.ts:50,200`, `data-editing.spec.ts:139`,
     `navigation.spec.ts:153`, `query-console.spec.ts:101`, `table-pager.spec.ts:70`,
     `workspace-restore.spec.ts:65`. Other specs already write `(window as any)`.
  10. **Untyped mock object:** `tests/ui/connections.spec.ts:95` reads `draft.ssh`
      on an inferred object type that lacks `ssh`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck tests (after Step 1) | `npm run typecheck:tests` | exit 0 (after Step 3) |
| Unit tests | `npm run test` | all pass |
| Typecheck + build | `npm run build` | exit 0 |
| Full frontend check | `npm run check` | exit 0 |
| WebKit UI tests | `npx playwright install webkit && npm run test:ui` | all pass |
| Format | `npm run format:check` | passes |

## Scope

**In scope:**
- `tsconfig.test.json` (create)
- `package.json`: the `scripts` block only
- `tests/**/*.ts`: type-only fixes (see rules below)
- `tests/ui/tauri-globals.d.ts` (create)
- `src/queries/sessions.ts`: **only** the type annotation of the `uuid`
  constructor parameter at line 157

**Rules for editing tests.** Fix types; do not change what a test checks.
- Do not delete or skip any test, `it`, or `expect`.
- Do not change the expected value of any assertion (the argument of
  `toBe`/`toEqual`/`toMatch`/`toThrow`/…).
- You may add missing fixture fields. Use the neutral value that production
  uses by default: `readOnly: false`, `searchPath: vi.fn(async () => [])`, and
  so on. You may also type mocks, narrow unions, remove unused parameters, and
  add `as const`.
- Avoid `as any` and `@ts-expect-error`. Use a precise type instead. The one
  exception is the `Window` declaration below.

**Out of scope:**
- Any other change under `src/`. If a test error can only be fixed by changing
  production code, see STOP conditions.
- `tsconfig.json` itself. Keep production type-checking unchanged.
- `vitest.config.ts`, `playwright.config.ts`, `.github/`

## Git workflow

- Branch: `advisor/002-typecheck-tests`
- Conventional commits, for example `test: type-check test suites and fix drifted fixtures`.
  One commit for the tooling (Steps 1–2), then one commit per group of fixes is fine.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Add the test tsconfig and script

Create `tsconfig.test.json` in the repo root:

```json
{
  "extends": "./tsconfig.json",
  "include": [
    "src/**/*.ts",
    "src/**/*.d.ts",
    "src/**/*.tsx",
    "src/**/*.vue",
    "tests/**/*.ts"
  ]
}
```

In `package.json` `scripts`, add
`"typecheck:tests": "vue-tsc --noEmit -p tsconfig.test.json"`. Do **not**
change `check` yet.

**Verify**: `npm run typecheck:tests; echo $?` → exit code 2 with about 52
`error TS` lines, all of them in `tests/`. Count them with
`npm run typecheck:tests 2>&1 | grep -c "error TS"`. A count of ±5 is fine.
Errors under `src/` are a STOP.

### Step 2: Declare the Tauri test global

Create `tests/ui/tauri-globals.d.ts`:

```ts
export {};

declare global {
  interface Window {
    /** The Tauri IPC bridge, which each UI spec replaces with its own mock. */
    __TAURI_INTERNALS__: any;
  }
}
```

**Verify**: `npm run typecheck:tests 2>&1 | grep -c "__TAURI_INTERNALS__"` → `0`.

### Step 3: Fix the remaining errors, one group at a time

Work through groups 1–8 and 10 from "Current state". After each file, run
`npm run typecheck:tests 2>&1 | grep "error TS" | grep <file>` and expect no output.
Guidance for each group:

- **Group 1:** change `src/queries/sessions.ts:157` to
  `private uuid: () => string = () => crypto.randomUUID(),`. This is a type
  annotation only.
- **Group 2:** in `fixture()` of `tests/query-sessions.test.ts`, type the mock
  from the real interface. Import `type QueryApi` from `../src/queries/sessions`
  and write `execute: vi.fn<QueryApi["execute"]>(() => execution.promise)`.
  Callbacks passed to `mockImplementation` then get typed parameters. Where a
  callback returns a partial outcome object, keep the object as it is and type
  the return with a cast to `QueryOutcome` through `unknown`
  (`as unknown as QueryOutcome`). Do this only when adding the missing fields
  would make the test noisy.
- **Groups 3, 5, 6, 7, 10:** follow the rules in "Scope".
- **Group 4:** in `tests/metadata-tree.test.ts`, check the signature of the
  helper that `schema()` returns. If it ignores `refresh`, drop the third
  argument at lines 357 and 403. If the test depends on `refresh` being
  honoured, STOP.
- **Group 8:** narrow the type before reading `class`, for example
  `typeof attrs === "object" && attrs && "class" in attrs ? String(attrs.class) : ""`.
  The test's regular expression must stay the same.

**Verify**: `npm run typecheck:tests` → exit 0.
**Verify**: `npm run test` → all pass, with the same number of tests as before
this plan (at planning time: 56 files, 679 tests, plus any tests from plan 001).

### Step 4: Put the typecheck in the standard check

Change the `check` script in `package.json` to:

```json
"check": "npm run test && npm run typecheck:tests && npm run build",
```

**Verify**: `npm run check` → exit 0.
**Verify**: `npx playwright install webkit && npm run test:ui` → all pass.
Skip this only if no graphical WebKit is available, and say so in your report.
**Verify**: `npm run format:check` → passes. Include `tsconfig.test.json` in your
check: `npx prettier --check tsconfig.test.json tests/ui/tauri-globals.d.ts`.

## Test plan

- No new behavioural tests. The deliverable is that the existing suites
  type-check.
- Regression guard: temporarily add `const _x: number = "no";` to any test
  file and run `npm run check`. It must fail. Remove the line afterwards.

## Done criteria

- [ ] `npm run typecheck:tests` exits 0
- [ ] `npm run check` exits 0 and its script includes `typecheck:tests`
- [ ] `npm run test` reports the same test count as before the plan
- [ ] `grep -rn "as any" tests --include=*.test.ts | wc -l` is not higher than before the plan. Record both numbers in your report.
- [ ] `git diff 55643bc -- src/ | grep '^[-+][^-+]'` shows only the `uuid` annotation line change (plus plan 001's changes, if that plan landed)
- [ ] `plans/README.md` status row updated

## STOP conditions

- Step 1 reports errors under `src/`, or a count far from 52 (below 40 or above 65).
- A test can only type-check if you change an assertion's expected value, or a
  production type or function other than the `uuid` annotation. That means the
  test and the product disagree. Report the file, line and both shapes. It may
  be a real bug.
- Group 4: the test relies on the third argument.
- Fixing a fixture makes a previously passing test fail. Report it: the
  fixture now matches production, and the test was passing only because of the
  drift.

## Maintenance notes

- New test files get checked automatically through `tests/**/*.ts`.
- The Playwright mocks (`tests/ui/*.spec.ts`) still use `args: any` for IPC
  arguments. Typed IPC mocks are a separate, larger piece of work (the
  "IPC contract" finding in `plans/README.md`) that builds on this plan.
- Keep `tsconfig.test.json` extending the root config so both checks share
  compiler options.
