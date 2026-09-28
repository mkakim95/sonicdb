# IPC, Bulk Editing, and Completion CI Implementation Plan

> Execute inline with `executing-plans` and `test-driven-development`. The user selected review items 1–3 and requested implementation.

**Goal:** Check the next four IPC response types, reduce bulk-edit IPC reads, and run the existing live-completion suite in CI.

**Design:** Extend the existing ts-rs export and compile-time checks. Add a bounded result-store read returning requested exact cells and row versions together, and use it for paste and deletion preparation. Run the existing disposable completion runner in the Linux CI job.

**Constraints:** Preserve SQL submission, conflict detection, pending edits, read-only mode, table-route checks, and memory limits. English UI, documentation, and tests. No changes to review items 4–5. Keep changes uncommitted for review.

## 1. IPC responses

- [x] Add compile-time checks for `QueryOutcome`, `ConnectionProfile`, `ResultDescriptor`, and `Viewport`; run `npm run typecheck:tests` and observe missing exports.
- [x] Export the response types and nested types. Resolve broad string fields with serialized Rust enums, and validate the nullable draft identifier at the frontend profile boundary.
- [x] Regenerate with `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings`; verify TypeScript and Rust serialization. Update the IPC document for the expanded coverage.

## 2. Bulk editing

- [x] Add result-store tests for exact sparse cells and versions, owner/table/status checks, invalid coordinates, and the 256-row, 10,000-cell, 1 MiB limits. Observe failure before implementing `edit_rows`.
- [x] Add `result_edit_rows(tabId, resultId, nodeId, rows, columns)` and a typed frontend wrapper returning `{ row, cells, version }[]`.
- [x] Add bulk preparation tests for 500/5,000 rows, bounded request counts, huge unused columns, malformed versions, changed results, and read failures before applying any changes.
- [x] Prepare paste/deletion rows in chunks of at most 256 and retain existing original versions and pending changes. Guard result identity after every asynchronous read. Verify grid behavior in WebKit.

## 3. Completion CI

- [x] Add `bash scripts/test-completion-live.sh` to the existing disposable-databases CI job after backend acceptance.
- [x] Run that script locally against disposable servers and verify quoting/identifier cases execute successfully.

## Verification and review

- [x] Run frontend tests/type checks/build, Rust tests/format/clippy, WebKit and CSP suites, and both disposable runners.
- [x] Check generated bindings and review the final diff for identity checks, atomic preparation, byte accounting, and stale asynchronous completions.

## Progress

- Initial checkout: clean, `main` at `cba6895`. Work branch: `codex/ipc-batch-completion`.
- The approved review and the user's `1-3 start` are the execution brief. The work stays in the current permitted checkout on its own branch; no commit or push is required.
- RED checks caught missing IPC exports, broad wire strings, invalid saved-profile identifiers, missing bulk reads, and a cached destination deleted during an asynchronous paste preparation. Targeted fixes passed their checks.
- A normal 500-row deletion needs two edit-read calls; a 5,000-row paste preparation needs 20. Byte-budget errors split requests by rows and then columns so individually readable values remain editable.
- Final frontend check: 739 tests, test type checking, and production build passed. Formatting passed.
- Rust: 334 default tests passed, 101 live tests ignored by the default command. Rustfmt and all-target Clippy passed. All 24 binding exports passed; their hashes match after regeneration.
- WebKit: 272 of 274 tests passed in the full run; two cases were interrupted by source HMR during implementation. Both passed with frozen files on a targeted rerun. The production CSP test passed.
- Disposable completion acceptance: 16 tests passed. Disposable result acceptance: all six tests passed, including million-row export, exact formats, memory limits, cancellation, and read-only enforcement.
- The result acceptance runner initially failed the same two stale lifecycle assertions on both the working changes and a temporary snapshot of base `cba6895`. Its fixture now checks retention until explicit release, matching existing pinned results and frontend adoption. Both bounded-result tests passed again with the final report field; PostgreSQL and ClickHouse reports show zero retained bytes and sessions after close.
- One final bounded-result rerun hit the runner's 60-second disposable-service readiness timeout before any test ran. A traced rerun started successfully and passed both engine checks; it required no source change.
- Fresh final review (including the cached-destination race, post-await result-switch guard, and acceptance fixture repair) found no remaining actionable findings. No commit or push was performed.
