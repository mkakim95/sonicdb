# Plan 006 (spike): Check one IPC type across Rust and TypeScript, and document how to extend it

> **Executor instructions**: This is a **spike**. Build one working slice,
> measure what it costs, and write down what you learned. Do not try to cover
> all 53 commands. Follow the steps, run every verification, and honour the
> STOP conditions. When done, update the status row for this plan in
> `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 898d48d..HEAD -- src-tauri/src/queries/model.rs src-tauri/src/connections/model.rs src/queries/sessions.ts src-tauri/Cargo.toml .github/workflows/check.yml .prettierignore`
> On a mismatch with the excerpts below, STOP.

## Status

- **Priority**: P3
- **Effort**: M (the spike itself); the full rollout is estimated as part of the spike
- **Risk**: LOW. Test-only Rust derives, no change to release code.
- **Depends on**: plan 002 (`npm run typecheck:tests`) and plan 003 (CI gates). Both are already on this branch.
- **Category**: tests / direction
- **Planned at**: commit `898d48d`, 2026-09-27

## Why this matters

The frontend calls 53 Tauri commands. Every response type is written twice,
once as a Rust `serde` struct and once as a hand-written TypeScript interface.
The Playwright specs mock the responses a third time, untyped. Nothing checks
that these agree. If Rust renames a field, all 682 unit tests and all 273
WebKit tests still pass, and the break shows up only in the packaged app.

This spike proves a check on one type, `SessionSnapshot`:
1. Rust emits a TypeScript description of the type during `cargo test`.
2. `npm run typecheck:tests` fails if what Rust sends does not fit the
   frontend's hand-written type.
3. CI fails if the emitted description is out of date.

It also documents how to add the next type, and what the full rollout would cost.

## Current state

Rust, `src-tauri/src/queries/model.rs` (doc comments omitted):
```rust
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Activity { Idle, Connecting, Running, Cancelling, Draining }
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Transaction { None, Active, Failed }
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Affinity { Clean, #[expect(dead_code)] Dirty, Unknown }
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub profile_id: String,
    pub engine: Engine,
    pub activity: Activity,
    pub transaction: Transaction,
    pub affinity: Affinity,
    pub connected: bool,
    pub query_id: Option<String>,
    pub transaction_started_at: Option<u64>,
    pub capabilities: Vec<String>,
    pub search_path: Option<Vec<String>>,
    pub current_database: Option<String>,
}
```
`Engine` is in `src-tauri/src/connections/model.rs:3-8`:
`#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)] #[serde(rename_all = "lowercase")] pub enum Engine { PostgreSql, ClickHouse }`.

TypeScript, `src/queries/sessions.ts:7-24`:
```ts
export interface SessionSnapshot {
  profileId: string;
  engine: "postgresql" | "clickhouse";
  activity: "idle" | "connecting" | "running" | "cancelling" | "draining";
  transaction: "none" | "active" | "failed";
  affinity: "clean" | "dirty" | "unknown";
  connected: boolean;
  queryId: string | null;
  transactionStartedAt: number | null;
  capabilities: readonly string[];
  searchPath?: string[] | null;
  currentDatabase?: string | null;
}
```

Tooling facts:
- `npm run typecheck:tests` runs `vue-tsc --noEmit -p tsconfig.test.json`.
  It covers `src/**` and `tests/**/*.ts`, and `npm run check` (which CI runs)
  includes it.
- Vitest ships `expectTypeOf`. A type mismatch there is a compile error, so
  `typecheck:tests` catches it. Recent versions call the assertion
  `toExtend<T>()`; older ones call it `toMatchTypeOf<T>()`.
- `.prettierignore` lists `node_modules`, `src-tauri`, `package-lock.json`,
  `docs/architecture`, `artifacts` and `test-results`.
  `npm run format:check` covers `src tests scripts *.ts`.
- CI (`.github/workflows/check.yml`, job `deterministic`) runs
  `cargo test --manifest-path src-tauri/Cargo.toml --locked` after `npm run check`.
- Release code must not change. Put the derive behind `cfg_attr(test, …)`
  and add the crate as a **dev-dependency**.

The chosen tool is [`ts-rs`](https://crates.io/crates/ts-rs). It emits
TypeScript from `#[derive(TS)]` and honours `serde` attributes such as
`rename_all`. Exports happen in auto-generated `export_bindings_*` tests
during `cargo test`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Generate bindings | `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings` | files appear under `src/ipc/generated/` |
| Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Clippy | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| Typecheck incl. tests | `npm run typecheck:tests` | exit 0 |
| Frontend check | `npm run check` | exit 0 |
| Release build unaffected | `cargo build --manifest-path src-tauri/Cargo.toml --release --locked` | exit 0; `cargo tree -e normal -i ts-rs` reports no match |

## Scope

**In scope:**
- `src-tauri/Cargo.toml` and `Cargo.lock`: `ts-rs` under `[dev-dependencies]`
- `src-tauri/.cargo/config.toml` (create), only if you choose the environment-variable way of setting the export directory
- `src-tauri/src/queries/model.rs`, `src-tauri/src/connections/model.rs`: `cfg_attr(test, …)` attributes on **these five types only**: `SessionSnapshot`, `Activity`, `Transaction`, `Affinity`, `Engine`
- `src/ipc/generated/*.ts` (generated, committed)
- `tests/ipc-contract.test.ts` (create)
- `.prettierignore`: add `src/ipc/generated`
- `.github/workflows/check.yml`: one drift-check step
- `docs/architecture/IPC-CONTRACT.md` (create): the spike write-up

**Out of scope:**
- Any other Rust type. Log them in the write-up instead.
- Replacing the hand-written TS types with the generated ones.
- Typing the Playwright IPC mocks.
- Any change to what Rust serializes. If there is a mismatch, record it. Do
  not "fix" the wire format.

## Git workflow

- Branch: `advisor/006-ipc-contract-spike`
- Conventional commits: `test: check SessionSnapshot's IPC shape against Rust`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Add ts-rs as a dev-dependency and choose the export directory

`cargo add --manifest-path src-tauri/Cargo.toml --dev ts-rs`. Record the
version it picks. The bindings must land in `<repo>/src/ipc/generated/`. Use
either of these:
- **(preferred)** `src-tauri/.cargo/config.toml`:
  ```toml
  [env]
  TS_RS_EXPORT_DIR = { value = "../src/ipc/generated", relative = true }
  ```
  (`relative = true` resolves against `src-tauri/`.)
- or a per-type `#[ts(export_to = …)]` path, if the installed ts-rs version
  resolves it predictably.

**Verify**: `cargo build --manifest-path src-tauri/Cargo.toml --locked` → exit 0 (Cargo.lock updated once, by `cargo add`).

### Step 2: Derive TS on the five types, test-only

On each of `Engine`, `Activity`, `Transaction`, `Affinity` and
`SessionSnapshot`, add:

```rust
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
```

`transaction_started_at: Option<u64>` would be emitted as `bigint | null`.
Serde actually sends a JSON number, so the frontend's `number | null` is the
truth here. Override that one field:
`#[cfg_attr(test, ts(type = "number | null"))]`, with a comment explaining
that JSON numbers are exact below 2^53 and the value is a Unix time in
milliseconds.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings` →
`ls src/ipc/generated` lists `SessionSnapshot.ts`, `Activity.ts`,
`Transaction.ts`, `Affinity.ts` and `Engine.ts`. Check that `Engine.ts` has
`"postgresql" | "clickhouse"` and `Activity.ts` has the camelCase variants.
**Verify**: `cargo clippy … -D warnings` → exit 0.
**Verify**: `cargo build --manifest-path src-tauri/Cargo.toml --release --locked` → exit 0.

### Step 3: The type-level contract test

Add `src/ipc/generated` to `.prettierignore`.

Create `tests/ipc-contract.test.ts`:

```ts
import { describe, expectTypeOf, it } from "vitest";
import type { SessionSnapshot as Sent } from "../src/ipc/generated/SessionSnapshot";
import type { SessionSnapshot } from "../src/queries/sessions";

// Checked by `npm run typecheck:tests`: what Rust sends must fit the type the
// frontend reads it as. The generated side is refreshed by `cargo test`.
describe("IPC contract", () => {
  it("SessionSnapshot as Rust sends it fits the frontend's type", () => {
    expectTypeOf<Sent>().toExtend<SessionSnapshot>();
  });
});
```

(Use `toMatchTypeOf` if `toExtend` does not exist in the installed Vitest.)

**Verify**: `npm run typecheck:tests` → exit 0, and `npx vitest run tests/ipc-contract.test.ts` → passes.
**Verify (negative, then revert)**: in `src-tauri/src/queries/model.rs`,
rename `profile_id` to `profile_ref`, run the export test, then
`npm run typecheck:tests`. It must fail on `tests/ipc-contract.test.ts`.
Revert both the Rust change and the regenerated files
(`git checkout -- src/ipc/generated src-tauri/src/queries/model.rs`).
**Verify (negative, then revert)**: add `Paused` to `Activity`, regenerate,
and typecheck. It must fail. Revert.

### Step 4: Fail CI when the committed bindings are stale

In `.github/workflows/check.yml`, job `deterministic`, right after the
`cargo test` step, add:

```yaml
      - name: IPC bindings are up to date
        run: git diff --exit-code -- src/ipc/generated && test -z "$(git status --porcelain -- src/ipc/generated)"
```

**Verify**: `ruby -ryaml -e 'YAML.load_file(".github/workflows/check.yml")'` → exit 0.

### Step 5: Write up the spike

Create `docs/architecture/IPC-CONTRACT.md` with these sections:
1. **How it works.** Three sentences plus the commands.
2. **How to add a type.** The exact attribute, the field overrides for
   `u64`/`i64`, the test line to add, and the reminder to commit
   `src/ipc/generated`.
3. **What this does not catch.** Extra TS-only fields or variants, argument
   shapes of `invoke(...)` calls, and the untyped Playwright mocks.
4. **Rollout estimate.** List the response types of the commands in
   `src-tauri/src/lib.rs` `generate_handler![…]`. For each, find the Rust
   return type and give a rough count of the nested types it pulls in.
   Estimate the total effort, and name the next three types worth covering,
   by how often the frontend reads them. `QueryOutcome` and
   `ConnectionProfile` are the likely candidates.
5. **Findings.** Every mismatch you hit, such as the `u64` → `bigint` case,
   with how you resolved it.

**Verify**: `test -s docs/architecture/IPC-CONTRACT.md` → exit 0.

## Test plan

- `tests/ipc-contract.test.ts` (compile-time check), plus both negative
  checks in Step 3, performed and reverted.
- Everything else unchanged: `npm run check`, `cargo test`, clippy and
  `npm run format:check` all pass.

## Done criteria

- [ ] `ls src/ipc/generated` shows the five files, committed
- [ ] `npm run check`, `npm run format:check`, `cargo test … --locked` and `cargo clippy … -D warnings` all pass
- [ ] Both negative checks in Step 3 were observed failing, as stated in the report
- [ ] `cargo tree --manifest-path src-tauri/Cargo.toml -e normal -i ts-rs` → "nothing to print" or a "not found" error (the crate is not a normal dependency)
- [ ] `docs/architecture/IPC-CONTRACT.md` exists with the five sections
- [ ] `plans/README.md` status row updated

## STOP conditions

- ts-rs cannot honour an existing `serde` attribute on these five types, so
  the generated type contradicts the JSON Rust actually sends. Record it in
  the write-up and stop before Step 4.
- `cargo test` exports bindings to an unexpected location, or also writes
  files outside `src/ipc/generated`.
- The first `npm run typecheck:tests` after Step 3 fails on something other
  than the `u64` case. That is a real contract mismatch found by the spike.
  Do **not** change the hand-written TS type or the Rust type. Record it in
  "Findings", report it, and stop.
- Adding the derive requires changing a release-build dependency or a
  non-`cfg(test)` attribute.

## Maintenance notes

- The CI step makes `cargo test` authoritative. A Rust change to a covered
  type without regenerated bindings fails CI with a diff that shows exactly
  what changed.
- The check runs in one direction only: Rust's type must extend the TS type.
  TS may still declare fields Rust never sends. The write-up should state
  this so nobody mistakes the test for full equality.
