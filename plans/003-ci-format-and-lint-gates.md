# Plan 003: Make CI enforce rustfmt, Prettier and clippy

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat 55643bc..HEAD -- .github/workflows/check.yml scripts/check.mjs README.md src-tauri/src`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Changes to `src-tauri/src` are
> common. Just re-run clippy in Step 1 and fix whatever it reports now.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: plan 002 is recommended first. It adds the test typecheck to `npm run check`, which CI runs, so CI picks it up with no work here. This plan also works without it.
- **Category**: dx
- **Planned at**: commit `55643bc`, 2026-09-27

## Why this matters

`README.md:43` says `.github/workflows/check.yml` "defines the same checks" as
`npm run check:all`, but CI skips `cargo fmt --check`, which `check:all` runs.
No gate runs Prettier (`npm run format:check`) or clippy at all. rustfmt and
Prettier happen to pass today, so the damage is small so far. Clippy reports
20 warnings (all minor), and nothing stops more from piling up. After this
plan, CI and `npm run check:all` run the same format and lint gates, and the
README tells the truth.

## Current state

- `.github/workflows/check.yml`, job `deterministic` (runs on `macos-14`):
  ```yaml
      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
        with:
          workspaces: src-tauri
      - run: npm ci
      - run: npm run check
      - run: npx playwright install webkit
      - run: npm run test:ui
      - run: cargo test --manifest-path src-tauri/Cargo.toml --locked
      - run: python3 scripts/sample-app-memory.py --self-check
  ```
  `dtolnay/rust-toolchain` installs a minimal profile. To get `rustfmt` and
  `clippy`, the step needs `with: components: rustfmt, clippy`.
- `scripts/check.mjs` runs these in order: `npm run check`,
  `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`,
  `cargo test --manifest-path src-tauri/Cargo.toml --locked`, `npm run test:ui`.
  It has no clippy and no Prettier step.
- `package.json` already has `"format:check": "prettier --check src tests scripts *.ts"`.
  It passes at `55643bc`.
- `README.md:43` (the sentence to correct):
  > `npm run check:all` runs these checks in order: frontend tests and build, Rust formatting (`cargo fmt --check`), Rust tests, then the WebKit UI tests. … `.github/workflows/check.yml` defines the same checks for GitHub Actions.
- Clippy at `55643bc` (rustc/clippy 1.98.1), run with
  `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked`,
  reports these sites. Paths are relative to `src-tauri/`:
  - `src/metadata/relation.rs:434`, `:438`; `src/queries/postgres/live_tests.rs:499`; `src/sql_files.rs:641`: `unnecessary use of clone to create a slice` → use `std::slice::from_ref(&x)`
  - `src/connections/mod.rs:85`: collapsible `if`. Two plain `if`s inside `if let Some(id) = edited`; join them with `&&`.
  - `src/metadata/mod.rs:126`, `src/queries/mod.rs:289`: `type_complexity` → add a `type` alias next to the use
  - `src/metadata/monitor.rs:42`, `:93`; `src/queries/commands.rs:33`: `too_many_arguments` → see the rule below
  - `src/queries/clickhouse/diagnostics.rs:144`: needless cast `u64 -> u64`
  - `src/queries/full_export/formats.rs:510`, `:566`: use `std::io::Error::other(_)`
  - `src/queries/full_export/formats.rs:611`: loop → `while let`
  - `src/queries/mod.rs:656`: `bool::then` in `filter_map` → `filter` then `map`
  - `src/queries/postgres/live_tests.rs:380`, `:425`, `:449`: `MutexGuard` held across an `.await`
  - `src/queries/safety.rs:105`: needless borrow (`&tokens` → `tokens`)
  - `src/ssh/session.rs:117`: `iter().any(...)` → `contains(...)`
- Repo convention for argument-heavy functions: `#[allow(clippy::too_many_arguments)]`
  on the function, already used at `src/queries/commands.rs:319`, `:376`,
  `src/queries/csv_import.rs:361` and `src/queries/results.rs:757`.
  **Tauri command parameters are the IPC contract** (the frontend calls
  `invoke("execute_query", { tabId, profileId, … })`), so never merge them into
  a struct. Use the `allow` attribute on `#[tauri::command]` functions.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Clippy (gate) | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| Rust format | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` | exit 0 |
| Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Prettier | `npm run format:check` | passes |
| Frontend | `npm run check` | exit 0 |
| Validate workflow YAML | `python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/check.yml'))"` | no output, exit 0 |

## Scope

**In scope:**
- `src-tauri/src/**`: only the clippy fixes listed above (or whatever Step 1 reports)
- `.github/workflows/check.yml`
- `scripts/check.mjs`
- `README.md`: the one paragraph at line 43

**Out of scope:**
- Any change of behaviour in Rust code. Every clippy fix must be a pure
  refactor.
- Signatures of `#[tauri::command]` functions
- Adding clippy lints beyond the default set (no `clippy::pedantic`)
- The `disposable-databases` CI job

## Git workflow

- Branch: `advisor/003-ci-format-and-lint-gates`
- Conventional commits: `style: fix clippy warnings`, then
  `chore: enforce rustfmt, prettier and clippy in CI` (the repo has
  `chore: check Rust formatting in full suite` as a precedent).
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Fix clippy warnings

Run `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings`
and fix every reported site. Your toolchain may report a slightly different
set than the list above.
- For `too_many_arguments` on a `#[tauri::command]`, add
  `#[allow(clippy::too_many_arguments)]` directly above `#[tauri::command]`, as
  at `src/queries/commands.rs:319`.
- For `await_holding_lock` in `live_tests.rs`, put the lock-using statements in
  a `{ … }` block (or call `drop(guard)`) so the guard is released before the
  next `.await`. Assertions must stay exactly the same. If the guard is needed
  across the await on purpose, add
  `#[allow(clippy::await_holding_lock)] // <one-line reason>` to that test
  function instead.
- Do not use a crate-wide `#![allow(...)]`.

**Verify**: the clippy command above → exit 0.
**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked` → all pass.
**Verify**: `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` → exit 0.
If it fails, run it without `--check` and review the diff.

### Step 2: Add the gates to CI

In `.github/workflows/check.yml`, job `deterministic`:
1. Change the toolchain step to:
   ```yaml
         - uses: dtolnay/rust-toolchain@stable
           with:
             components: rustfmt, clippy
   ```
2. Right after `- run: npm ci`, add:
   ```yaml
         - run: npm run format:check
         - run: cargo fmt --manifest-path src-tauri/Cargo.toml --all --check
   ```
   These are the cheapest checks, so they run first and fail fast.
3. Right after the existing `cargo test` step, add:
   ```yaml
         - run: cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings
   ```

Do not change the `disposable-databases` job.

**Verify**: the YAML validation command → exit 0.
**Verify**: `grep -n "components: rustfmt, clippy\|format:check\|cargo fmt\|cargo clippy" .github/workflows/check.yml` → 4 matches.

### Step 3: Keep `npm run check:all` in step with CI

In `scripts/check.mjs`, extend the command list to this order:
1. `[npm, ["run", "format:check"]]`
2. `[npm, ["run", "check"]]`
3. the existing `cargo fmt … --check`
4. the existing `cargo test …`
5. `["cargo", ["clippy", "--manifest-path", "src-tauri/Cargo.toml", "--all-targets", "--locked", "--", "-D", "warnings"]]`
6. the existing `npm run test:ui`

Keep the file's existing style (a single array of `[file, args]` pairs).

**Verify**: `node --check scripts/check.mjs` → exit 0.
**Verify**: `npm run format:check` → passes (the script is under Prettier).

### Step 4: Correct the README

Replace the first sentence of `README.md:43` so that it lists what
`check:all` actually runs: Prettier check, frontend tests and build, Rust
formatting (`cargo fmt --check`), Rust tests, clippy with warnings denied, then
the WebKit UI tests. Keep the rest of the paragraph. If plan 002 has landed,
"frontend tests and build" also covers the type-check of the test suites.

**Verify**: `grep -n "clippy" README.md` → at least one match in that paragraph.

## Test plan

- No new tests. The gates are the deliverable.
- Negative check (do it locally, then revert): add an extra space in any
  `.rs` file. `cargo fmt … --check` must fail. Revert it.

## Done criteria

- [ ] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` exits 0
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --locked` passes
- [ ] `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` exits 0
- [ ] `npm run format:check` and `npm run check` exit 0
- [ ] `check.yml` contains the four lines from Step 2, and the YAML parses
- [ ] `git diff 55643bc --stat` lists only the in-scope files
- [ ] `plans/README.md` status row updated

## STOP conditions

- Fixing a clippy warning would change runtime behaviour or a Tauri command
  signature, and the `allow` rule does not apply.
- A `live_tests.rs` lock cannot be scoped without changing an assertion.
  Use the documented `allow`. If that is not acceptable either, stop.
- `cargo test` fails after the clippy fixes and the failure is not obviously
  caused by your edit. Report the test name and output.
- More than 40 clippy warnings appear. The toolchain moved a lot; report the
  count and the lint names before fixing.

## Maintenance notes

- `dtolnay/rust-toolchain@stable` follows the newest Rust. A new stable
  release can add clippy lints and turn CI red with no code change. If that
  becomes noisy, pin the toolchain with a `rust-toolchain.toml`, which is a
  separate decision.
- Contributors should run `npm run check:all` before pushing. It now mirrors
  the `deterministic` CI job, apart from the memory sampler self-check.
