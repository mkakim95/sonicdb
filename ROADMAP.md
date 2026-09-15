# Progress — 2026-09-12

| Stage | Status | Evidence |
|---|---|---|
| M0 | **Complete for macOS.** Every budget and check is met, with the idle-memory target restated from RSS to footprint on evidence | [Tasks](docs/tasks/M0.md), [macOS baseline](docs/benchmarks/2026-09-11-macos.md) |
| M1 | **Complete for macOS acceptance scope.** Profiles, sessions, exact bounded results, grid/inspector/CSV; live million-candidate, cancellation, cleanup and sampled memory verified | [M1 tracker](docs/tasks/M1.md), [M1 acceptance evidence](docs/benchmarks/2026-09-12-m1-results.md), [connection plan](docs/plans/M1-connections.md), [session plan](docs/plans/M1-query-sessions.md), [result plan](docs/plans/M1-typed-results.md), [result UI plan](docs/plans/M1-result-ui.md) |
| M2 | **M2.1 and M2.2 delivered; the stage is open.** The lazy schema explorer, server-side search, the SQLite cache and its invalidation work against real PostgreSQL and ClickHouse, with expansion measured on schemas well past the per-node cap. Both engines now reach a bastion-only database over SSH, configured from the connection form and driven through a real bastion in the built application — tree, query, cancellation and the tunnel closing with its last consumer — at a measured cost of one ~45 ms bastion login per profile. M2.3 history and JSON export has recording, its UI and JSON export delivered and its verification open, M2.4 status indicators is not planned, so no exit criterion is met yet | [M2 tracker](docs/tasks/M2.md), [M2.1 plan](docs/plans/M2-schema-explorer.md), [M2.2 plan](docs/plans/M2-ssh-tunnel.md), [M2.3 plan](docs/plans/M2-history-export.md), [large-schema measurements](docs/benchmarks/2026-09-14-m2-metadata.md), [what the tunnel costs](docs/benchmarks/2026-09-14-m2-ssh.md) |

M0 covers macOS only. Windows was removed from its scope on 2026-09-11 by decision, not by evidence: a Windows build is unvalidated, its WebView2 helpers have no memory attribution, and the footprint metric the memory target now uses is macOS-only. [Scope](docs/tasks/M0.md#scope-macos-only) lists what would have to be established before Windows numbers mean anything.

---

# NimbleDB Roadmap

The roadmap is intentionally short.

NimbleDB should be used on real databases before advanced features are planned in detail.

# M0 — Shell + Performance Harness

Goal: prove that the desktop stack itself is compatible with the product performance target.

Deliverables:

- Tauri 2 shell;
- Vue 3 app;
- CodeMirror 6 editor;
- tab model;
- empty schema sidebar;
- development performance panel;
- startup benchmark;
- RSS benchmark;
- CI benchmark harness.

Exit criteria:

- editor is responsive;
- memory is measured;
- startup baseline is known on macOS.

# M1 — Query Core

Goal: execute real PostgreSQL and ClickHouse queries safely.

Deliverables:

- PostgreSQL direct connection;
- ClickHouse direct connection;
- OS keychain credentials;
- TLS certificate verification/configuration;
- connection and query timeouts;
- lazy session creation;
- query execution;
- protocol-aware cancellation;
- `CANCELLING` + PostgreSQL `DRAINING` activity states;
- PostgreSQL failed-transaction state;
- typed result model with lossless fallbacks;
- Rust-owned exact result storage, canonical text or native binary;
- ClickHouse type-expression parser;
- bounded interactive fetch;
- result truncation;
- fixed-height virtualized grid;
- row + column virtualization through a two-dimensional viewport API;
- value inspector;
- Messages panel;
- Unicode-safe PostgreSQL error-position highlighting;
- ClickHouse partial-stream failure detection;
- ClickHouse server-side safety limits;
- CSV export.

Exit criteria:

- accidental large queries cannot grow JS memory without bound;
- cancellation works;
- 1M-row benchmark does not materialize full result in JS;
- closing a result releases its memory;
- core benchmarks run in the repeatable local check entry point.

Two M1 items changed by decision on 2026-09-12, not by evidence. Arrow is deferred: ADR-002 prefers it only where a mapping is lossless, every delivered type is exact as canonical text or native binary, and nothing was added solely to wrap text. CI stays local: no remote is configured, so `npm run check:all` is the repeatable entry point and the committed workflow has never executed. See [the M1 consolidation note](docs/tasks/M1.md#consolidation--2026-09-12).

# M2 — Real Database Usability

Goal: make NimbleDB practical on real production-like environments.

Deliverables:

- lazy schema explorer;
- server-side metadata search;
- local SQLite metadata cache;
- manual refresh;
- TTL refresh;
- conservative schema-level invalidation after DDL;
- SSH tunnel;
- SSH cancellation path;
- query history;
- JSON export;
- connection/session status indicators;
- PostgreSQL idle-in-transaction timer and warning.

Exit criteria:

- usable against production-like PostgreSQL and ClickHouse instances behind a bastion;
- large schemas do not freeze the UI;
- metadata loading is demonstrably lazy.

M2.1 delivers DESIGN levels L1–L3: namespaces, tables and views, columns. Indexes, constraints and detailed objects (L4–L5) are deferred rather than dropped, and must be scheduled or explicitly removed from scope by decision before M2 closes. See [the M2 tracker](docs/tasks/M2.md).

M2.2 is delivered as specified by [the SSH tunnel plan](docs/plans/M2-ssh-tunnel.md): a bastion session per profile, PostgreSQL carried on the forwarded channel itself, ClickHouse on an authenticated loopback forwarder, and cancellation on a second channel of the same session. Host keys are checked against `known_hosts` with no trust-on-first-use, TLS is still verified against the database's own name on both routes, and the passphrase has its own Keychain entry. The form configures it all, and the native acceptance run drove both engines through a real bastion. The one defect it found — WebKit correcting a typed `tunnel` into `Tunnel` — is fixed: every typed field in the form now turns off capitalization, correction and spell checking, asserted by a WebKit test, with the behaviour itself still to be confirmed in the built application.

M2.3 is planned by [the query history and JSON export plan](docs/plans/M2-history-export.md). Its first three tasks are delivered: every submission is recorded in a durable store of its own, a dialog reads, searches, recalls and deletes what was recorded with the per-connection switch in the connection form, and a retained result set exports as JSON — every value a string except SQL NULL, because JSON's number type would round a bigint. The block's review, measurements and live runs are open. History gets its own durable `history.sqlite3` rather than a table in the discardable metadata cache, records every submission the session manager accepted — including ones that failed before reaching a server — and is disabled per connection as DESIGN section 13 requires. JSON export reuses the CSV export's plan, generation check, streaming and single-export guard, and writes every value as a string except SQL `NULL`, because JSON's number type would silently round a `bigint` or a `numeric`.

# STOP POINT

After M2:

> Use NimbleDB as the primary SQL client for 2–3 weeks.

Do not implement M3 until concrete friction is observed.

Track:

- missing workflows;
- performance regressions;
- repeated manual actions;
- session problems;
- autocomplete pain;
- result-navigation pain;
- SSH reliability;
- memory behavior.

# Candidate M3 — Only If Usage Justifies It

Possible features:

- metadata-backed autocomplete;
- command palette;
- favorites;
- EXPLAIN helpers;
- PostgreSQL manual transaction mode;
- transaction duration indicator;
- additional export formats;
- better object search.

None are committed before the M2 usage period.

# Candidate M4 — Advanced Result Handling

Only if large-result workflows justify the complexity:

- PostgreSQL portal-based resumable paging;
- disk-backed/spill-to-disk interactive results;
- Arrow IPC persistence tuning;
- Parquet export;
- resumable result exploration.

# Explicitly Deferred

Do not schedule unless product direction changes:

- editable result grid;
- AI assistant;
- ER diagrams;
- plugin system;
- MySQL;
- Oracle;
- SQL Server;
- cloud sync;
- connection sharing;
- telemetry;
- auto-update;
- schema migration tooling;
- full IDE features.

# Scope Rule

If a feature does not solve a problem observed during real NimbleDB usage, it does not enter the roadmap by default.
