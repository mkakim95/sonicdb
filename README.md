# NimbleDB

A focused desktop SQL workbench for PostgreSQL and ClickHouse.

**Current delivery: M0 shell.** CodeMirror SQL tabs, resizable panels, system light/dark theme, in-memory editing and development diagnostics. Database connections and query execution are planned for M1. SQL text is not persisted between launches.

## Progress

- [Roadmap and stage status](ROADMAP.md)
- [M0 tasks and verification evidence](docs/tasks/M0.md)
- [Architecture decisions](docs/architecture/README.md)
- [M0 implementation plan](docs/plans/M0.md)
- [Benchmark method](docs/benchmarks/README.md)
- [macOS measurements and outstanding limits](docs/benchmarks/2026-09-11-macos.md)

A task is complete only after its acceptance checks pass. macOS is the first validation platform; M0 remains open until Windows has equivalent evidence.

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

`npm run check:all` runs frontend checks, Rust tests and WebKit UI checks in order. This is the provider-independent CI entry point; no remote CI service is configured. UI checks require a graphical/WebKit-capable environment. Windows validation needs a compatible browser test environment and a separate native run.

macOS app output: `src-tauri/target/release/bundle/macos/nimbledb.app` (local development bundle; not notarized for distribution).

## Editor

- New tab: Cmd+T on macOS, Ctrl+T on Windows.
- Close tab: Cmd+W / Ctrl+W. Nonempty tabs require confirmation.
- Search/replace: Cmd+F / Ctrl+F.
- Undo/redo: standard platform editor shortcuts.
- Resize panels by dragging a divider, or focus the divider and use arrow keys.
- Native window close and Quit require confirmation if any tab contains SQL.

Closing the last tab opens a new empty one. Switching tabs preserves document, selections, undo and scroll. Run is disabled until M1 provides connections; no SQL is executed by M0.
