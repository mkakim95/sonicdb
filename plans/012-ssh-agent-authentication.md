# Plan 012: Log in to an SSH bastion through ssh-agent

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 3425db4..HEAD -- src-tauri/src/ssh/ src-tauri/src/connections/model.rs src-tauri/src/connections/store.rs src/connections/ src/components/ConnectionForm.vue README.md docs/architecture/DESIGN.md`.
> Plans 010 and 011 change `model.rs`, `src/connections/` and
> `ConnectionForm.vue` in other places (TLS). That is expected. Compare only
> the SSH excerpts below against the live code. A mismatch in them is a STOP
> condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (authentication path of every tunnelled connection)
- **Depends on**: none logically. Run after plans 010 and 011, because all
  three edit `ConnectionForm.vue`, `form.ts`, `useConnectionForm.ts` and
  `model.rs`.
- **Category**: direction
- **Planned at**: commit `3425db4`, 2026-10-25

## Why this matters

The README lists it as a known limit: "There is no `ssh-agent` support."
(`README.md:201`). On macOS, many developers never keep a bare private key
file. Their keys live in the system agent (loaded with
`ssh-add --apple-use-keychain`), or in an agent that holds keys in hardware
or a password manager (1Password, Secretive, a YubiKey through
`yubikey-agent`). Those users cannot use SonicDB's tunnel without exporting a
key to disk, which defeats the point of the agent. After this plan, a profile
can choose **SSH agent** as its bastion login. SonicDB asks the agent for its
keys and lets the agent sign, so no key or passphrase is ever read or stored.
An optional socket path covers agents that do not use `SSH_AUTH_SOCK`.

## Current state

Backend:

- `src-tauri/src/ssh/model.rs:6-15` — the method enum, serialized camelCase
  (`"privateKey"`, `"password"`):

  ```rust
  pub enum SshAuth {
      #[default]
      PrivateKey,
      Password,
  }
  ```

  Lines 20-36: `SshSettings { host, port, username, auth, private_key_path }`
  with `deny_unknown_fields`; `auth` and `private_key_path` carry
  `#[serde(default)]` so older profiles still load. Lines 39-64: `validate()`
  requires an absolute key path for `PrivateKey` and refuses a key path for
  `Password` ("A password login does not use a private key.").
  `uses_password()` is at line 66. The tests at lines 120-253 are the pattern
  for new validation tests.
- `src-tauri/src/ssh/session.rs:148-252` — `SshSession::connect(settings,
  secret, known_hosts, budget)`. It decides the method twice, with
  `match settings.auth` at lines 155-170 (read the key) and 173-183 (require a
  password), then authenticates at lines 218-239:

  ```rust
  let authenticated = match (key, password) {
      (Some(key), _) => {
          let hash = handle.best_supported_rsa_hash().await.map_err(|_| refused())?.flatten();
          handle.authenticate_publickey(&settings.username,
              russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await
              .map_err(|_| attempt("publickey"))?
      }
      (None, Some(password)) => handle.authenticate_password(&settings.username, password)
          .await.map_err(|_| attempt("password"))?,
      // validate() has already settled which of the two this is.
      (None, None) => return Err(refused()),
  };
  if !authenticated.success() {
      return Err(refusal(settings, &offered_methods(&authenticated)));
  }
  ```

  `refusal()` (lines 111-136) words the failure by method (`"password"` or
  `"publickey"`). Its tests are in `mod refusal_tests` (line 285).
- `src-tauri/src/ssh/mod.rs:104-150` — `SshManager::session()` reuses a
  session while `session.settings() == settings`, otherwise it calls
  `SshSession::connect`. No change is needed there, because `SshSettings`
  equality includes every field.
- `src-tauri/src/connections/model.rs:126-140` — `target_key()` names the SSH
  route; the method part is
  `if ssh.uses_password() { "password" } else { "privateKey" }`.
- `src-tauri/src/connections/store.rs:23-66` — `CredentialPlan::prepare`.
  `PasswordChange::Replace` for the SSH secret is accepted whenever SSH is on.
  `check_same_ssh_identity` (line 432) refuses to keep a secret when
  `draft.ssh != old.draft.ssh`.
- `src-tauri/src/ssh/live_tests.rs:11-31` — `settings()` and
  `password_settings()` build settings for the live bastion from the
  `SONICDB_TEST_SSH_*` variables that `scripts/test-connections-live.sh`
  exports (`SONICDB_TEST_SSH_KEY` is the bastion user's private key path).
  Both literals must gain the new field.

Locked library API (russh 0.63.3, `Cargo.lock`; no new feature flag is
needed, because the agent client is compiled on every Unix target):

- `russh::keys::agent::client::AgentClient::connect_env().await` reads
  `SSH_AUTH_SOCK`. `AgentClient::connect_uds(path).await` connects to a given
  socket. Both return `AgentClient<tokio::net::UnixStream>`.
- `agent.request_identities().await -> Result<Vec<AgentIdentity>, _>`;
  `identity.public_key() -> Cow<'_, PublicKey>`; `identity.comment()`.
- `handle.authenticate_publickey_with(user, key: ssh_key::PublicKey,
  hash_alg: Option<HashAlg>, signer: &mut AgentClient<_>) -> Result<AuthResult, AgentAuthError>`.
  The hash algorithm only affects RSA keys (`key.algorithm().with_hash_alg(hash_alg)`),
  so passing the value from `best_supported_rsa_hash()` for every key is safe.
- `/usr/bin/ssh-agent` and `/usr/bin/ssh-add` exist on macOS and are used
  only by the live test.

Frontend:

- `src/connections/types.ts:4` — `export type SshAuth = "privateKey" | "password";`
  and `SshSettings` at lines 6-14.
- `src/connections/form.ts`:
  - lines 155-174 `connectionSshTargetChanged()` compares host, port,
    username, auth and `privateKeyPath`.
  - lines 209-230: validation. **Trap:** the `else` branch treats every
    non-key method as a password login:

    ```ts
    if (draft.ssh.auth === "privateKey") { /* key path checks */ }
    else if (!original?.hasSshPassphrase && sshPassphraseMode !== "replace") {
      return "Enter the SSH password";
    }
    ```

    An agent login must not reach it.
  - around line 282, the request builder. **Trap:**
    `privateKeyPath: draft.ssh.auth === "password" ? "" : draft.ssh.privateKeyPath.trim()`
    would send a key path with an agent login, which Rust will refuse.
- `src/connections/useConnectionForm.ts`:
  - lines 73-76: `sshAuth`, `sshUsesPassword`.
  - lines 272-286: `changeSshAuth(auth)` puts the key path aside when
    switching **to** `"password"` and gives it back otherwise.
  - lines 115-130: secret label and placeholder.
- `src/components/ConnectionForm.vue:401-468` — the Authentication select (two
  options), the key path row (`v-if="!sshUsesPassword"`) and the secret row
  (no condition).

Docs: `docs/architecture/DESIGN.md` section 12 lists the SSH capabilities and
says a profile logs in one way at a time, and that changing the method
invalidates the stored SSH credential. The agent method follows both rules.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Rust tests (SSH) | `cargo test --manifest-path src-tauri/Cargo.toml --locked ssh::` | all pass |
| All Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass |
| Regenerate IPC | `cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs` | exit 0 |
| IPC drift check | `node scripts/check.mjs --ipc` | exit 0 after committing |
| Frontend | `npm run test`, `npm run typecheck:tests`, `npm run build`, `npm run format:check` | exit 0 |
| Rust lint | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| WebKit | `npm run test:ui -- connections.spec.ts` | all pass |
| Live bastion (Docker Desktop running) | `bash scripts/test-connections-live.sh --server live_ssh` | all pass |

Every `cargo test` rewrites `src/ipc/generated/`; follow it with
`node scripts/generate-ipc.mjs`. Expected generated changes: `SshAuth.ts`
and `SshSettings.ts` only.

## Scope

**In scope**:

- `src-tauri/src/ssh/model.rs`, `src-tauri/src/ssh/session.rs`, `src-tauri/src/ssh/live_tests.rs`
- `src-tauri/src/connections/model.rs` (`target_key` SSH route only)
- `src-tauri/src/connections/store.rs` (`CredentialPlan::prepare` only)
- Any other Rust file that builds an `SshSettings` literal and stops compiling.
  Only add `agent_socket_path: String::new()`.
- `src/ipc/generated/SshAuth.ts`, `src/ipc/generated/SshSettings.ts` (regenerated)
- `src/connections/types.ts`, `form.ts`, `useConnectionForm.ts`
- `src/components/ConnectionForm.vue` (SSH block only)
- `tests/connection-form.test.ts`, `tests/use-connection-form.test.ts`, `tests/ui/connections.spec.ts`,
  plus fixtures `npm run typecheck:tests` flags for the new required field
- `README.md` (SSH tunnel section), `docs/architecture/DESIGN.md` (section 12 list)
- `plans/README.md`

**Out of scope**:

- Reading `~/.ssh/config` (`IdentityAgent`, `IdentityFile`, `ProxyJump`).
  The optional socket field covers `IdentityAgent`. A config parser is a
  separate decision.
- Choosing one agent key (OpenSSH `IdentitiesOnly`). See Maintenance notes.
- Agent forwarding to the bastion. Never enable it.
- `keyboard-interactive`, certificates as host keys, the known-hosts logic.

## Git workflow

- Branch: `advisor/012-ssh-agent`
- Conventional commits with a `Validation:` paragraph, as in `git log`.
- Do NOT push or open a PR unless instructed.

## Steps

### Step 1: Model

In `ssh/model.rs`:

1. Add `Agent` to `SshAuth`, with a doc comment: "Keys held by an ssh-agent,
   which signs the login. Nothing secret is read or stored." It serializes as
   `"agent"`.
2. Add to `SshSettings`, after `private_key_path`:

   ```rust
   /// The agent's socket for an agent login, empty for `SSH_AUTH_SOCK`.
   /// Agents such as 1Password or Secretive listen on their own socket, which
   /// macOS does not export to applications started from the Dock.
   #[serde(default)]
   pub agent_socket_path: String,
   ```

3. `validate()`: add an `SshAuth::Agent` arm. The key path must be empty
   (`"An agent login does not use a private key file."`). The socket path is
   empty, or passes `validate_identity("SSH agent socket", …, 4096)` and is
   absolute (`"Enter the agent socket by its full path."`). In the
   `PrivateKey` and `Password` arms, refuse a non-empty `agent_socket_path`
   (`"Only an agent login uses an agent socket."`). This mirrors the existing
   rule that a method carries only its own fields.
4. Add `agent_socket_path: String::new()` to `example()` and to every
   `SshSettings` literal the compiler flags (`ssh/live_tests.rs`,
   `ssh/session.rs` tests, `connections/store.rs` tests, others).
5. Tests: `"agent"` round-trips; an old JSON without `agentSocketPath`
   decodes with it empty; an agent login with a key path is refused; a
   relative socket is refused; a key login with a socket is refused; changing
   `PrivateKey` to `Agent` makes the settings unequal (the
   `changing_the_method_changes_the_identity_the_secret_belongs_to` pattern).

In `connections/model.rs::target_key`, replace the method expression with a
`match ssh.auth`: `Password => "password".to_string()`,
`PrivateKey => "privateKey".to_string()`,
`Agent => format!("agent|{}", part(&ssh.agent_socket_path))`. The first two
strings are unchanged, so existing cache keys stay valid. Add a test that an
agent route's key differs from a key route's key, and that the key login's
key equals the value from before the change.

In `connections/store.rs::CredentialPlan::prepare`, in the
`PasswordChange::Replace` arm for the SSH secret, refuse when
`draft.ssh.as_ref().is_some_and(|ssh| ssh.auth == SshAuth::Agent)` with
`"An SSH agent login does not use a saved SSH credential."`. Add a store test
next to the existing SSH credential tests (search the file for
`ssh_passphrase`).

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked ssh::` and
`cargo test --manifest-path src-tauri/Cargo.toml --locked connections::`
→ all pass. Run the filters separately. Then `node scripts/generate-ipc.mjs`.

### Step 2: Authenticate through the agent

In `ssh/session.rs::connect`:

1. Make the agent arm of both existing `match settings.auth` blocks yield
   `None` (no key file, no password).
2. **Before** `russh::client::connect`, when `settings.auth == SshAuth::Agent`,
   connect to the agent, so that a missing agent fails fast without touching
   the network:

   ```rust
   let agent = if settings.auth == SshAuth::Agent {
       let connected = if settings.agent_socket_path.is_empty() {
           russh::keys::agent::client::AgentClient::connect_env().await
       } else {
           russh::keys::agent::client::AgentClient::connect_uds(&settings.agent_socket_path).await
       };
       // Like the key path, the socket is never repeated back.
       Some(connected.map_err(|_| "No SSH agent could be reached. Start one, or enter its socket path.".to_string())?)
   } else { None };
   ```

3. Restructure the authentication `match` on `settings.auth` (not on
   `(key, password)`). Keep the `PrivateKey` and `Password` arms
   byte-for-byte equivalent to today. Add the `Agent` arm:
   - `let identities = agent.request_identities().await.map_err(|_| "The SSH agent did not list its keys.")?;`
   - If empty → `Err("The SSH agent has no keys. Add one with ssh-add and try again.")`.
   - `let hash = handle.best_supported_rsa_hash().await.map_err(|_| refused())?.flatten();`
   - For each identity, in the agent's order:
     `let result = handle.authenticate_publickey_with(&settings.username, identity.public_key().into_owned(), hash, &mut agent).await.map_err(|_| attempt("publickey"))?;`
     and return it as soon as `result.success()`. Otherwise keep the last
     result and try the next key.
   - After the loop, the last failed `AuthResult` goes to the existing
     `if !authenticated.success()` check.
4. In `refusal()`, use `"publickey"` as `tried` for the agent too (match on
   `settings.auth`). When the method is offered but failed, the agent wording
   is `"The SSH host {} refused every key the SSH agent offered for user {}."`.
   Add a case to `mod refusal_tests`.
5. Unit test, no network needed: `SshSession::connect` with
   `auth: Agent` and `agent_socket_path: "/var/empty/sonicdb-no-agent.sock"`
   returns the "No SSH agent could be reached" error, and the error does not
   contain `/var/empty`.

If `authenticate_publickey_with` has a different signature than described,
adapt the call to the compiler. If it needs anything beyond the agent client
and a public key (for example a private key), STOP.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked ssh::` → all pass.

### Step 3: Live test with a real agent

In `ssh/live_tests.rs`, add `live_ssh_agent_login_signs_with_the_agent_key`,
gated like its neighbours (`#[ignore = "…"]`, using `env()`):

1. Create a `tempfile::tempdir()`. Start
   `std::process::Command::new("ssh-agent").args(["-D", "-a"]).arg(dir.join("agent.sock"))`
   as a child process. Wait up to 5 s for the socket file to exist.
2. Run `ssh-add <SONICDB_TEST_SSH_KEY>` with the `SSH_AUTH_SOCK` environment
   variable set to the socket, and assert success.
3. Build `settings()` with `auth: Agent`, `private_key_path: ""`,
   `agent_socket_path: <socket>`, and assert `SshSession::connect` succeeds
   and `open()` reaches the live PostgreSQL. Follow the existing session
   tests in the same file for host and port.
4. Start a second, empty agent the same way and assert the
   "has no keys" error.
5. Kill both children at the end, also on failure: use a guard struct with
   `Drop`.

**Verify**: if Docker Desktop is running,
`bash scripts/test-connections-live.sh --server live_ssh` → all pass,
including the new test. If Docker is not available, say so in the commit's
Validation paragraph. Do not claim the live test passed.

### Step 4: Regenerate the IPC types

`cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings && node scripts/generate-ipc.mjs`.

**Verify**: `git status --short src/ipc/generated` → exactly `SshAuth.ts`
and `SshSettings.ts` modified.

### Step 5: Frontend

1. `types.ts`: `export type SshAuth = "privateKey" | "password" | "agent";`.
   Add `agentSocketPath: string;` to `SshSettings` with a one-line comment.
2. `form.ts`:
   - `connectionSshTargetChanged`: also compare `agentSocketPath`
     (`?? ""` on both sides for older profiles).
   - Validation: make the password branch explicit,
     `else if (draft.ssh.auth === "password" && …)`. Add an agent branch: a
     non-empty socket must start with `/`
     (`"Enter the SSH agent socket by its full path"`).
   - Request builder: `privateKeyPath: draft.ssh.auth === "privateKey" ? draft.ssh.privateKeyPath.trim() : ""`
     and `agentSocketPath: draft.ssh.auth === "agent" ? (draft.ssh.agentSocketPath ?? "").trim() : ""`.
     For an agent login, send the SSH secret as `{ action: "forget" }`
     whatever the form holds. Switching to the agent drops a saved key
     passphrase or password, as DESIGN section 12 requires.
   - Wherever a new SSH settings object is created (search for
     `privateKeyPath: ""`), add `agentSocketPath: ""`.
3. `useConnectionForm.ts`: make `sshPassphraseMode` return `"forget"` for
   `sshAuth === "agent"` **before validation**, not just in the request builder.
   This bypasses the existing changed-identity check that otherwise demands
   re-entering the saved secret while the input is hidden. Keep the existing
   saved secret untouched until a successful save. In `changeSshAuth`, put the key path aside when
   switching to any method other than `"privateKey"` (`auth !== "privateKey"`),
   and give it back when switching to `"privateKey"`. Compare only each method
   's active key/socket fields when checking credential identity, so returning
   to the original method does not require an unchanged secret again.
4. `ConnectionForm.vue`:
   - Add `<option value="agent">SSH agent</option>` to the Authentication
     select, and widen the cast to `'password' | 'privateKey' | 'agent'`.
   - Key path row: `v-if="sshAuth === 'privateKey'"`.
   - Secret row and its "Enter the … again" help: `v-if="sshAuth !== 'agent'"`.
   - New row, `v-if="sshAuth === 'agent'"`: a text input labelled
     "Agent socket" (`name="ssh-agent-socket"`), bound to
     `draft.ssh!.agentSocketPath`, with placeholder
     `"Leave empty to use SSH_AUTH_SOCK"`, then a help line:
     `"SonicDB asks the agent to sign the login. No key or passphrase is read or saved."`
     Destructure `sshAuth` from the composable if the template does not
     already have it.
5. `npm run typecheck:tests`, then add `agentSocketPath: ""` to every SSH
   fixture it flags.

**Verify**: `npm run typecheck:tests && npm run build && npm run test` → exit 0.

### Step 6: Frontend tests

- `tests/connection-form.test.ts`: an agent login with no saved secret
  validates (the password branch must not fire); a relative socket is
  refused; the built request has `privateKeyPath: ""`, the trimmed socket
  and `sshPassphrase: { action: "forget" }`; `connectionSshTargetChanged` is
  true when only the socket changes.
- `tests/use-connection-form.test.ts`: switching key → agent → key restores
  the key path. Start with existing password and key profiles containing a
  saved SSH secret, switch each to Agent, and verify validation succeeds and
  save sends `forget`. Cancelling does not delete the existing credential.
- `tests/ui/connections.spec.ts`: enable SSH, choose "SSH agent", and expect
  the key path and secret fields hidden and "Agent socket" visible. Save and
  assert that the mocked `save_connection` received `auth: "agent"`. Add
  a regression that edits an existing profile with a saved SSH password,
  switches to Agent and saves without requesting a hidden credential. Copy
  the pattern of the existing SSH password test in that file (search for
  `"password"` near `changeSshAuth` or the Authentication select).

**Verify**: `npm run test` and `npm run test:ui -- connections.spec.ts` → all pass.

### Step 7: Docs and full gate

- `README.md:201`: replace "There is no `ssh-agent` support." with a
  sentence describing the agent login: "An agent login asks ssh-agent, or
  the agent at a socket you enter, to sign. SonicDB tries the agent's keys in
  order, and stores no key or passphrase." In the paragraph at line 191
  ("logs in either by password or by private key"), add the agent.
- `docs/architecture/DESIGN.md` section 12, "Expected capabilities": add
  `- ssh-agent (system socket or an explicit one);`.

**Verify**: `grep -n "There is no \`ssh-agent\` support" README.md` → no
match. `npm run check:all` → exit 0 (WebKit caveat: if WebKit cannot run,
say so).

## Test plan

- Rust unit: model validation and round-trip, fingerprint, credential-plan
  refusal, refusal wording, unreachable agent.
- Rust live: a real `ssh-agent` with the bastion's key, and an empty agent.
- Vitest and WebKit: form validation, request shape, field visibility, save.

## Done criteria

- [x] `npm run check:all` exits 0 (or all but WebKit, stated)
- [x] `cargo test … ssh::` includes the new unit tests, all passing
- [x] Live test passed, or its absence is stated in the Validation paragraph
- [x] `git status --short src/ipc/generated` clean after commit; only
      `SshAuth.ts` and `SshSettings.ts` changed in this plan
- [x] `grep -n '"agent"' src/connections/types.ts` → one match
- [x] `plans/README.md` status row updated

## STOP conditions

- `AgentClient`, `request_identities` or `authenticate_publickey_with` is
  missing from russh 0.63.3, or needs a crate feature that `Cargo.toml` does
  not enable.
- Any existing SSH live or unit test changes behaviour (key and password
  logins must be untouched).
- A generated file other than the two named changes (unless another plan
  implemented in the same batch owns it).
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- An agent with many keys can exceed the server's `MaxAuthTries` (OpenSSH
  default 6) before the right key is tried, and the bastion then disconnects.
  The fix, deferred here, is an optional "use this public key" field that
  filters the agent's identities, like OpenSSH `IdentitiesOnly`. Add it if
  users report "Too many authentication failures".
- Agent-held SSH user certificates are not supported by this public-key login
  path; retaining certificate metadata needs a separate authentication mode.
- Never enable agent forwarding: the bastion would gain the user's keys.
- Reviewers: check that switching a saved key or password profile to the
  agent removes the stored SSH secret (`forget`), and that the agent socket
  path never appears in an error message.
