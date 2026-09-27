# M1.5 — acceptance benchmarks

Scope authorized by `start M1.5`: validate the existing M1 query/result implementation on macOS against the accepted performance contract. Preserve the existing M1.3/M1.4 working tree. No new database features or SQL replay.

- [x] Live PostgreSQL and ClickHouse generated 100 / 100,000 / 1,000,000 candidate rows; verify default row and byte truncation, bounded viewports, cancellation/reuse, repeated release and session cleanup. Save machine-readable evidence.
- [x] Stress actual frontend cache and grid through bounded synthetic IPC, including million-row / 1,000-column descriptors; measure DOM, cache and transfer bounds without constructing a whole result in JavaScript.
- [x] Sample an isolated release macOS app and its attributed WebKit helpers during native live execution/release. Report sampled footprint/RSS separately from Rust retained accounting and JS heap.
- [x] Add deterministic CI gates and reproducible benchmark instructions; run local checks and review changes.

Acceptance distinguishes input cardinality from retained rows (default 100,000 / 64 MiB), mock frontend counters from native live evidence, and sampled physical footprint from true allocator/JS heap peaks. Missing measurements remain explicitly open; do not revise budgets to make a run pass.
