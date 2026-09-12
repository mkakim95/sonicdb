# NimbleDB

A focused desktop SQL workbench for PostgreSQL and ClickHouse.

**Current delivery: M0 editor, M1.1 profiles and M1.2 query sessions.** CodeMirror SQL tabs, resizable panels, system light/dark theme, PostgreSQL/ClickHouse profile management and real connection tests. Profiles persist locally and passwords use macOS Keychain. Per-tab PostgreSQL/ClickHouse sessions execute SQL with timeouts, cancellation and bounded execution summaries. Row previews and the result grid follow in M1.3–M1.4; SQL text is not persisted between launches.

## Progress

- [Roadmap and stage status](ROADMAP.md)
- [M0 tasks and verification evidence](docs/tasks/M0.md)
- [M1 progress and verification evidence](docs/tasks/M1.md)
- [M1.1 connection implementation plan](docs/plans/M1-connections.md)
- [M1.2 query sessions implementation plan](docs/plans/M1-query-sessions.md)
- [Architecture decisions](docs/architecture/README.md)
- [M0 implementation plan](docs/plans/M0.md)
- [Benchmark method](docs/benchmarks/README.md)
- [macOS measurements and outstanding limits](docs/benchmarks/2026-09-11-macos.md)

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

This block returns execution summaries, not row data: no result rows enter JavaScript. PostgreSQL streams and discards rows, stopping at 100,000 rows or 64 MiB of value bytes; oversized protocol frames also close the session. This temporary wire/value guard is distinct from the decoded-result memory budget planned for M1.3. ClickHouse uses `Null` output with server execution/result guards; omit explicit output formats. An exception, unexpected body or incomplete response cannot become a successful result. Its summary count is rows read by the server, not necessarily output rows.

SQL is sent once as authored. PostgreSQL accepts simple-query batches with its own transaction semantics; ClickHouse rejects multiple statements. There is no client-side statement splitter. `COPY` streaming, result types/grid, notices/error positions and CSV export remain later blocks. There are at most 32 open backend sessions and 1 MiB of SQL per execution. Native execution requires the desktop app.
