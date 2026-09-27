# Early results, workspace saves and SQL completion — 2026-09-26

The baseline is the local performance audit of `4177c3e`. Measurements below are local and synthetic on an Apple M1 Max with 32 GiB RAM. They do not measure a packaged app or a live database.

## Early results

During a long-running query, the active tab checks a compact result-progress record every 100 ms. It contains status and per-set row counts, without columns or cell values. Column metadata is read when a new result set appears; cells still arrive through the bounded viewport request. The running result can grow in place, and completion, cancellation or a late failure replace its status without resetting the selected result or scroll position. Switching tabs does not publish a stale response.

This change is verified by mocked IPC and UI scenarios, including rows arriving before `execute_query` returns and a failure after rows arrive. Time to first row and polling cost against a live PostgreSQL or ClickHouse server were not measured.

## Workspace saves

Typing schedules a save after 250 ms of inactivity, with a 1,500 ms target during continuous input. Explicit saves, application close, page unload and loss of visibility flush pending text. Unchanged CodeMirror documents reuse their cached string when a snapshot is written. A failed write still reports the save error synchronously at the flush point. The stored workspace format stays at version 3.

In WebKit, 20 tabs containing 200,000 characters each were edited 30 times. The audit baseline measured 6 ms median / 7 ms p95 per edit and one full `localStorage` write per edit. Afterward the edit path measured at most 1 ms p95 at timer resolution, with zero writes during those edits and one 7 ms final flush of approximately 4.05 million characters. The benchmark excludes CodeMirror rendering. A process crash before the scheduled flush can lose recent input; browser timer throttling means the 1,500 ms target is not a guaranteed crash-loss bound.

## SQL completion

A document-versioned, dialect-aware index tracks neutral statement separators and lexical spans. Small edits rescan from the preceding safe separator until the unchanged tail is neutral again. Repeated completion requests reuse the current statement analysis. A first request still indexes the entire document, and edits that change downstream quote or comment state can require a longer scan.

The 1,000,025-character Node fixture contains 20,001 statements and a warm metadata catalog. Alias-column completion changed from 20.18 ms median / 36.41 ms p95 to 0.01 ms median / 6.04 ms p95. With a cold catalog, the median changed from 35.82 to 26.22 ms; the number of catalog reads was unchanged. The index adds work during editing: `EditorState.update` measured 0.32–1.47 ms median and 0.73–3.21 ms p95, depending on the edit's position (140 edits per position). These source timings exclude CodeMirror rendering and IPC.

Raw before/after and input-path measurements remain in the local ignored `artifacts/performance-audit-2026-09-26/` directory as `completion-item6-before.json`, `completion-item6-after.json`, `completion-update.json` and `workspace-after.json`.

## Verification

- 633 frontend unit tests and the production frontend build passed.
- 291 Rust tests passed; 98 live or environment-specific tests remained ignored.
- All 239 WebKit UI tests passed on an isolated local Vite server, including the early-result, workspace-flush and completion scenarios.
- TypeScript, Prettier, Rust formatting and whitespace checks passed.
- No packaged macOS app or live database was used for this implementation check.
