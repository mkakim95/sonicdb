# NimbleDB

A focused desktop SQL workbench for PostgreSQL and ClickHouse.

**Current delivery: M0 editor and M1.1 connection profiles.** CodeMirror SQL tabs, resizable panels, system light/dark theme, PostgreSQL/ClickHouse profile management and real connection tests. Profiles persist locally and passwords use macOS Keychain. Editor query execution is the next M1 block; SQL text is not persisted between launches.

## Progress

- [Roadmap and stage status](ROADMAP.md)
- [M0 tasks and verification evidence](docs/tasks/M0.md)
- [M1 progress and verification evidence](docs/tasks/M1.md)
- [M1.1 connection implementation plan](docs/plans/M1-connections.md)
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
- Close tab: Cmd+W / Ctrl+W. Nonempty tabs require confirmation.
- Search/replace: Cmd+F / Ctrl+F.
- Undo/redo: standard platform editor shortcuts.
- Resize panels by dragging a divider, or focus the divider and use arrow keys.
- Native window close and Quit require confirmation if any tab contains SQL.

Closing the last tab opens a new empty one. Switching tabs preserves document, selections, undo and scroll. Run is disabled until the query-core block provides editor sessions and bounded results.

## Connections

Use **+** in the connection sidebar to add PostgreSQL or ClickHouse. Choose the host, port, database, username and TLS mode; optionally paste a PEM CA certificate. TLS verifies the certificate and hostname by default. Plaintext is a separate explicit choice. ClickHouse uses its HTTP(S) port, normally 8123 or 8443, not native TCP port 9000.

**Test connection** runs a fixed `SELECT 1` and closes the temporary connection. Success does not open an editor session or enable Run. Saving a profile performs no network operation. Profiles can be edited and deleted; passwords are kept, replaced or removed explicitly. Changing the target or TLS configuration requires re-entering a saved password or choosing no password.

Non-secret profiles live in an application-private SQLite file. Passwords are stored only in macOS Keychain and are never returned to the form. Browser preview displays the form but explains that Test/Save require the desktop app. Credential storage on other operating systems is not implemented. Keychain access failures return an error instead of waiting on a system dialog; unlock Keychain or re-enter the password. Rebuilding this locally signed development app can invalidate access to passwords saved by the previous build.

Connection timeout is 1–120 seconds; query timeout is 1–3600 seconds. PostgreSQL applies these to connection establishment and its test query separately. ClickHouse limits connection establishment and server execution separately, with an overall HTTP test deadline of their sum.

To repeat the live integration checks on macOS with Docker Desktop running:

```sh
bash scripts/test-connections-live.sh
```

The runner starts disposable PostgreSQL/ClickHouse containers on random loopback ports, generates a temporary TLS certificate, checks authentication and CA/hostname verification, and removes its containers on exit. The Keychain test creates, reads and deletes one temporary NimbleDB entry. These five live tests are separate from `npm run check:all`; the regular suite uses local protocol fixtures and isolated profile storage.
