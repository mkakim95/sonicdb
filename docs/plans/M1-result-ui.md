# M1.4 — Result UI, messages and CSV

Status: Complete for macOS. User authorized `start M1.4` on 2026-09-12.

Authority: accepted DESIGN and ADR-002/003/004/006, M1 tracker and M1-result-mappings. Continue in codex/m1-connections, preserving all delivered uncommitted M1.3 changes.

## Scope and decisions

- Read-only fixed-height grid with row and column virtualization, type-derived widths and a bounded two-dimensional read-ahead window. No full-content measurement or whole-result JS ownership. Cache at most 2,048 cells / 256 KiB text per active viewport plus one in-flight response; discard stale results on query/set/tab changes. Visible DOM stays bounded independently of row/column count.
- Separate result-set selector; NULL and display truncation explicit. Value inspector reads at most 64 KiB source per page, replacing the page rather than accumulating it. Exact text/native binary encoding and original type are visible; no numeric coercion.
- PostgreSQL notices/errors/command completion become bounded query messages. Preserve server SQLSTATE and external error position; map one-based Unicode code-point positions into CodeMirror UTF-16 offsets plus the original selection start. Never highlight stale positions after document edits or confuse internal server-query positions with editor SQL.
- CSV exports the selected retained result set from Rust, including exact values (binary encoded explicitly as hex) and native CSV quoting. It does not rerun SQL. Show incomplete status before export; CSV preserves NULL versus empty text. Native Save dialog chooses the destination; export work and file bytes bypass JavaScript. Avoid retaining an extra whole result or blocking the global result mutex for disk IO; handle release/replacement and failed/cancelled saves safely.
- Exact single-cell copy uses Rust's authoritative value, bounded to a modest clipboard operation; very large values use export. No unbounded frontend multi-cell copy.
- Messages contain query/server content in memory only, bounded by count/bytes; no SQL/password logging or persistence. Retain existing cancellation/drain and result budgets.
- M1.5 million-row/native peak-memory acceptance remains separate. M1.4 tests use synthetic wide/large descriptors and verify bounded DOM/cache/IPC plus real adapter messages/export values.

## Task 1: Backend messages, copy and CSV

- [x] Add red/green protocol fixtures for notices, command tags, SQLSTATE/error positions, Unicode/truncation bounds.
- [x] Deliver bounded QueryOutcome messages/error metadata without losing safe connection-error handling or cancellation semantics.
- [x] Implement native Save and Rust CSV streaming from retained values, exact/null/quoted/binary semantics, explicit incomplete status, safe file failure/cancellation and memory/ownership bounds; add tests and live PG message/position assertions.
- [x] Add authoritative bounded exact-cell copy API if needed by UI; document contract.

## Task 2: Frontend result workbench

- [x] Test and implement bounded viewport planning/cache, stale-request rejection and disposal.
- [x] Implement virtualized read-only grid, result-set selection, loading/empty/failed/truncated/evicted states and paged inspector/copy/export actions in existing theme.
- [x] Test and implement Unicode position mapping and document-snapshot guards; show bounded notices/errors/completions in Messages with editor navigation/highlighting.
- [x] WebKit regressions: vertical/horizontal scrolling, NULL/large values, inspector paging, set/tab/rerun races, error offsets, CSV request/status and bounded DOM/IPC.

## Task 3: Review and verification

- [x] Review incremental changes against the M1.3 baseline, resolve findings.
- [x] Run frontend/build/WebKit, Rust/live tests, formatting/Clippy, desktop build and native startup smoke.
- [x] Visually inspect new grid/inspector/messages in light and dark themes.
- [x] Update README/ROADMAP/M1 tracker with evidence and remaining limitations.

## Execution ledger

Frontend and backend work share QueryOutcome message/error fields and export/copy IPC. Backend will publish exact types before frontend integration. Root owns frontend/docs; backend implementer owns src-tauri only. Result grid reads the existing M1.3 descriptors and viewport/cell contracts unchanged unless a required correctness fix is documented.


All implementation/review steps are complete. Verification is recorded in [M1 tracker](../tasks/M1.md#m14-delivery--2026-09-12). Final release build and isolated editor-ready startup/exit smoke also passed.

Review corrections: returning to a cached block invalidates obsolete requests; preview bytes are shared fairly among cells; planner reserves every visible row/column before read-ahead; keyboard navigation keeps stable grid focus and ignores empty dimensions. Native Save cancellation, exact file bytes, exact clipboard digits and real PostgreSQL Unicode navigation were exercised against a disposable local fixture. One test app copy used a distinct bundle identifier to preserve the user's already-open instance. No credentials were saved for that fixture.
