# Plan 010: Add the `require` and `verify-ca` TLS modes

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 3425db4..HEAD -- src-tauri/src/connections/ src-tauri/src/queries/postgres.rs src-tauri/src/ssh/postgres.rs src-tauri/src/metadata/postgres.rs src/connections/ src/components/ConnectionForm.vue tests/use-connection-form.test.ts tests/connection-form.test.ts tests/ui/connections.spec.ts README.md`
> It should print nothing. If any in-scope file changed since this plan was
> written, compare the "Current state" excerpts against the live code before
> proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (touches every PostgreSQL and ClickHouse connect path)
- **Depends on**: none. Run it after plan 009 only to keep branches small.
  Plan 011 (client certificates) depends on this plan.
- **Category**: direction
- **Planned at**: commit `3425db4`, 2026-10-25

## Why this matters

A profile has only two TLS modes today: `disable` (plaintext) and
`verify-full` (certificate chain **and** hostname verified). Common servers
cannot be reached with either:

- a self-hosted PostgreSQL with a self-signed certificate whose CA the user
  does not have (libpq `sslmode=require`), and
- a server reached by IP, or by an internal alias, whose certificate names a
  different host (libpq `sslmode=verify-ca`).

Today such a user must turn TLS off, which is worse than either mode.
`docs/architecture/DESIGN.md` section 11 already asks for this:

> PostgreSQL: TLS mode, hostname verification, custom CA where needed
> ClickHouse: HTTPS, certificate verification, custom CA where needed
>
> Production connections must not silently disable certificate verification.

So the weaker modes must be explicit, never a default, and say what they
skip. This plan adds both modes for both engines, keeps `verify-full` as the
default whenever TLS is turned on, and shows a plain-language note for each
weaker mode.

## Current state

Backend:

- `src-tauri/src/connections/model.rs:11-17` — the enum. Serialized
  kebab-case, so the wire values are `"verify-full"` and `"disable"`:

  ```rust
  #[serde(rename_all = "kebab-case")]
  pub enum TlsMode {
      VerifyFull,
      Disable,
  }
  ```

- `model.rs:122-125` — `target_key()` maps the mode to a string. Existing
  strings must not change, because they key the metadata cache:

  ```rust
  let tls = match draft.tls_mode {
      TlsMode::VerifyFull => "verify-full",
      TlsMode::Disable => "disable",
  };
  ```

- `model.rs:193-204` — `validate()` rejects a CA with `Disable` using the
  message `"A CA certificate requires verified TLS."`. Tests at lines 297-301
  and 463-471 assert that exact message.
- `src-tauri/src/connections/postgres_tls.rs:24-36` — `verified_connector(ca)`
  builds a `native_tls::TlsConnector` with full verification, plus the
  profile's CA bundle when one is set. Its tests (lines 38-183) include a
  local handshake harness: `Localhost::generate()` makes a short-lived
  self-signed `localhost` certificate, and `handshake(server, pem, hostname)`
  connects with `verified_connector(pem)` and reports whether the handshake
  succeeded.
- The four PostgreSQL connect sites, each deciding TLS on its own:
  - `src-tauri/src/queries/postgres.rs:561-567` — **note the inverted test**:

    ```rust
    let tls = if draft.tls_mode == TlsMode::VerifyFull {
        config.ssl_mode(tokio_postgres::config::SslMode::Require);
        Some(verified_connector(draft.ca_certificate_pem.as_deref())?)
    } else {
        config.ssl_mode(tokio_postgres::config::SslMode::Disable);
        None
    };
    ```

    With a new mode added, `== VerifyFull` would send `require` and
    `verify-ca` sessions **in plaintext**. The `tls` value is kept in the
    session (`tls: Option<native_tls::TlsConnector>`, line 301) and reused by
    `cancel()` (lines 655-675), so cancellation follows whatever is chosen here.
  - `src-tauri/src/connections/probe.rs:91-106` (Test Connection),
  - `src-tauri/src/ssh/postgres.rs:21-39` (every tunnelled PostgreSQL connect),
  - `src-tauri/src/metadata/postgres.rs:527-543` (the object browser).

  The last three use `if draft.tls_mode == TlsMode::Disable { NoTls } else { verified }`.
- `src-tauri/src/connections/clickhouse_transport.rs` — every ClickHouse HTTP
  client is built by `clickhouse_client()` (lines 42-71), and every URL by
  `clickhouse_url()`, which already picks `https` for any mode other than
  `Disable` (line 17). The CA is added at lines 59-64.

Locked crate APIs, verified at planning time (`Cargo.lock`: native-tls 0.2.18,
reqwest 0.12.28 with the `native-tls` feature):

- `native_tls::TlsConnectorBuilder::danger_accept_invalid_certs(&mut self, bool)`
  and `danger_accept_invalid_hostnames(&mut self, bool)`.
- `reqwest::ClientBuilder::danger_accept_invalid_certs(self, bool)` and
  `danger_accept_invalid_hostnames(self, bool)`.

Frontend (hand-written types, checked against generated ones by
`npm run typecheck:tests`):

- `src/connections/types.ts:2` — `export type TlsMode = "verify-full" | "disable";`
- `src/connections/form.ts:14-17` — ClickHouse default port:
  `return tlsMode === "verify-full" ? 8443 : 8123;`
- `src/connections/useConnectionForm.ts`:
  - line 80: `const useSsl = computed(() => draft.value.tlsMode === "verify-full");`
  - lines 139-143: the summary's ClickHouse scheme uses `=== "verify-full"`.
  - lines 156-163: `transportNote` returns `""` when `useSsl`, otherwise
    `"The SSH tunnel encrypts this connection."` or
    `"This connection is not encrypted."`.
  - lines 230-243: `enableSsl(enabled)` sets `"verify-full"` or `"disable"`,
    clears the CA when TLS is turned off, and moves a ClickHouse default port.
  - lines 516-550: the composable's returned object. New functions must be
    added there.
- `src/components/ConnectionForm.vue:478-500` — the "Use SSL" checkbox, then
  the CA textarea shown `v-if="useSsl"`, then the transport note.
- `src/connections/connectionUrl.ts:220-238` — URL import maps `sslmode`.
  `require`, `verify-ca` and `ssl=true` are deliberately **strengthened** to
  `verify-full` with the notice "SonicDB will also verify the server
  certificate and hostname." **This plan keeps that behaviour**: an imported
  URL stays secure by default, and the user chooses a weaker mode explicitly
  in the form. Do not change `connectionUrl.ts` or its tests.

Tests that pin the current UI:

- `tests/use-connection-form.test.ts:480-510` — `transportNote` values.
- `tests/ui/connections.spec.ts:189, 881-905` — WebKit tests that tick and
  untick "Use SSL" and read "This connection is not encrypted.".

Conventions: comments explain *why* in full sentences (see
`useConnectionForm.ts:155-157` for the DESIGN reference style). User-facing
text is English and plain. Rust tests sit in `#[cfg(test)] mod tests` in the
same file.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Rust tests (filter) | `cargo test --manifest-path src-tauri/Cargo.toml --locked postgres_tls` | all pass |
| All Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Regenerate IPC types | `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs` | exit 0 |
| IPC drift check | `node scripts/check.mjs --ipc` | exit 0 once generated files are committed |
| Frontend unit tests | `npm run test` | all pass |
| Test type-check | `npm run typecheck:tests` | exit 0 |
| Build | `npm run build` | exit 0 |
| Prettier | `npm run format:check` (fix with `npm run format`) | exit 0 |
| Rust format / lint | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| WebKit UI tests | `npm run test:ui -- connections.spec.ts` | all pass |
| Live TLS tests (needs Docker Desktop running) | `bash scripts/test-connections-live.sh --server` | all pass |

`cargo test` rewrites `src/ipc/generated/*.ts` with raw ts-rs output. Always
follow it with `node scripts/generate-ipc.mjs`, which strips trailing
whitespace. This plan changes `TlsMode`, so `src/ipc/generated/TlsMode.ts`
**must** change and be committed. No other generated file should.

## Scope

**In scope**:

- `src-tauri/src/connections/model.rs`
- `src-tauri/src/connections/postgres_tls.rs`
- `src-tauri/src/connections/clickhouse_transport.rs`
- `src-tauri/src/connections/probe.rs`
- `src-tauri/src/queries/postgres.rs` (lines 555-570 only)
- `src-tauri/src/ssh/postgres.rs`
- `src-tauri/src/metadata/postgres.rs` (the `connect_database` TLS branch only)
- `src/ipc/generated/TlsMode.ts` (regenerated, never hand-edited)
- `src/connections/types.ts`, `src/connections/form.ts`, `src/connections/useConnectionForm.ts`
- `src/components/ConnectionForm.vue`
- `tests/use-connection-form.test.ts`, `tests/connection-form.test.ts`, `tests/ui/connections.spec.ts`
- `README.md` (the TLS paragraphs near "Imported PostgreSQL URLs use verified TLS by default")
- `plans/README.md` (status row)

**Out of scope**:

- `src/connections/connectionUrl.ts` and `tests/connection-url.test.ts` — the
  import keeps strengthening to `verify-full` (see Current state).
- Client certificates — that is plan 011. Do not add identity fields here.
- The metadata cache fingerprint version (`"3|…"` in `target_key`). New
  modes add new strings. Existing strings stay, so no version bump.
- ClickHouse's single-certificate CA parsing (`reqwest::Certificate::from_pem`).
  Leave it as is.

## Git workflow

- Branch: `advisor/010-tls-modes`
- Conventional-commit subjects (`feat: add require and verify-ca TLS modes`),
  bodies ending with a `Validation:` paragraph, as in `git log`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Extend `TlsMode` and its validation

In `src-tauri/src/connections/model.rs`:

1. Make the enum, in this order, each variant with a one-line doc comment:

   ```rust
   pub enum TlsMode {
       /// Certificate chain and hostname verified (libpq `verify-full`).
       VerifyFull,
       /// Certificate chain verified, hostname not checked (libpq `verify-ca`).
       VerifyCa,
       /// Encrypted, but the server's identity is not verified (libpq `require`).
       Require,
       Disable,
   }
   ```

   Wire values become `"verify-full"`, `"verify-ca"`, `"require"`,
   `"disable"`.
2. Extend `target_key()`: `TlsMode::VerifyCa => "verify-ca"` and
   `TlsMode::Require => "require"`. Keep the two existing strings.
3. In `validate()`, reject a CA with `Require` as well as `Disable`, using the
   same message `"A CA certificate requires verified TLS."`. `Require` verifies
   nothing, so a CA there would be a setting that does nothing.
4. Add `impl TlsMode { pub fn encrypts(&self) -> bool { *self != TlsMode::Disable } }`
   for the call sites below.
5. Tests in the same file: a profile with each of the four modes round-trips
   through `serde_json` with the expected wire string; `Require` plus a CA is
   rejected with the exact message; `VerifyCa` plus a CA is accepted; and the
   four `target_key()` values differ from one another while
   `example().target_key()` (`VerifyFull`) still contains `"11:verify-full"`.
   `part()` prefixes the length.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked connections::model`
→ all pass. Expect compile errors in the connect sites. If the crate does not
compile, do Step 2 before rerunning.

### Step 2: One PostgreSQL connector decision for all four sites

In `src-tauri/src/connections/postgres_tls.rs`, add:

```rust
/// The TLS connector a profile's mode asks for, or `None` for plaintext.
/// Every PostgreSQL path goes through here, so a mode means the same thing
/// for an editor session, its cancellation, the object browser and Test
/// Connection.
pub(crate) fn connector(
    mode: &TlsMode,
    ca_certificate_pem: Option<&str>,
) -> Result<Option<native_tls::TlsConnector>, String>
```

- `Disable` → `Ok(None)`.
- `VerifyFull` → `Ok(Some(verified_connector(ca)?))`, the existing function,
  unchanged.
- `VerifyCa` → like `verified_connector`, plus
  `builder.danger_accept_invalid_hostnames(true)`.
- `Require` → a builder with `danger_accept_invalid_certs(true)` and
  `danger_accept_invalid_hostnames(true)`, and no CA.
  `validate()` already refuses one.

Keep the existing error text `"Could not initialize verified TLS."` for build
failures.

Then replace the TLS decision at each of the four sites with
`connector(&draft.tls_mode, draft.ca_certificate_pem.as_deref())?`, and
branch on the `Option`, never on the mode:

- `queries/postgres.rs:561`: `let tls = connector(…)?;` then
  `config.ssl_mode(if tls.is_some() { SslMode::Require } else { SslMode::Disable });`.
  This removes the `== TlsMode::VerifyFull` comparison. **This is the line
  that would otherwise send the new modes in plaintext.**
- `probe.rs:91`, `ssh/postgres.rs:21`, `metadata/postgres.rs:527`:
  `match connector(…)? { None => { /* existing NoTls branch */ } Some(tls) => { /* existing TLS branch, using tls */ } }`.

Tests, in `postgres_tls.rs`'s `mod tests`: refactor `handshake()` to take a
`native_tls::TlsConnector` instead of building one. Keep the existing tests
passing by calling `handshake(&server, verified_connector(pem).unwrap(), host)`.
Then add:

- `require_encrypts_without_trusting_the_certificate`: `connector(&Require, None)`
  completes a handshake with `Localhost::generate()` (untrusted, self-signed)
  under the hostname `"wrong.example.test"`.
- `verify_ca_checks_the_chain_but_not_the_hostname`: with the server's own
  certificate as CA, `VerifyCa` succeeds for `"wrong.example.test"`. With
  `UNRELATED_CA` it fails. With `None` it fails.
- `verify_full_still_checks_the_hostname`: with the server's certificate as
  CA, `VerifyFull` fails for `"wrong.example.test"`.
- `disable_has_no_connector`: `connector(&Disable, None)` is `Ok(None)`.

Finally, `grep -rn "TlsMode::VerifyFull\|TlsMode::Disable" src-tauri/src/queries/postgres.rs src-tauri/src/connections/probe.rs src-tauri/src/ssh/postgres.rs src-tauri/src/metadata/postgres.rs`
must show no matches outside `#[cfg(test)]` code. Test code that sets
`draft.tls_mode = TlsMode::Disable` is fine.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked postgres_tls`
→ all pass, 4 new. Then `cargo test --manifest-path src-tauri/Cargo.toml --locked`
→ all pass. Then `node scripts/generate-ipc.mjs`.

### Step 3: ClickHouse honours the same modes

In `clickhouse_transport.rs::clickhouse_client`, after the CA block, add:

```rust
// The URL is already https for every mode but Disable; this is what each
// weaker mode leaves unchecked, said out loud in the form.
match draft.tls_mode {
    TlsMode::VerifyCa => builder = builder.danger_accept_invalid_hostnames(true),
    TlsMode::Require => builder = builder.danger_accept_invalid_certs(true),
    TlsMode::VerifyFull | TlsMode::Disable => {}
}
```

Leave `clickhouse_url()` unchanged. It already uses `https` for anything but
`Disable`.

Extend the ignored live test
`live_clickhouse_https_rejects_untrusted_ca_and_wrong_hostname` in
`probe.rs:398` with two more rows: `Require` with no CA on `localhost` →
succeeds, and `VerifyCa` with the CA on `127.0.0.1` → succeeds. The test
builds its own `TlsAcceptor`, so it needs only the PEM files the live runner
exports. Extend `live_postgres_verified_tls_rejects_untrusted_ca_and_wrong_hostname`
(`probe.rs:378`) the same way: `Require` without a CA succeeds, and
`VerifyCa` with the CA on `127.0.0.1` succeeds.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked` → all
pass (live tests are ignored). If Docker Desktop is running:
`bash scripts/test-connections-live.sh --server` → all pass. If Docker is not
available, record "live TLS tests not run" in the commit's Validation
paragraph. Do not mark them as passed.

### Step 4: Regenerate the IPC type

Run `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs`.

**Verify**: `git status --short src/ipc/generated` → exactly
` M src/ipc/generated/TlsMode.ts`, whose diff adds `"verify-ca"` and
`"require"`. Commit it with this step.

### Step 5: Frontend model

1. `src/connections/types.ts`:
   `export type TlsMode = "verify-full" | "verify-ca" | "require" | "disable";`
2. `src/connections/form.ts:16`: `return tlsMode === "disable" ? 8123 : 8443;`
3. `src/connections/useConnectionForm.ts`:
   - `useSsl` → `draft.value.tlsMode !== "disable"`.
   - The summary's ClickHouse scheme (line 142) → `current.tlsMode !== "disable" ? "https" : "http"`.
   - `enableSsl(true)` keeps setting `"verify-full"`. A user who turns TLS on
     gets the strict mode first.
   - Add and export
     `function chooseTlsMode(mode: Exclude<TlsMode, "disable">)`. It clears
     `urlNotices`, sets `draft.value.tlsMode = mode`, and clears
     `draft.value.caCertificatePem` when `mode === "require"`. Rust refuses a
     CA there. Add it to the returned object next to `enableSsl`.
   - `transportNote`: keep the two existing texts for `disable`, and add:
     - `"require"` → `"This connection is encrypted, but the server's identity is not verified."`
     - `"verify-ca"` → `"The server certificate is verified, but its hostname is not checked."`
     - `"verify-full"` → `""` (unchanged).
     Extend the comment above `transportNote`: DESIGN section 11 requires
     saying out loud what a weaker mode skips.
4. `src/components/ConnectionForm.vue`, between the "Use SSL" checkbox and the
   CA textarea:

   ```vue
   <label v-if="useSsl" class="connection-wide connection-nested"
     >Certificate check<select
       :value="draft.tlsMode"
       @change="chooseTlsMode(($event.target as HTMLSelectElement).value as 'verify-full' | 'verify-ca' | 'require')"
     >
       <option value="verify-full">Verify certificate and hostname</option>
       <option value="verify-ca">Verify certificate only</option>
       <option value="require">Encrypt only, no verification</option>
     </select></label
   >
   ```

   Change the CA textarea's condition to
   `v-if="useSsl && draft.tlsMode !== 'require'"`. Destructure
   `chooseTlsMode` from the composable where `enableSsl` is destructured
   (around line 75). Match the formatting of the SSH "Authentication" select
   at lines 401-413.

**Verify**: `npm run typecheck:tests && npm run build` → exit 0.

### Step 6: Frontend tests

- `tests/use-connection-form.test.ts`, next to the `transportNote` tests at
  lines 480-510: `chooseTlsMode("require")` clears a typed CA and gives the
  `require` note; `chooseTlsMode("verify-ca")` keeps the CA and gives its note;
  `enableSsl(false)` then `enableSsl(true)` returns to `"verify-full"`.
  For ClickHouse, a default port moves 8123 → 8443 for `require`, as it does
  for `verify-full`.
- `tests/connection-form.test.ts`: `defaultPort("clickhouse", "verify-ca")`
  and `defaultPort("clickhouse", "require")` are 8443.
- `tests/ui/connections.spec.ts`, after the test at lines 881-905: tick
  "Use SSL", choose "Encrypt only, no verification" in "Certificate check",
  expect the CA field to be hidden and the `require` note to be visible.
  Choose "Verify certificate only", expect the CA field back. Follow the
  existing locator style (`page.getByLabel(…)`).

**Verify**: `npm run test` → all pass. `npm run test:ui -- connections.spec.ts`
→ all pass. `npm run format:check` → exit 0.

### Step 7: README

In the README paragraph that ends "Manual profiles keep their own TLS
controls: selecting **Use SSL** enables verification.", replace that sentence
with:

> Manual profiles keep their own TLS controls. Selecting **Use SSL** verifies
> the certificate and hostname. **Certificate check** can relax this to
> **Verify certificate only**, which skips the hostname, or **Encrypt only,
> no verification**, which trusts any certificate. The form says what each
> weaker choice skips.

**Verify**: `grep -n "Encrypt only, no verification" README.md` → one match.

### Step 8: Full gate

`npm run check:all` → exit 0. If WebKit cannot run in your environment, run
everything in it except `test:ui` and `test:csp`, and say so in the commit's
Validation paragraph.

## Test plan

- Rust unit: 4 new handshake tests in `postgres_tls.rs` (local, no Docker),
  mode round-trip, validation and fingerprint tests in `model.rs`.
- Rust live (Docker): 2 extended ignored tests in `probe.rs`.
- Vitest: composable and `defaultPort` cases.
- WebKit: one new connections test.
- Pattern: the existing `handshake` tests in `postgres_tls.rs` and the
  `transportNote` tests in `tests/use-connection-form.test.ts`.

## Done criteria

- [ ] `npm run check:all` exits 0 (or every part except the WebKit suites,
      as stated in Step 8)
- [ ] `cargo test … postgres_tls` shows the 4 new tests passing
- [ ] `grep -n "== TlsMode::VerifyFull" src-tauri/src/queries/postgres.rs` → no match
- [ ] `grep -rn "connector(" src-tauri/src/queries/postgres.rs src-tauri/src/connections/probe.rs src-tauri/src/ssh/postgres.rs src-tauri/src/metadata/postgres.rs` → at least one match per file
- [ ] `git diff 3425db4 -- src/connections/connectionUrl.ts tests/connection-url.test.ts` is empty
- [ ] `node scripts/check.mjs --ipc` exits 0 after committing
- [ ] `plans/README.md` status row updated

## STOP conditions

- Any of the four connect sites does not match its excerpt, or a fifth
  PostgreSQL TLS decision exists (`grep -rn "ssl_mode(" src-tauri/src`
  shows a non-test site not listed here).
- `danger_accept_invalid_hostnames` does not change the handshake result on
  macOS in the Step 2 tests. That would mean the platform TLS stack ignores
  it, and `verify-ca` cannot be built this way.
- A generated file other than `TlsMode.ts` changes.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- New TLS behaviour must go through `postgres_tls::connector` for PostgreSQL
  and `clickhouse_client` for ClickHouse. A connect path that decides TLS on
  its own is how the inverted `== VerifyFull` check came about.
- Plan 011 adds a client identity to the same two functions.
- Reviewers: check that `enableSsl(true)` still yields `verify-full`, and that
  no code path picks `require` by default.
- Deliberately not done: importing `sslmode=require|verify-ca` from URLs as
  themselves. Keeping the stricter import was a choice, so a pasted URL never
  silently lowers verification. Revisit only if users ask.
- Downgrade: an older build cannot read a profile saved with a new mode.
  `StoredProfile::decode` fails on the unknown variant. Same rule as any new
  enum value.
