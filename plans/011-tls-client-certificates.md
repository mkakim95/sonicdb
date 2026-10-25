# Plan 011: Authenticate with a TLS client certificate (mTLS)

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: this plan builds on plan 010. Confirm that
> plan 010 is DONE in `plans/README.md` and that
> `grep -n "pub(crate) fn connector" src-tauri/src/connections/postgres_tls.rs`
> finds the function plan 010 added. Then run
> `git diff --stat <plan-010 merge commit>..HEAD -- src-tauri/src/connections/ src-tauri/src/lib.rs src/connections/ src/components/ConnectionForm.vue README.md docs/architecture/IPC-CONTRACT.md`.
> It should print nothing. On any mismatch with "Current state", STOP.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (new profile fields, a new IPC command, every TLS connect path)
- **Depends on**: plans/010-tls-require-and-verify-ca-modes.md
- **Category**: direction
- **Planned at**: commit `3425db4`, 2026-10-25 (excerpts marked "after plan
  010" describe the code that plan 010 produces)

## Why this matters

Managed and corporate databases often require a client certificate instead
of, or in addition to, a password. Examples are PostgreSQL `hostssl … cert`
rules in `pg_hba.conf`, Google Cloud SQL "require trusted client
certificates", and ClickHouse users created `IDENTIFIED WITH ssl_certificate`.
SonicDB cannot present one today: a profile has a CA field but no client
identity (`ConnectionDraft` in `src-tauri/src/connections/model.rs:22-61`),
so these servers are unreachable. After this plan, a profile can name a
client certificate file and its private key file. Both are read when
connecting, like the SSH private key already is, and both engines present
them.

## Current state

- `src-tauri/src/connections/model.rs:19-61` — `ConnectionDraft`, with
  `#[serde(rename_all = "camelCase", deny_unknown_fields)]`. Every field added
  after the first release carries `#[serde(default)]` and a comment saying
  what older profiles mean (see `folder`, lines 53-60). New fields must follow
  that pattern, or stored profiles stop loading.
- `model.rs:115-154` — `target_key()`, the identity of the cache and of the
  saved password. Its format starts with `"3|"`. Appending a part
  **unconditionally** would change every existing key and invalidate every
  cache. Append the new part **only when a certificate is set**.
- `model.rs:208-217` — `same_target()`. A saved password is kept only while
  this holds.
- `src-tauri/src/ssh/model.rs:71-106` — `read_private_key()`, the pattern to
  copy for reading a key by path. It refuses non-files, keys readable by group
  or others (`mode() & 0o077 != 0`), and files over 64 KiB. Its errors never
  repeat the path, because "a path that exists is itself information".
  `ssh/model.rs:49-52` shows the path validation (`validate_identity` plus
  `is_absolute()`).
- `src-tauri/src/connections/key_picker.rs` — the macOS `NSOpenPanel` used by
  `choose_ssh_private_key` (`connections/mod.rs:143-148`). It opens in
  `~/.ssh` and returns a path or `None` on cancel. Non-macOS builds return an
  error string.
- After plan 010: `src-tauri/src/connections/postgres_tls.rs` has
  `pub(crate) fn connector(mode: &TlsMode, ca_certificate_pem: Option<&str>) -> Result<Option<native_tls::TlsConnector>, String>`,
  used at the four PostgreSQL connect sites (`queries/postgres.rs`,
  `connections/probe.rs`, `ssh/postgres.rs`, `metadata/postgres.rs`).
  `clickhouse_transport.rs::clickhouse_client(draft, …)` builds every
  ClickHouse client and applies the TLS mode.
- Locked APIs (`Cargo.lock`: native-tls 0.2.18, reqwest 0.12.28 with
  `native-tls`):
  - `native_tls::Identity::from_pkcs8(cert_chain_pem: &[u8], pkcs8_key_pem: &[u8])`
    and `TlsConnectorBuilder::identity(identity)`. It is already used on macOS
    in this repository: `postgres_tls.rs` tests build a server identity with
    it.
  - `reqwest::Identity::from_pkcs8_pem(&[u8], &[u8])` and
    `ClientBuilder::identity(identity)`.
  - Both accept only an **unencrypted PKCS#8** key (`-----BEGIN PRIVATE KEY-----`).
    Not `BEGIN RSA PRIVATE KEY`, `BEGIN EC PRIVATE KEY`, or
    `BEGIN ENCRYPTED PRIVATE KEY`.
- Frontend:
  - `src/connections/types.ts:16-46` — `ConnectionDraft`. Fields are required
    strings even when Rust defaults them (see `folder: string`).
  - `src/connections/form.ts:36-58` — `emptyDraft()`. Lines 70-100:
    `draftFromProfile()`, which uses `?? default` for fields older profiles
    lack (`readOnly: profile.readOnly ?? false`). Lines 108-127:
    `connectionTargetChanged()` lists the target keys and must mirror
    `same_target`. `validateConnectionForm()` (line 176) holds the SSH
    checks. Add the new checks next to the one that returns
    `"SSH private key path is required"`. Lines ~280-300 build the request
    that is sent to Rust.
  - `src/connections/useConnectionForm.ts:309-318` — `openSshKeyPicker()`,
    the pattern for a picker button.
  - `src/connections/api.ts:64-67` — `chooseSshPrivateKey()` → `invoke("choose_ssh_private_key")`.
  - `src/components/ConnectionForm.vue:414-438` — the SSH key path input with
    its "Choose…" button. The TLS block follows at lines 478-500.
- IPC: `src-tauri/src/lib.rs` registers commands in `generate_handler![…]`.
  `node scripts/generate-ipc.mjs` derives `src/ipc/generated/commands.ts` from
  it. `docs/architecture/IPC-CONTRACT.md:4` states the command count ("All 54
  commands"). Update it if the count changes.
- `tests/ui/connections.spec.ts:104` — the WebKit native mock that answers
  `choose_ssh_private_key`. A new command needs a mock entry wherever the UI
  calls it.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Rust tests (filter) | `cargo test --manifest-path src-tauri/Cargo.toml --locked client_identity` | all pass |
| All Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Regenerate IPC | `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs` | exit 0 |
| IPC drift check | `node scripts/check.mjs --ipc` | exit 0 after committing generated files |
| Frontend | `npm run test`, `npm run typecheck:tests`, `npm run build`, `npm run format:check` | exit 0 |
| Rust lint | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| WebKit | `npm run test:ui -- connections.spec.ts` | all pass |
| Everything | `npm run check:all` | exit 0 |

Every `cargo test` rewrites `src/ipc/generated/`; follow it with
`node scripts/generate-ipc.mjs`. Expected generated changes in this plan:
`ConnectionDraft.ts` and flattened `ConnectionProfile.ts` (three fields),
plus `commands.ts` (one command).

## Scope

**In scope**:

- `src-tauri/src/connections/model.rs`
- `src-tauri/src/connections/client_identity.rs` (create)
- `src-tauri/src/connections/mod.rs` (module declaration and one command)
- `src-tauri/src/connections/key_picker.rs`
- `src-tauri/src/connections/postgres_tls.rs`
- `src-tauri/src/connections/clickhouse_transport.rs`
- `src-tauri/src/queries/postgres.rs`, `src-tauri/src/connections/probe.rs`,
  `src-tauri/src/ssh/postgres.rs`, `src-tauri/src/metadata/postgres.rs`
  (only the `connector(…)` call, if its signature changes)
- `src-tauri/src/lib.rs` (register the command)
- `src/ipc/generated/ConnectionDraft.ts`, `src/ipc/generated/ConnectionProfile.ts`,
  `src/ipc/generated/commands.ts` (regenerated)
- `src/connections/types.ts`, `form.ts`, `api.ts`, `useConnectionForm.ts`
- `src/components/ConnectionForm.vue`
- `tests/connection-form.test.ts`, `tests/use-connection-form.test.ts`,
  `tests/ui/connections.spec.ts`, plus any test fixture that
  `npm run typecheck:tests` flags for the three new required fields
- `src-tauri/src/queries/clickhouse.rs`, `src-tauri/src/metadata/clickhouse.rs`,
  diagnostics/export request sites (authentication headers only), and
  `scripts/test-connections-live.sh` plus its TLS fixtures
- `README.md` (TLS paragraph), `docs/architecture/IPC-CONTRACT.md` (command count)
- `plans/README.md`

**Out of scope**:

- Storing certificate or key **contents** in the profile or in Keychain. Only
  paths are stored, as with the SSH key.
- Encrypted keys and PKCS#12 (`.p12`/`.pfx`) files. Report them with a clear
  error (Step 2). Supporting them needs a passphrase slot in the credential
  store, which is a separate plan.
- PKCS#1/SEC1 key conversion inside the app. The error message tells the user
  the `openssl` command instead.
- `connectionUrl.ts` (`sslcert`/`sslkey` URL keys stay refused).

## Git workflow

- Branch: `advisor/011-tls-client-certificates`
- Conventional commits with a `Validation:` paragraph, as in `git log`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Profile fields

In `ConnectionDraft` (`model.rs`), after `ca_certificate_pem`:

```rust
/// A client certificate (PEM, leaf first) presented during the TLS
/// handshake, named by its full path and read when connecting. Empty for
/// none, which is what every profile stored before this field existed has.
#[serde(default)]
pub client_certificate_path: String,
/// The unencrypted PKCS#8 private key for that certificate, by full path.
/// Set together with the certificate or not at all.
#[serde(default)]
pub client_key_path: String,
/// ClickHouse HTTP certificate login, distinct from a transport-only identity.
#[serde(default)]
pub client_certificate_auth: bool,
```

Add the paths to `example()` as empty strings and the auth flag as false.
Include the flag in `same_target` and the optional identity part of `target_key`.

`validate()`: a true auth flag requires ClickHouse and both identity files;
otherwise report `"Certificate login requires a ClickHouse client identity."`.
If both paths are empty and the flag is false, nothing to check. Otherwise:

- both must be set: `"Choose both the client certificate and its private key."`;
- each passes `validate_identity("Client certificate path" / "Client key path", value, 4096)`
  and `Path::new(value).is_absolute()`, else
  `"Choose the client certificate and key by their full paths."`;
- `self.tls_mode.encrypts()` must hold, else
  `"A client certificate requires TLS."`.

Do **not** touch the filesystem in `validate()`. `StoredProfile::decode`
(`store.rs:95-121`) calls `validate()` on every load, so a moved file would
make the profile disappear from the list.

`target_key()`: after the existing `format!`, when
`!self.client_certificate_path.is_empty()`, append
`format!("|client|{}|{}|{}", part(&self.client_certificate_path), part(&self.client_key_path), if self.client_certificate_auth { "certificate" } else { "password" })`.
Comment: a client certificate is an identity, like the username, and
appending it only when set leaves every existing key unchanged.

`same_target()`: compare `client_certificate_path`, `client_key_path` and
`client_certificate_auth` for equality.

Tests (same file): an old profile JSON without the fields decodes with paths empty and certificate auth false; one set without the other is rejected; relative paths are rejected;
certificate login without an identity or on PostgreSQL is refused; toggling
certificate login changes the target key and `same_target`;
`Disable` with a certificate is rejected; `example().target_key()` is
unchanged by this plan (assert against the string computed before your
edit, captured in the test as a literal); a profile with a certificate has a
different key and `!same_target`.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked connections::model`
→ all pass. This `cargo test` regenerates `src/ipc/generated/ConnectionDraft.ts`
with the three new required fields, so `npm run typecheck:tests` fails until
Step 5 adds them to the frontend. That is expected. Keep Steps 1–5 on the
branch and run the frontend gates from Step 5 on.

### Step 2: Read the identity files

Create `src-tauri/src/connections/client_identity.rs`
(`mod client_identity;` in `connections/mod.rs`):

```rust
/// The PEM bytes of a profile's client certificate and key, read at connect
/// time. `None` when the profile names no certificate.
pub(crate) struct ClientIdentity { pub certificate: Vec<u8>, pub key: Vec<u8> }

pub(crate) fn read(draft: &ConnectionDraft) -> Result<Option<ClientIdentity>, String>
```

Rules, copied in spirit from `ssh/model.rs::read_private_key`:

- Certificate: must be a file, at most 256 KiB, and contain
  `-----BEGIN CERTIFICATE-----`. Errors: `"The client certificate could not be read. Check the path and try again."`
  and `"The client certificate is not a PEM certificate."`.
- Key: must be a file, at most 64 KiB, and `mode() & 0o077 == 0`, else
  `"The client key is readable by other users. Tighten its permissions to 600."`.
  libpq refuses such keys too.
- Key format, checked in this order:
  `BEGIN ENCRYPTED PRIVATE KEY` → `"Encrypted client keys are not supported. Decrypt it with: openssl pkcs8 -topk8 -nocrypt -in <key> -out <new key>"`;
  `BEGIN RSA PRIVATE KEY` or `BEGIN EC PRIVATE KEY` → `"Convert the client key to PKCS#8 with: openssl pkcs8 -topk8 -nocrypt -in <key> -out <new key>"`;
  no `BEGIN PRIVATE KEY` → `"The client key is not a PEM private key."`.
- Open files with `O_NONBLOCK` and validate metadata on the opened descriptor
  before reading: a FIFO must be refused without waiting for a writer. Keep
  reads bounded even if a regular file grows after its metadata was checked.
- No error message contains the path (test it, as
  `a_missing_key_is_reported_without_disclosing_the_filesystem` does in
  `ssh/model.rs:248-252`).

Unit tests: generate a certificate and PKCS#8 key with `openssl` into a
`tempfile::tempdir()`. Copy `Localhost::generate()` from `postgres_tls.rs`
tests, which already does this, and set `0o600` on the key. Cover: success; a
0644 key refused; PKCS#1 refused with the conversion hint (create it with
`openssl rsa -in key.pem -traditional -out rsa.pem`); missing files reported
without the path; empty paths → `Ok(None)`.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked client_identity`
→ all pass.

### Step 3: Present the identity on both engines

PostgreSQL: change `postgres_tls::connector` to take the identity:
`connector(mode: &TlsMode, ca: Option<&str>, identity: Option<&ClientIdentity>)`.
In every non-`Disable` branch, when `identity` is `Some`, call
`builder.identity(native_tls::Identity::from_pkcs8(&id.certificate, &id.key).map_err(|_| "The client certificate and key do not match or could not be loaded.")?)`.
At each of the four call sites, read the identity just before calling:
`let identity = super::client_identity::read(draft)?;` (adjust the path to
the module), then pass `identity.as_ref()`.

ClickHouse: in `clickhouse_client`, when `client_identity::read(draft)?` is
`Some(id)`, call `builder = builder.identity(reqwest::Identity::from_pkcs8_pem(&id.certificate, &id.key).map_err(|_| "The client certificate and key do not match or could not be loaded.")?)`.

ClickHouse HTTP authentication must be explicit: presenting a client
certificate can be required by the transport while the database still uses a
password. Add a defaulted `client_certificate_auth: bool` profile field and
matching frontend checkbox **Use certificate to log in to ClickHouse**, shown
only for ClickHouse with an identity. Validate that it requires an identity;
include it in target identity comparisons and serialization fixtures. When
true, every ClickHouse request (probe, metadata, queries, cancellation,
diagnostics and export) sends `X-ClickHouse-SSL-Certificate-Auth: on` and the
username, and omits the password header. When false, keep password
authentication even when presenting an identity. Reuse the shared transport
builder for the certificate-auth header and audit every per-request
`X-ClickHouse-Key` assignment. Include these request sites in scope.

Test in `postgres_tls.rs`: extend the local handshake harness with a server
that **requires** a client certificate. With native-tls on macOS this may not
be possible, because `TlsAcceptor` has no client-auth option. If it is not,
skip the handshake test, keep only a unit test that `connector(…, Some(&id))`
builds without error for a matching pair and errors for a mismatched pair
(the certificate from one `Localhost::generate()` with the key from another),
and record that this verifies identity loading, not authentication.

Add disposable live fixtures and ignored tests for PostgreSQL `cert`
authentication and ClickHouse `IDENTIFIED WITH ssl_certificate`. Changes to
`scripts/test-connections-live.sh` and its fixture configuration are in scope.
For each engine, a trusted matching identity succeeds; missing/untrusted
identities fail. ClickHouse also verifies certificate login without a password
and password login with a transport identity. Mock request tests must assert
the header decision for probe, metadata, editor and export paths. Run the
live fixtures before marking authentication verified; if unavailable, report
the missing coverage and leave that done criterion unchecked.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked` → all pass.

### Step 4: File picker command

In `key_picker.rs`, extract the panel body into a private
`choose_file(app, message: &'static str, start: Option<PathBuf>)`, keep
`choose_private_key` calling it with its current message and `~/.ssh`, and
add:

```rust
/// Ask for a client certificate or key. Opens in `~/.postgresql`, where libpq
/// looks for `postgresql.crt` and `postgresql.key`, when it exists.
pub async fn choose_tls_file(app: &tauri::AppHandle) -> Result<Option<String>, String>
```

with the message `"Choose the client certificate or key. It is read when connecting and never copied."`
and the same non-macOS stub pattern. In `connections/mod.rs`, add the command
`choose_client_tls_file`, modelled on `choose_ssh_private_key`, and register
it in `lib.rs` next to it. Regenerate IPC. Update the count in
`docs/architecture/IPC-CONTRACT.md:4` to the number of commands now listed in
`generate_handler!` (count them; do not assume 55).

**Verify**: `cargo test … export_bindings && node scripts/generate-ipc.mjs`,
then `git status --short src/ipc/generated` → only `ConnectionDraft.ts`, `ConnectionProfile.ts` and
`commands.ts`. `grep -n "choose_client_tls_file" src/ipc/generated/commands.ts`
→ one match.

### Step 5: Frontend

1. `types.ts`: add `clientCertificatePath: string; clientKeyPath: string;` to
   `ConnectionDraft`, plus `clientCertificateAuth: boolean`, with comments.
2. `form.ts`: `emptyDraft()` → paths `""`, auth flag `false`. `draftFromProfile()` →
   `profile.clientCertificatePath ?? ""` and `profile.clientKeyPath ?? ""`.
   Add all three keys to `connectionTargetChanged()` and default the auth flag
   with `profile.clientCertificateAuth ?? false` in `draftFromProfile()`. In the request
   builder, send both paths trimmed and the auth flag unchanged. In the draft validation, next to the SSH key
   checks: both or neither, each starting with `/`, TLS on, and certificate
   login requiring ClickHouse plus an identity (messages as in
   Step 1, without the final period, matching the existing form messages).
   When TLS is turned off in `enableSsl(false)` (`useConnectionForm.ts`),
   clear both paths and the auth flag, as the CA is cleared. Switching to
   PostgreSQL clears the ClickHouse-only auth flag too.
3. `api.ts`: `chooseClientTlsFile()` → `invoke("choose_client_tls_file")`,
   modelled on `chooseSshPrivateKey`.
4. `useConnectionForm.ts`: `openClientCertificatePicker()` and
   `openClientKeyPicker()`, modelled on `openSshKeyPicker`. Export both.
5. `ConnectionForm.vue`: inside the `useSsl` block, after the CA textarea, two
   inputs named "Client certificate" and "Client key (PKCS#8)", each with a
   "Choose…" button, copying the SSH key path markup (lines 414-438), with
   placeholders `/Users/you/.postgresql/postgresql.crt` and
   `/Users/you/.postgresql/postgresql.key`. Below them, one help line:
   "Optional. Both files are read when connecting and never copied." Add the
   ClickHouse certificate-login checkbox described in Step 3; when disabled,
   explain that the identity is used only for the TLS connection.
6. Run `npm run typecheck:tests`. Add `clientCertificatePath: ""`,
   `clientKeyPath: ""` and `clientCertificateAuth: false` to each fixture it flags.

**Verify**: `npm run typecheck:tests && npm run build && npm run test` → exit 0.

### Step 6: Frontend tests

- `tests/connection-form.test.ts`: validation messages for one-of-two set,
  relative path, and TLS off. `connectionTargetChanged` is true when the
  certificate path changes.
- `tests/use-connection-form.test.ts`: `enableSsl(false)` clears both paths.
  The picker fills the field, mocked like the SSH picker test (search the
  file for `chooseSshPrivateKey`).
- `tests/ui/connections.spec.ts`: add `choose_client_tls_file` to the native
  mock next to `choose_ssh_private_key` (line 104), returning
  `/tmp/client.crt` then `/tmp/client.key`. Tick "Use SSL", click both
  "Choose…" buttons, and expect both fields filled.

**Verify**: `npm run test` and `npm run test:ui -- connections.spec.ts` → all pass.

### Step 7: README and full gate

In the README TLS paragraph (after the sentence about **Use SSL** that plan
010 rewrote), add:

> A profile can also present a client certificate: choose the certificate and
> its unencrypted PKCS#8 key under **Use SSL**. Both files are read when
> connecting, the key must be readable only by its owner, and neither is
> copied into SonicDB.

**Verify**: `npm run check:all` → exit 0 (WebKit caveat as in plan 010).

## Test plan

- Rust: model validation, fingerprint and decoding tests; `client_identity`
  file-rule tests with `openssl`-generated files; connector build tests.
- Vitest: form validation, target change, clearing on TLS off, picker and
  the certificate-login flag; mock HTTP tests cover authentication headers.
- WebKit: picker buttons fill both fields.
- Live: real PostgreSQL certificate authentication and ClickHouse certificate
  login, including failures for missing/untrusted identities and the
  transport-identity plus password combination.

## Done criteria

- [x] `npm run check:all` exits 0 (or all but WebKit, stated)
- [x] `git status --short src/ipc/generated` clean after commit; this plan's
      generated changes are `ConnectionDraft.ts`, `ConnectionProfile.ts` and
      `commands.ts` (plans 012 and 013 own their additional contracts)
- [x] `grep -rn "client_identity::read" src-tauri/src` → matches in
      `clickhouse_transport.rs` and the four PostgreSQL connect sites
- [x] `grep -n "fs::" src-tauri/src/connections/model.rs` → no new match
      (validation never touches the filesystem)
- [x] Live certificate authentication passes for both engines, including
      missing and untrusted identities and transport identity with password login
- [x] An old profile without the new fields still loads (Step 1 test)
- [x] `plans/README.md` status row updated

## STOP conditions

- Plan 010 is not DONE, or `connector` has a different shape than described.
- `native_tls::Identity::from_pkcs8` fails on macOS for an `openssl`-generated
  PKCS#8 RSA key plus certificate pair. That would mean the platform import
  path differs from what the existing `postgres_tls.rs` tests show.
- Supporting the feature seems to need key contents stored anywhere, or a new
  credential-store slot.
- A generated file other than the three named changes (unless another plan
  is being implemented in parallel and owns it).

## Maintenance notes

- `Identity::from_pkcs8` on macOS imports the key into a temporary keychain
  on each connect. If profiling ever shows connect latency from it, cache the
  parsed identity per `target_key`.
- Follow-ups intentionally deferred: encrypted keys (needs a passphrase in the
  credential store), PKCS#12, and the `sslcert`/`sslkey` URL keys.
- Reviewers: check that no error message contains a path, and that
  `validate()` stays filesystem-free.
