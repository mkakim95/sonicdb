# NimbleDB

A focused desktop SQL workbench for PostgreSQL and ClickHouse.

**Current delivery: M0 editor, the M1.1–M1.4 query workbench and the M2.1 schema explorer.** CodeMirror SQL tabs, resizable panels, a dark workbench, PostgreSQL/ClickHouse profile management and real connection tests. Profiles persist locally and passwords use macOS Keychain. Per-tab PostgreSQL/ClickHouse sessions execute SQL with timeouts, cancellation and exact bounded results held in Rust. The virtualized grid, exact-value inspector, database messages and native CSV export are available. Objects are browsed lazily from the sidebar and searched on the server. SQL text is not persisted between launches.

## Progress

- [Roadmap and stage status](ROADMAP.md)
- [M0 tasks and verification evidence](docs/tasks/M0.md)
- [M1 progress and verification evidence](docs/tasks/M1.md)
- [M1.1 connection implementation plan](docs/plans/M1-connections.md)
- [M1.2 query sessions implementation plan](docs/plans/M1-query-sessions.md)
- [M1.3 typed results implementation plan](docs/plans/M1-typed-results.md)
- [M1.4 result UI implementation plan](docs/plans/M1-result-ui.md)
- [M2 progress and verification evidence](docs/tasks/M2.md)
- [M2.1 schema explorer implementation plan](docs/plans/M2-schema-explorer.md)
- [Exact result mappings and bounded IPC](docs/architecture/M1-result-mappings.md)
- [Architecture decisions](docs/architecture/README.md)
- [M0 implementation plan](docs/plans/M0.md)
- [Benchmark method](docs/benchmarks/README.md)
- [macOS measurements and outstanding limits](docs/benchmarks/2026-09-11-macos.md)
- [M2.1 metadata on large schemas](docs/benchmarks/2026-09-14-m2-metadata.md)

A task is complete only after its acceptance checks pass. macOS is the only validated platform: M0 was narrowed to macOS on 2026-09-11, and a Windows build should be treated as unvalidated.

## Develop

Prerequisites: Node.js 24 or newer, npm, stable Rust/Cargo, and the native Tauri prerequisites for your OS. On macOS this project uses Xcode Command Line Tools. Dependencies are locked in package-lock.json and src-tauri/Cargo.lock.

```sh
npm ci
npm run tauri dev
```

`npm run dev` previews the UI in a browser; native metrics and application quit handling need the desktop app. The diagnostics panel appears only in development builds and samples only while open.

## Check and build

```sh
npm run check
cargo test --manifest-path src-tauri/Cargo.toml --locked
npx playwright install webkit
npm run test:ui
npm run build:desktop
```

`npm run check:all` runs frontend checks, Rust tests and WebKit UI checks in order. This is the provider-independent CI entry point; no remote CI service is configured. UI checks require a graphical/WebKit-capable environment.

macOS app output: `src-tauri/target/release/bundle/macos/nimbledb.app` (local development bundle; not notarized for distribution).

## Editor

- New tab: Cmd+T on macOS, Ctrl+T on Windows.
- Close tab: Cmd+W / Ctrl+W. Tabs containing SQL or a query session require confirmation.
- Search/replace: Cmd+F / Ctrl+F.
- Undo/redo: standard platform editor shortcuts.
- Resize panels by dragging a divider, or focus the divider and use arrow keys.
- Native window close and Quit require confirmation if any tab contains SQL or a query session; session cleanup completes before exit.

Closing the last tab opens a new empty one. Switching tabs preserves document, selections, undo and scroll. Select a saved profile in each tab, then **Run** the selection or the whole editor text. Opening a tab or selecting a profile does not connect. **Cancel query** requests cancellation; completion can race with cancellation, so it never proves that a write was undone. **Disconnect** cancels active work, closes the session and rolls back any still-open PostgreSQL transaction. Disconnect before changing profiles or applying profile edits. Lost sessions are never silently reconnected.

## Connections

Use **+** in the connection sidebar to add PostgreSQL or ClickHouse. Choose the host, port, database, username and TLS mode; optionally paste a PEM CA certificate. TLS verifies the certificate and hostname by default. Plaintext is a separate explicit choice. ClickHouse uses its HTTP(S) port, normally 8123 or 8443, not native TCP port 9000.

**Test connection** runs a fixed `SELECT 1` and closes the temporary connection. Success does not open an editor session. Saving a profile performs no network operation. Profiles can be edited and deleted; passwords are kept, replaced or removed explicitly. Changing the target or TLS configuration requires re-entering a saved password or choosing no password.

Non-secret profiles live in an application-private SQLite file. Passwords are stored only in macOS Keychain and are never returned to the form. Browser preview displays the form but explains that Test/Save require the desktop app. Credential storage on other operating systems is not implemented. Keychain access failures return an error instead of waiting on a system dialog; unlock Keychain or re-enter the password. Rebuilding this locally signed development app can invalidate access to passwords saved by the previous build.

Connection timeout is 1–120 seconds; query timeout is 1–3600 seconds. PostgreSQL applies these to connection establishment and its test query separately. ClickHouse limits connection establishment and server execution separately, with an overall HTTP test deadline of their sum.

To repeat the live integration checks on macOS with Docker Desktop running:

```sh
bash scripts/test-connections-live.sh
```

The runner starts disposable PostgreSQL/ClickHouse containers on random loopback ports, generates a temporary TLS certificate, checks authentication and CA/hostname verification, and removes its containers on exit. The Keychain test creates, reads and deletes one temporary NimbleDB entry. These live tests (profiles, TLS, Keychain, session persistence, transactions, query cancellation and timeouts) are separate from `npm run check:all`; the regular suite uses local protocol fixtures and isolated profile storage.

## Query sessions (M1.2)

PostgreSQL uses a dedicated connection per active editor session. `SET`, temporary tables and explicit SQL transactions persist across Run operations. The UI displays transaction state from PostgreSQL's protocol, including failed transactions requiring `ROLLBACK`, plus elapsed time and a configurable warning threshold (60 seconds by default). There is no automatic idle rollback or reconnect. After cancellation the connection remains unavailable until protocol recovery completes; failed recovery closes it.

ClickHouse uses a unique logical HTTP session and query IDs. Cancellation uses a separate authenticated `KILL QUERY` request without the occupied session ID. Server sessions expire after 60 idle seconds; a missing established session is reported as lost and is never silently recreated. Disconnect drops the local HTTP client; server-side temporary state expires with the session timeout. Manual ClickHouse transaction controls are not supported.

M1.3 adds Rust-owned exact results. PostgreSQL retains server text and native OID/type modifiers from the original response; ClickHouse uses binary RowBinaryWithNamesAndTypes. Values remain in Rust, with descriptors and bounded viewport/exact-cell APIs across IPC. M1.4 displays bounded previews in a grid that virtualizes rows and columns.

Defaults are 100,000 retained rows / 64 MiB decoded allocations per query and 256 MiB globally. Runtime settings can lower those budgets or change row limits within validated bounds. Old inactive results can be evicted; reactivating their tab shows an explicit rerun message. Rerunning, disconnecting, releasing or closing the owner cleans up data. There is no automatic spill to disk. These are result-storage limits, not total process-memory guarantees; M1.5 measurements distinguish retained storage from whole-app footprint; see the [acceptance method](docs/benchmarks/M1-results.md).

ClickHouse requires a server supporting `X-ClickHouse-Exception-Tag` for verified binary execution (validated on 26.3). Omit explicit FORMAT or use RowBinaryWithNamesAndTypes. Tagged late exceptions, unsupported types/formats and partial values fail explicitly. Structured values/UUID/FixedString can retain exact native binary bytes, and dates/timestamps currently retain exact epoch values plus their type declarations. See [result mappings](docs/architecture/M1-result-mappings.md) for presentation limitations.

SQL is sent once as authored. PostgreSQL accepts simple-query batches with its own transaction semantics; ClickHouse rejects multiple statements. There is no client-side statement splitter. `COPY` streaming remains unsupported. There are at most 32 open backend sessions and 1 MiB of SQL per execution. Native execution requires the desktop app.

## Results, messages and CSV (M1.4)

Choose a result set, scroll in either direction, and click a cell to inspect its exact value. Arrow keys move the selection; Escape closes the inspector. NULL is distinct from empty text. Preview truncation is marked with an ellipsis. The inspector replaces each 64 KiB source page instead of accumulating a large value; native binary values are shown as hexadecimal. Exact copy supports up to 1 MiB of encoded text.

Messages show bounded PostgreSQL notices, command completions, errors and SQLSTATE. **Go to error** accounts for Unicode and a selected SQL fragment; editing the document clears obsolete highlighting. Query/server messages remain in memory and are not logged or persisted.

**Export retained rows to CSV** opens macOS Save and streams the selected stored set from Rust without rerunning SQL. Truncated, cancelled or failed results are explicitly incomplete. CSV uses quoted UTF-8 values and headers, CRLF record separators, unquoted `\N` for NULL, `""` for empty text and `\x` plus hex for native binary. Quotes and embedded line breaks are preserved. Closing or replacing a result during export aborts the unfinished file; an existing destination is replaced only after successful writing. Native CSV export on other operating systems is not implemented.

M1.5 adds generated live PostgreSQL/ClickHouse acceptance, deterministic frontend bounds, a macOS process-group memory sampler and a CI workflow that is committed but has never executed, since no remote is configured. See the [method](docs/benchmarks/M1-results.md) and [reference evidence](docs/benchmarks/2026-09-12-m1-results.md). Sampled memory peaks are not continuous peak or direct JS-heap measurements.

## Schema explorer (M2.1)

The sidebar browses the connection selected for the active SQL tab, three lazy levels deep: schemas or ClickHouse databases, then tables and views, then columns with their native types. Opening a node reads that node alone; nothing loads a level the user has not opened. A node that fails reports on itself and retries alone, leaving the rest of the tree working.

Objects are read over a connection of their own, never an editor session, so browsing cannot run inside a user's open transaction. The cost is that **uncommitted DDL is invisible until it commits**, which the panel states. A schema-changing statement run from the editor discards the cached tree and reloads what is open, at the moment the change actually becomes visible rather than when the statement text was submitted.

Listings stop at 1,000 children per node and search at 200 hits, both reported rather than silently cut; search runs on the server, needs two characters, and reveals a hit by opening its ancestors. Cached objects live 15 minutes, and the whole tree can be refreshed by hand. The cache is a separate discardable `metadata.sqlite3` keyed by the connection's target, so changing a profile's host, database, role or TLS settings drops what an earlier role could see. It stores object names and type text only — no values, no SQL, no credentials.

Visibility follows what the role can actually read, per column: a table granted only some of its columns is listed with only those columns, because that role can still query it. Metadata connections are capped at eight, close after five idle minutes and are dropped when a profile is saved, deleted or disconnected.

Expansion on schemas well past the cap is measured in [the large-schema reference](docs/benchmarks/2026-09-14-m2-metadata.md). Known limits: a schema change made inside a procedure, or by a statement whose leading keyword is `WITH`, is not detected, so the 15-minute TTL is what bounds staleness there; indexes and constraints are not browsable yet; and the tree has not been exercised against a database behind a bastion, which M2 still requires.
