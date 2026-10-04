# Data workflow correctness and IPC coverage implementation plan

> **For agentic workers:** Use executing-plans for the shared data workflow and dispatching-parallel-agents for the independent CI and IPC tasks. Track the six deliverables below.

**Goal:** Implement the six approved SonicDB review improvements.

**Architecture:** Preserve existing SQL execution and row-version writes. Add isolated clause drafts, explicit row-key ordering, a shared typed edit context, and narrowly expanded SELECT recognition. Extend generated IPC checks and disposable integration runners.

**Tech stack:** Vue 3, TypeScript, CodeMirror 6, Rust, Tauri 2, Vitest, Playwright WebKit, Docker.

**Spec:** [Design](../specs/2026-10-04-quality-and-select-editing-design.md).

## Global constraints

- All UI copy, comments, documentation, and test names are English.
- Preserve wire command names, safety barriers, exact key values, and row-version conflict detection.
- Keep unrelated user changes intact; no push, merge, or branch deletion.

## Review focus

- A tab change must clear clause drafts even when the next table has identical applied clauses.
- A nonunique order must never imply stable page membership.
- Late metadata or edit reads must not enable editing after reconnect or route changes.
- A WHERE subquery or quoted keyword must not confuse the outer SELECT shape.
- Applying a filtered result must refresh its original statement, not newly typed editor text.

## Tasks

- [x] **1. Independent clause drafts:** Added WebKit regressions for applying either clause while the other is dirty, and switching tabs. `ResultOutput.vue` retains drafts through query execution; `ClauseBar.vue` edits that owner-bound model.
- [x] **2. Explicit row-key ordering:** Added pure ordering tests and table-browser/UI coverage. Discover usable PostgreSQL keys on demand, expose a pager action, write the quoted key order into visible SQL, and keep conservative paging warnings for arbitrary orders. Ordinary inheritance parents and deferred keys cannot certify uniqueness; partitioned immediate keys and immediate unique fallback remain supported.
- [x] **3. Live CI coverage:** Separated server live tests from macOS Keychain tests in the runners. Linux CI now selects live SELECT edits, transactions, cancellation, SSH, and TLS; macOS Keychain has its own command. Empty ignored-test selections fail. The new coverage exposed a missing ClickHouse fixture database and a hidden post-BEGIN metadata SELECT; both were corrected with focused live validation.
- [x] **4. IPC coverage:** Generate before frontend type checks, fail on stale generated bindings, and check arguments and response types for all 54 registered commands. Added a typed shared UI mock boundary and migrated connection fixtures. Compile-time negative examples and runtime history status validation retain narrow contracts. Other UI fixture migrations and PostgreSQL analysis JSON schemas remain explicit follow-ups in IPC-CONTRACT.md.
- [x] **5. Typed edit context:** Extracted pure source/route/result ownership and eligibility into `src/queries/tableEditContext.ts`. The controller uses that model for eligibility, draft presentation, SELECT recognition, refresh and ordering route checks. Reconnect, read-only, stale result and draft ownership regressions pass.
- [x] **6. Filtered SELECT editing:** The recognizer accepts one-table WHERE/ORDER BY/LIMIT/OFFSET while retaining exclusions. Rust validates ORDER BY positions against visible projection columns, including parentheses, radix literals and separators. Original-query refresh, exact bigint keys, original row versions and stale Apply are covered in frontend/WebKit and disposable PostgreSQL. ADR-008 and README describe the resulting behavior.

## Execution evidence

- Focused regressions reproduced clause draft loss, missing new context contracts, radix ORDER BY positions and inheritance key eligibility before correction. Filtered SELECT shape, update and original-query refresh checks pass.
- Final frontend unit suite: 792 tests passed; test TypeScript and production build passed.
- Generated contract export: 71 Rust tests passed, all 54 commands generated, and the freshness gate passed.
- Focused final data-editing and pager acceptance: 59 WebKit tests passed. Complete final WebKit: 283 passed; production CSP: 1 passed.
- Deterministic Rust suite: 390 passed, 109 ignored; rustfmt and clippy passed. Ignored cases are executed separately by their service-specific runners.
- Disposable results/export acceptance: 6 Rust tests passed; completion SQL acceptance: 16 tests passed. macOS Keychain: 3 ignored tests selected and passed using temporary entries.
- Complete final server integration: 96 passed, 0 failed, covering PostgreSQL/ClickHouse, SELECT updates/conflicts, transactions, cancellation, SSH and TLS. Local Docker disk exhaustion required an identical temporary connection-runner copy with PostgreSQL/ClickHouse data on tmpfs. Existing user images, volumes and containers were not pruned; repository runner storage settings remain unchanged.
- The GitHub Actions workflow is configured but has not run on GitHub. Rust live tests exercise real adapters and sessions; WebKit uses mocked Tauri IPC and is not a native packaged-app acceptance run.
- Final `node scripts/check.mjs` completed with exit code 0. Shell syntax and `git diff --check` also pass. The implementation branch is `codex/quality-and-select-editing`; the user requested a local commit after verification. No push, merge, deployment or branch deletion was performed.
- Pre-commit staging exposed trailing whitespace in new ts-rs payload files. The command generator now normalizes it without changing declarations; 22 focused IPC/runner tests and the 71-test export/freshness gate pass after this formatting-only change.

## Known unchanged limitation

The minimal transaction fix avoids hidden metadata SELECTs after pure BEGIN, START TRANSACTION and SET TRANSACTION submissions. Existing search-path refresh after COMMIT/ROLLBACK AND CHAIN or COMMIT; BEGIN remains unchanged. That read can acquire a snapshot in the new transaction and prevent a later isolation-level change. A broader change needs to preserve SET LOCAL rollback and session search-path tracking, and is outside these six deliverables.
