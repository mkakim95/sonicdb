# Plan 001: Show the backend's own refusal message when `execute_query` rejects

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat 55643bc..HEAD -- src/queries/sessions.ts tests/query-sessions.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `55643bc`, 2026-09-27

## Why this matters

When the Rust command `execute_query` refuses a statement, it rejects the IPC
call with a sentence written for the user (a Rust `Err(String)`), for example
"At most 32 query sessions may be open. Disconnect an unused tab." The frontend
passes only three of these sentences through. Every other one becomes
"Query execution failed. Use Reconnect if session state was lost." That advice
is wrong for these cases, and it can do harm: Reconnect throws the session
away, including an open PostgreSQL transaction, when the real fix is to close
a tab, unpin a result or shorten the SQL. After this plan the user sees the
backend's own sentence. The generic text stays only for real transport
failures.

## Current state

- `src/queries/sessions.ts` — the `QuerySessions` class owns per-tab session
  state. `run()` calls `submit()`, which calls `this.api.execute(...)`. The
  rejection handler is at lines 525–536:

  ```ts
  // src/queries/sessions.ts:525-536
        .catch((error) => {
          if (!s.closing) {
            if (display) this.retirePreview(s, queryId);
            const message =
              error instanceof Error ? error.message : String(error);
            s.error =
              message.startsWith("This connection is read-only.") ||
              message.startsWith("Dangerous SQL requires confirmation.") ||
              message.startsWith("The connection mode changed.")
                ? message
                : "Query execution failed. Use Reconnect if session state was lost.";
          }
        })
  ```

- How rejections arrive. Tauri's `invoke` rejects with the command's `Err`
  value itself, and for these commands that value is a **string**, not an
  `Error`. The Playwright mocks in `tests/ui/*.spec.ts` follow the same shape,
  for example `throw "Select at most 10,000 retained cells to copy.";` at
  `tests/ui/results.spec.ts:178`. JavaScript-side failures, such as a lost IPC
  bridge, arrive as `Error` instances. The unit tests simulate those with
  `new Error("transport unavailable")` (`tests/query-sessions.test.ts:727`).

- Messages the backend sends today that the current code hides. All of them
  are static, hand-written sentences, and none contains credentials or SQL:
  - `src-tauri/src/queries/mod.rs` (`SessionManager::reserve`, around lines
    145–205):
    - "Invalid editor tab identifier."
    - "SQL must contain between 1 byte and 1 MiB, without NUL characters."
    - "At most 32 query sessions may be open. Disconnect an unused tab."
    - "Session is closing. Wait for cleanup."
    - "This tab already has a running operation."
    - "Disconnect this tab before changing its connection profile."
    - "Disconnect this tab before changing its database."
    - "Session was lost. Use Reconnect before starting a new session; prior session state cannot be restored."
  - `src-tauri/src/queries/results.rs:390`: "Global result budget cannot fit another result; release an existing result."
  - `src-tauri/src/queries/safety.rs:21`: "SQL must be at most 1 MiB, without NUL characters."
  - `src-tauri/src/connections/store.rs:187`: "This connection no longer exists. Reload the connection list."
  - `src-tauri/src/queries/commands.rs`: "Query worker could not complete."

  Connection failures (bad password, TLS, SSH host key) do **not** travel this
  way. They come back as a resolved `QueryOutcome` with `status: "failed"` and
  are already shown. This plan does not touch them.

- Why the generic text exists. `docs/plans/M1-query-sessions.md:17` says
  profile credentials must never be "included in raw errors". Every backend
  `Err` listed above is a constant, so showing it does not break that rule.
  Keep the generic fallback for anything that is not a backend string.

- Conventions. The module exports small pure helpers next to the class, for
  example `export function selectedSql(state: EditorState): string` at
  `src/queries/sessions.ts:116`. Comments explain *why* in full sentences. The
  UI text is English (`AGENTS.md`). Formatting is Prettier (`npm run format`).

- The test pattern is `tests/query-sessions.test.ts`. Its `fixture()` (lines
  24–47) builds a mocked `api` and a `QuerySessions`. Tests call
  `sessions.select("a", "p")`, then `await sessions.run("a", "<sql>")`, then
  read `sessions.get("a").error`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Unit tests (one file) | `npx vitest run tests/query-sessions.test.ts` | all pass |
| Unit tests (all) | `npm run test` | all pass (679+ tests at planning time) |
| Typecheck + build | `npm run build` | exit 0 |
| Format check | `npm run format:check` | "All matched files use Prettier code style!" |
| WebKit UI tests (optional, slow) | `npx playwright install webkit && npm run test:ui` | all pass |

## Scope

**In scope** (the only files you should modify):
- `src/queries/sessions.ts`: the rejection handler and one new exported helper
- `tests/query-sessions.test.ts`: new tests only

**Out of scope** (do NOT touch):
- Anything under `src-tauri/`. The backend messages are already right.
- The `authorize` failure path at `src/queries/sessions.ts:~359` ("Could not
  check query safety…"). It is a different flow.
- `reconnect()` error handling (already shows the real message).
- Any Playwright spec. No existing spec asserts the generic sentence
  (`grep -rn "Query execution failed" tests` returns nothing).

## Git workflow

- Branch: `advisor/001-show-backend-query-refusals`
- The repo uses conventional commits, for example `fix: correct SQL completion edge cases`.
  Use `fix: show the backend's reason when a query is refused`.
- Do NOT push or open a PR unless the operator told you to.

## Steps

### Step 1: Add a pure helper that picks the message

In `src/queries/sessions.ts`, add this exported function next to
`selectedSql` (above the `QuerySessions` class). Keep its name and behaviour:

```ts
/** Refusals the frontend has always shown even when they arrive as an Error. */
const SHOWN_REFUSALS = [
  "This connection is read-only.",
  "Dangerous SQL requires confirmation.",
  "The connection mode changed.",
];
const EXECUTION_FAILED =
  "Query execution failed. Use Reconnect if session state was lost.";

/**
 * What the toolbar says when `execute_query` itself rejects. The backend
 * rejects with a sentence written for the user — a Rust `Err(String)` arrives
 * here as a plain string — so it is shown as it is. Anything else is a failure
 * of the bridge rather than a refusal, and gets the generic advice.
 */
export function executionFailureMessage(error: unknown): string {
  if (typeof error === "string") return error.trim() || EXECUTION_FAILED;
  const message = error instanceof Error ? error.message : "";
  return SHOWN_REFUSALS.some((prefix) => message.startsWith(prefix))
    ? message
    : EXECUTION_FAILED;
}
```

**Verify**: `npm run build` → exit 0.

### Step 2: Use the helper in the rejection handler

Replace the body shown in "Current state" (lines 525–536) so that only the
message choice changes:

```ts
      .catch((error) => {
        if (!s.closing) {
          if (display) this.retirePreview(s, queryId);
          s.error = executionFailureMessage(error);
        }
      })
```

Do not change `retirePreview`, the `.finally(...)` block after it, or anything
else in `submit()`.

**Verify**: `grep -n "Query execution failed" src/queries/sessions.ts` → exactly one match, the `EXECUTION_FAILED` constant.
**Verify**: `npx vitest run tests/query-sessions.test.ts` → all existing tests pass.

### Step 3: Add tests

Add a new `describe("execution refusals", ...)` block at the end of
`tests/query-sessions.test.ts`. Build each case with the existing `fixture()`.
Cover these cases:

1. The pure helper, called directly (import `executionFailureMessage` from
   `../src/queries/sessions`):
   - `"At most 32 query sessions may be open. Disconnect an unused tab."` → returned unchanged.
   - `"   "` (whitespace only) → the generic sentence.
   - `new Error("transport unavailable")` → the generic sentence.
   - `new Error("This connection is read-only. SQL writes and session-setting changes are disabled.")` → returned unchanged (this was already the behaviour).
   - `undefined` → the generic sentence.
2. Through `QuerySessions`:
   - `api.execute.mockRejectedValueOnce("Global result budget cannot fit another result; release an existing result.")`,
     then `sessions.select("a", "p")` and `await sessions.run("a", "select 1")`
     → `sessions.get("a").error` equals that exact sentence, and
     `sessions.get("a").busy` is `false`.
   - `api.execute.mockRejectedValueOnce(new Error("IPC lost"))` → `error` equals
     `"Query execution failed. Use Reconnect if session state was lost."`.

**Verify**: `npx vitest run tests/query-sessions.test.ts` → all pass, including the new tests (at least 7 new assertions).

### Step 4: Full checks

**Verify**: `npm run test` → all pass.
**Verify**: `npm run build` → exit 0.
**Verify**: `npm run format:check` → passes. If it fails, run `npm run format` and check that only in-scope files changed.

## Test plan

- New unit tests in `tests/query-sessions.test.ts`, as listed in Step 3.
  Follow the style of the existing test at lines ~715–731 (it uses
  `api.execute.mockRejectedValueOnce(new Error("transport unavailable"))`).
- No UI test is required. If you run `npm run test:ui`, it must still pass.

## Done criteria

- [ ] `npm run test` exits 0 and the new `execution refusals` tests exist and pass
- [ ] `npm run build` exits 0
- [ ] `npm run format:check` exits 0
- [ ] `grep -c "message.startsWith(\"This connection is read-only.\")" src/queries/sessions.ts` → `0` (the old inline chain is gone)
- [ ] `git status --short` lists only `src/queries/sessions.ts`, `tests/query-sessions.test.ts` and `plans/README.md`
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The `.catch((error) => { ... })` block in `src/queries/sessions.ts` no longer
  matches the excerpt (for example, someone already changed the mapping).
- An existing test in `tests/query-sessions.test.ts` or `tests/ui/` asserts the
  generic sentence for a **string** rejection. That would mean the masking was
  intended somewhere; report the test name.
- You find a backend `Err` on the `execute_query` path built with `format!`
  from a password, SQL text or connection string. Search with
  `grep -n "format!" src-tauri/src/queries/commands.rs src-tauri/src/queries/mod.rs`
  and inspect each hit inside `execute_query` / `reserve`. Showing such a
  message could leak data, so report it instead of shipping.

## Maintenance notes

- This makes a contract explicit: **a string rejected by a Tauri command is
  user-facing text.** Backend authors must keep `Err(String)` values
  free of secrets and internals. Every current site in `src-tauri/src` already
  maps errors to constants with `map_err(|_| CONSTANT)`. Review new `Err`s with
  that in mind.
- Other `invoke` call sites have their own error handling and are out of scope.
  If a similar mask is found elsewhere, reuse `executionFailureMessage` or a
  sibling helper.
