# M1.1 — Connection profiles implementation plan

> **For agentic workers:** Use subagent-driven-development for the independent UI task and review. Checkboxes record execution progress.

**Goal:** Create, edit, delete and test real PostgreSQL/ClickHouse connection profiles from the desktop app.

**Architecture:** Rust owns profile persistence, credentials and network access. SQLite stores only non-secret configuration; macOS Keychain stores passwords. Testing uses a short-lived connection and a fixed `SELECT 1`, then closes it. No editor session opens on save or startup.

**Tech stack:** Tauri/Vue/TypeScript, rusqlite, keyring (apple-native), tokio-postgres + postgres-native-tls, reqwest.

**Spec:** Accepted `docs/architecture/DESIGN.md` sections 1–4 and 11, ADR-001, ADR-005 and ADR-006. User authorized starting M1 and tracking progress on 2026-09-12.

## Global constraints

- macOS is the validated platform. Other platforms must report unsupported credential storage rather than use an in-memory keyring fallback.
- No passwords in SQLite, JSON, localStorage, logs or returned profile data.
- TLS defaults to certificate and hostname verification. Plaintext is an explicit mode. No insecure TLS fallback or redirect forwarding of credentials.
- No schema introspection. Network and persistence work run outside the UI thread.
- This is the first independently verifiable M1 block. Query sessions, cancellation and results remain separate open tasks; `Run` stays disabled until their implementation.
- Work in the clean existing checkout on `codex/m1-connections`; the completed M0 remains on `work/m0`. No extra worktree is necessary for this scoped task.

## Shared IPC contract

```typescript
type Engine = "postgresql" | "clickhouse";
type TlsMode = "verify-full" | "disable";
interface ConnectionDraft {
  id: string | null;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  database: string;
  username: string;
  tlsMode: TlsMode;
  caCertificatePem: string | null;
  connectTimeoutSeconds: number;
  queryTimeoutSeconds: number;
}
interface ConnectionProfile extends ConnectionDraft {
  id: string;
  hasPassword: boolean;
}
type PasswordChange =
  | { action: "keep" }
  | { action: "replace"; value: string }
  | { action: "forget" };
interface SaveConnectionResult { profile: ConnectionProfile; warning: string | null }
interface DeleteConnectionResult { warning: string | null }
interface ConnectionTestResult { elapsedMs: number; message: string }
// Errors reject with a safe, user-readable string; no raw driver/server body.
// list_connections() -> ConnectionProfile[]
// save_connection({draft, password}) -> SaveConnectionResult
// delete_connection({id}) -> DeleteConnectionResult
// test_connection({draft, password}) -> ConnectionTestResult
```

Profile ID is assigned by the backend. Saving or testing with `keep` loads the stored password only when engine/host/port/database/username/TLS/CA match the stored target. Changing those fields requires explicitly supplying a password or choosing forget. Test success means a fixed query completed and the test connection was closed; it never means an editor session is active.

## Task 1: Backend profile store and credential boundary

Files: `src-tauri/src/connections/{mod,model,store,credentials}.rs`, `src-tauri/Cargo.toml`.

- [x] Write Rust tests rejecting malformed host, missing names, invalid ports/timeouts and TLS/CA contradictions. Assert arbitrary input `password` is rejected by the non-secret draft type.
- [x] Verify those tests fail before implementing validation.
- [x] Implement strict non-secret model and SQLite storage in an application-private subdirectory, opened lazily from blocking commands.
- [x] Add real temporary-SQLite tests for reload/edit/delete and absence of a distinctive test password in DB bytes. Inject an isolated credential-store test double only at the OS boundary.
- [x] Implement UUID credential references per password revision: create the new secret before committing config, remove it on failed persistence, then clean up the old secret. Report cleanup failure as a warning without pretending save/delete failed.
- [x] Verify errors never return passwords, and changed targets cannot reuse a saved password implicitly.

## Task 2: Real connection probes

Files: `src-tauri/src/connections/probe.rs`, backend integration tests.

- [x] Add red tests using a local HTTP fixture: auth is sent in headers, database is URL encoded, only fixed SQL is sent, redirects are rejected, HTTP 200 with an exception body fails, response bodies are bounded, slow responses time out.
- [x] PostgreSQL uses structured `Config` fields, required verified TLS or explicit NoTls, optional custom CA, a timeout covering connect/auth/query and guaranteed connection-task cleanup on every exit.
- [x] ClickHouse uses a dedicated no-redirect HTTP client, verified HTTPS or explicit HTTP, optional custom CA and a fixed `SELECT 1 FORMAT TabSeparated` with server-side safety limits. Require successful status AND exactly `1\n` from a bounded body.
- [x] Register four IPC commands and initialize only lazy state during startup. Return useful error categories without echoing raw credentials or server bodies.
- [x] Run Rust tests; attempt live isolated PostgreSQL and ClickHouse checks, including failed authentication and verified TLS. Record unavailable checks explicitly.

## Task 3: Profile management UI

Files: `src/connections/{types,api}.ts`, `src/components/ConnectionManager.vue`, `src/App.vue`, relevant UI tests.

- [x] Add failing WebKit tests for form validation, save/reopen/edit/delete, explicit saved-password retention/forgetting, test success/failure and no stale success after editing.
- [x] Implement the shared IPC types and wrapper. Browser preview reports desktop-only functionality rather than simulating a successful connection.
- [x] Replace the empty connection sidebar with a focused component: profile list, Add/Edit/Delete, modal form, engine-specific defaults, TLS mode, custom CA PEM, connect/query timeouts, password controls and Test/Save.
- [x] Disable duplicate requests while pending; show actionable errors; clear password when closing; require confirmation before deleting. A tested profile is not shown as an active SQL session.
- [x] Preserve all editor behavior and existing visual language. Keep Run disabled with accurate copy explaining the next query-core block.
- [x] Verify UI tests with mocked IPC at the external native boundary, TypeScript and production build.

## Task 4: Review, verification and tracking

- [x] Review backend/UI contract and credential handling, including failure paths and async cleanup.
- [x] Run frontend unit/build, Rust tests, WebKit tests, formatting, clippy and desktop build.
- [x] Update `ROADMAP.md`, `docs/tasks/M1.md` and `README.md` with exact delivered functionality, fresh evidence and remaining work. Do not mark all M1 complete.

## Sources checked during implementation

- [tokio-postgres configuration](https://docs.rs/tokio-postgres/latest/tokio_postgres/config/struct.Config.html)
- [PostgreSQL native TLS connector](https://docs.rs/postgres-native-tls/latest/postgres_native_tls/)
- [Keyring 3.6.3](https://docs.rs/keyring/3.6.3/keyring/)
- [ClickHouse HTTP interface](https://clickhouse.com/docs/concepts/features/interfaces/http)
