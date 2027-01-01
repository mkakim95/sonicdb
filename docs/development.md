# Developing SonicDB

[Release process](releasing.md) · [User guide](user-guide.md)

## Develop

Prerequisites: Node.js 24 or newer, npm, stable Rust/Cargo, and the native Tauri prerequisites for your OS. On macOS this project uses Xcode Command Line Tools. Dependencies are locked in `package-lock.json` and `src-tauri/Cargo.lock`.

```sh
npm ci
npm run tauri dev
```

`npm run dev` previews the UI in a browser. Database access, native file dialogs, native metrics and application quit handling need the desktop app. The diagnostics panel appears only in development builds and samples only while it is open.

## Check and build

```sh
npm run check
cargo test --manifest-path src-tauri/Cargo.toml --locked
npx playwright install webkit
npm run test:ui
npm run build:desktop
```

`npm run check:all` runs these checks in order: Prettier formatting (`npm run format:check`), frontend tests, the type-check of the test suites and the build, Rust formatting (`cargo fmt --check`), Rust tests, clippy with warnings denied, the WebKit UI tests, then `npm run test:csp`, which loads the production build under the Content Security Policy from `src-tauri/tauri.conf.json` and fails on any violation. The UI tests need an environment that can run a graphical WebKit. There is no hosted CI: run `npm run check:all` before committing, and the live runners below when a change touches database access.

`npm run format` and `npm run format:check` run Prettier. Two benchmarks are available: `npm run bench:startup` measures startup and `npm run bench:completion` measures completion latency.

The macOS app is written to `src-tauri/target/release/bundle/macos/SonicDB.app`. It is a local development bundle and is not notarized for distribution.

### Workspace upgrade test

After building the frontend for both versions, run `node scripts/test-workspace-upgrade.mjs <previous-dist> [candidate-dist]`. The candidate defaults to `dist`. The test uses a disposable WebKit profile, exercises ordinary and private tabs, checks settings, a simulated storage failure, Retry Save and all workspace records, and reopens the ordinary drafts with both builds. It does not replace the installed app or test a native updater installation.

### Live tests

The live runners need Docker Desktop. Each one starts disposable containers on random loopback ports and removes them on exit. None of them reads an existing database or credential.

```sh
bash scripts/test-connections-live.sh
bash scripts/test-results-live.sh
bash scripts/test-completion-live.sh
```

- `test-connections-live.sh` covers profiles, TLS with a generated certificate (CA and hostname verification), Keychain, session persistence, transactions, cancellation and timeouts. Its Keychain test creates, reads and deletes one temporary SonicDB entry.
- `test-results-live.sh` runs the generated result acceptance on both engines.
- `test-completion-live.sh` checks that identifiers inserted by completion run on real servers.

These runners are separate from `npm run check:all`. The regular suite uses local protocol fixtures and isolated profile storage.

## Documentation

- [Roadmap and stage status](../ROADMAP.md)
- Progress and verification evidence: [M0](tasks/M0.md), [M1](tasks/M1.md), [M2](tasks/M2.md)
- [Architecture overview](architecture/README.md) and [ADRs](architecture/ADR/), including [data editing](architecture/ADR/ADR-008-data-editing.md)
- [Exact result mappings and bounded IPC](architecture/M1-result-mappings.md)
- Stage plans: [M0](plans/M0.md), [M1.1 connections](plans/M1-connections.md), [M1.2 query sessions](plans/M1-query-sessions.md), [M1.3 typed results](plans/M1-typed-results.md), [M1.4 result UI](plans/M1-result-ui.md), [M2.1 schema explorer](plans/M2-schema-explorer.md), [M2.2 SSH tunnel](plans/M2-ssh-tunnel.md), [M2.3 history and JSON export](plans/M2-history-export.md), [M2.4 status indicators](plans/M2-status-indicators.md)
- [ADR-009: Table designer](architecture/ADR/ADR-009-table-designer.md)
- [Table designer implementation plan](superpowers/plans/2026-10-05-table-designer.md)
- Feature plans since M2: [docs/superpowers/plans](superpowers/plans/)
- Benchmarks: [method](benchmarks/README.md), [macOS M0 reference](benchmarks/2026-09-11-macos.md), [M1 result acceptance](benchmarks/2026-09-12-m1-results.md), [large schemas](benchmarks/2026-09-14-m2-metadata.md), [SSH tunnel cost](benchmarks/2026-09-14-m2-ssh.md), [history and JSON export](benchmarks/2026-09-14-m2-history-export.md), [ClickHouse decoding](benchmarks/2026-09-24-clickhouse-decode.md), [retained row memory](benchmarks/2026-09-24-result-memory.md), [tree virtualization](benchmarks/2026-09-24-tree-virtualization.md), [completion latency](benchmarks/2026-09-25-completion.md), [formatting and result search](benchmarks/2026-09-26-search-format-json.md), [early results and workspace saves](benchmarks/2026-09-26-stream-workspace-completion.md)
