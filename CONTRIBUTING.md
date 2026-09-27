# Contributing to SonicDB

Thank you for your interest in SonicDB. This guide covers what you need before your first pull request.

## Before you start

- **Bugs:** open an issue with the bug report template. Include your macOS version, the database engine and version, and the steps that reproduce the problem.
- **Features:** open an issue before you write code. SonicDB follows a strict [scope rule](ROADMAP.md#scope-rule): a feature enters the roadmap only if it solves a problem observed in real use. Agreeing on the problem first saves you work that might not be merged.
- **Security vulnerabilities:** do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Contributor License Agreement

Every contributor signs the [Contributor License Agreement](CLA.md) once. SonicDB is offered under the AGPL and under a commercial license (see [LICENSING.md](LICENSING.md)). The CLA lets the project offer your contribution under both. You keep the copyright in your work.

When you open your first pull request, a bot asks you to sign. To sign, reply on the pull request with exactly this comment:

```text
I have read the CLA Document and I hereby sign the CLA
```

A pull request can be merged only after everyone who committed to it has signed.

## Set up

Prerequisites: Node.js 24 or newer, npm, stable Rust/Cargo, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS. On macOS, that means Xcode Command Line Tools. macOS is the only validated platform.

```sh
npm ci
npm run tauri dev
```

`npm run dev` previews the UI in a browser without database access.

## Checks

Run the full suite before you open a pull request:

```sh
npm run check:all
```

It runs the frontend tests and build, the npm license check, `cargo fmt --check`, the Rust tests and the WebKit UI tests. The UI tests need `npx playwright install webkit` once. To run parts of the suite:

| What | Command |
|---|---|
| Frontend tests and typecheck | `npm run check` |
| Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` |
| WebKit UI tests | `npm run test:ui` |
| Formatting | `npm run format:check` and `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` |
| Live tests against disposable databases (needs Docker) | `bash scripts/test-results-live.sh` |

## Guidelines

- **Language:** write all UI text, documentation, code comments and test names in English. See [AGENTS.md](AGENTS.md).
- **Style:** match the surrounding code. Run `npm run format` for TypeScript and Vue, and `cargo fmt` for Rust.
- **Tests:** a bug fix comes with a test that fails without the fix. A feature comes with tests for its behavior.
- **Architecture:** read the [architecture overview](docs/architecture/README.md) and the [ADRs](docs/architecture/ADR/) before you change sessions, results or data editing. If you change a documented decision, update its ADR.
- **Dependencies:** new runtime dependencies must use a permissive license. CI rejects anything outside the list in [`src-tauri/deny.toml`](src-tauri/deny.toml) and [`scripts/check-licenses.mjs`](scripts/check-licenses.mjs).
- **Commits:** use a short, lowercase prefix that says what kind of change it is: `feat:`, `fix:`, `perf:`, `refactor:`, `test:` or `docs:`.
- **Pull requests:** keep each one to a single change. Describe what changed, why, and how you verified it.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By taking part, you agree to follow it.
