# M2.2 — SSH tunnel

Status: **Delivered**, 2026-09-14. All four tasks are done: the tunnel is configurable from the UI, both engines were driven through a real bastion in the built application, and the latency it costs is measured. One defect the native run found — WebKit correcting typed identity fields — was fixed on 2026-09-15; [the tracker](../tasks/M2.md) records both the defect and the fix, whose behaviour still awaits a native run. M2 itself stays open: M2.3 and M2.4 remain. User authorized `бери M2.2 SSH туннель` on 2026-09-14; the open parameters are settled in this plan rather than during implementation, as they were for [M2.1](M2-schema-explorer.md).

**Goal:** Reach PostgreSQL and ClickHouse that are only routable through a bastion, with a cancellation path that keeps working through the tunnel, and without weakening any credential or verification guarantee M1 delivered.

**Architecture:** An `SshManager` owns one authenticated SSH session per profile, reference-counted across the editor sessions, the metadata connection and the connection test. PostgreSQL is handed a forwarded channel as its stream, so no local port exists. ClickHouse, whose transport is `reqwest`, is served by a loopback forwarder that opens one channel per accepted connection.

**Tech stack:** existing, plus one new dependency — `russh`. This is the first dependency added since M1; its choice and its build cost are recorded below.

**Spec:** accepted [DESIGN](../architecture/DESIGN.md) sections 2, 4, 11 and 12; ADR-001 and ADR-005. Roadmap block [M2](../../ROADMAP.md#m2--real-database-usability), deliverables *SSH tunnel* and *SSH cancellation path*.

## Decisions taken for this block

| Decision | Choice | Why, and what was rejected |
|---|---|---|
| SSH library | `russh` 0.63 with `default-features = false, features = ["ring", "flate2", "rsa"]` | Pure Rust on tokio: a forwarded channel is an `AsyncRead + AsyncWrite` stream, which `tokio_postgres::Config::connect_raw` already accepts, so PostgreSQL needs no new transport. Keepalive and known-hosts parsing ship with it. The `ring` backend was chosen over the default `aws-lc-rs` because the latter needs a C/cmake toolchain the build does not otherwise require. Rejected: `ssh2`/libssh2 — a C dependency with a blocking API that would need a thread per connection and does not fit `connect_raw`; shelling out to `ssh -L` — a child process holding credentials, with no error surface and no bound this application can enforce |
| RSA support | Keep the `rsa` feature, which currently pulls `rsa 0.10.0-rc` | RSA bastion host keys and RSA user keys are ordinary in the environments M2 targets, and a host key we cannot verify is a connection we must refuse. The release-candidate transitive is recorded here deliberately so it is a known cost, not a surprise; it is pinned by `Cargo.lock` and revisited when `rsa` releases |
| Forwarding shape | PostgreSQL consumes a direct SSH channel. ClickHouse uses an authenticated SOCKS5h listener on an ephemeral `127.0.0.1` port; each authenticated connection opens a channel to the one configured database target | `reqwest.resolve()` cannot redirect IP literals and its address port is overridden by an explicit URL port. SOCKS5h preserves the original URL, SNI, certificate identity and Host for DNS and IP targets, resolves private DNS on the bastion, and adds no dependency (`reqwest`'s existing `socks` feature). Environment/external proxies and redirects remain disabled. Random per-listener credentials and exact target validation prevent unrelated local processes from using the listener; it is capped at 64 workers |
| Session sharing | One SSH session per profile, reference-counted. Editor sessions, the metadata connection and the connection test each open their own channel on it | A bastion sees one login per profile instead of one per tab, and reusing the session avoids repeating key decryption and authentication. Passphrases are resolved through the existing serialized credential boundary when a consumer connects. Rejected: a session per database connection — repeated logins, repeated Keychain reads, and bastion rate limits; one process-wide session — profiles may use different bastions and identities |
| Session lifetime | Closed when the last consumer drops it and a 5-minute idle window passes, found by the existing 30-second sweep; also on profile edit, delete, explicit disconnect and application close | Matches the metadata connection bounds delivered in M2.1, for the same reason: a bastion session left open is production connection use nobody asked for |
| Cancellation path | PostgreSQL `CancelRequest` opens a **second** direct-tcpip channel on the same session, never the query's channel, and keeps the existing rule of waiting for the server's EOF before fencing the main connection | DESIGN section 12 requires an independent path, and a channel is independent within one session without paying for a login while a query is running. ClickHouse `KILL QUERY` is already a separate HTTP request, which the forwarder serves as a new channel. Rejected: a second SSH session for cancellation — a login at the worst possible moment, with its own failure modes |
| Host key policy | Strict check against `~/.ssh/known_hosts`, OpenSSH format including hashed entries. An unknown or changed key refuses the connection; the message names the server's fingerprint and how to add it | DESIGN section 11 forbids silently disabling verification, and that rule is about the bastion as much as about TLS: accepting an unknown key is how a tunnel is intercepted. Rejected: trust on first use — it needs trust storage and a modal this block does not have; accept-any — it would make every other guarantee here decorative |
| Authentication | Private key file at a user-chosen path, with an optional passphrase. The key is read at connect time and never copied into the profile store | DESIGN section 12 lists exactly bastion host, private key and passphrase. Rejected: password authentication — commonly disabled on bastions and it would put a second password in the form; `ssh-agent` — worth having on macOS, but it is its own protocol and belongs in a later slice once the tunnel itself is proven |
| Secret storage | The passphrase gets its own Keychain entry behind a new `ssh_credential_ref` column; `profiles.sqlite3` moves to `user_version = 2` | One column cannot hold two independent secrets, and deleting a profile must remove both. Rejected: packing both secrets into one Keychain entry — a JSON blob is opaque to the OS credential facility, and reading the passphrase would then require reading the database password too |
| Target identity | The SSH host, port, username and key path join `same_target` and the metadata cache fingerprint | `db.internal:5432` through one bastion and through another can be two different servers, so a cached tree must not cross that change. And a saved database password kept across a bastion change would be sent to a host the user never authorized for it |
| Timeouts | SSH connect, authentication and the first channel open share the profile's existing connect timeout as one budget. Keepalive every 30 seconds, session dropped after 3 unanswered | The user configured one connect timeout; a tunnel that spent it twice would silently double the wait they chose. Rejected: a separate SSH timeout field — another number to tune with nothing observable behind it |
| Reconnect | A dead session is never re-established underneath a live database connection. Database sessions die with it and report lost session state in the existing wording; the next connect builds a fresh tunnel | A rebuilt tunnel yields a new TCP connection, not the old server-side session. DESIGN lists reconnect, and this is the only honest form of it: hiding the loss would hide a lost transaction. Rejected: transparent reconnect |
| UI scope | The connection form grows one optional SSH section — enable, host, port, username, key path, passphrase — and the existing Test button covers the tunnel. No tunnel status indicator | Status indicators are M2.4's deliverable and would be built twice if anticipated here |

## Global constraints

- macOS stays the validated platform. Nothing here may weaken the M1 credential, TLS, session or cancellation guarantees, and every existing test keeps passing unchanged.
- TLS is terminated against the database's real hostname in both engines. A tunnel changes the route, never who is verified.
- No secret is logged, serialized into a profile, or placed in a URL. The passphrase follows the existing `PasswordChange` discipline: it enters Rust through a dedicated type with no `Debug` or `Serialize`.
- The private key file is read, never written, never copied, and its path alone is persisted. A key that is world-readable is refused, matching what OpenSSH itself does.
- A profile without SSH takes exactly the code path it takes today. The tunnel is opt-in per profile and adds no work to a direct connection.
- Errors stay safe strings. A bastion's banner, a server key blob and a driver error must not reach the frontend verbatim.
- The metadata connection and the connection test tunnel exactly as editor sessions do. A tree that loads only because it bypassed the bastion would be a false pass of the M2 exit criterion.
- Query history, JSON export, status indicators and the idle-in-transaction timer stay in later M2 blocks.

## Shared IPC contract

```typescript
interface SshSettings {
  host: string;            // validated like the database host: no scheme, port or path
  port: number;            // 1..65535, default 22
  username: string;
  privateKeyPath: string;  // absolute path, read at connect time, never copied
}
interface ConnectionDraft {
  /* unchanged fields */
  ssh: SshSettings | null; // absent in profiles stored before this block; treated as null
}
interface ConnectionProfile extends ConnectionDraft {
  hasPassword: boolean;
  hasSshPassphrase: boolean; // derived from the separate Keychain reference
}
// save_connection({draft, password, sshPassphrase}) and
// test_connection({draft, password, sshPassphrase}) take a second
// PasswordChange-shaped argument: keep | replace | forget.
// Omitted sshPassphrase defaults to keep for existing direct-connection callers.
// Errors reject with a safe user-readable string; no banner, key blob or driver text.
```

`ssh: null` is the direct connection delivered in M1. `ConnectionDraft` keeps `deny_unknown_fields`, so the new field is `#[serde(default)]` and profiles stored before this block decode unchanged.

## Task 1: SSH session, forwarding, and PostgreSQL through the tunnel

Files: `src-tauri/Cargo.toml`, `src-tauri/src/ssh/{mod,model,session,forward}.rs`, `src-tauri/src/connections/model.rs`, `src-tauri/src/queries/postgres.rs`, `src-tauri/src/lib.rs`, `scripts/test-connections-live.sh`.

- [x] Extend the live harness with an OpenSSH bastion container and move PostgreSQL and ClickHouse onto a docker network that publishes **no** port to the host, so the only route to them is the bastion. Without that, nothing below is evidence.
- [x] Write failing tests for `SshSettings` validation: host rules identical to the database host, port range, an absolute key path, a key file with group or world permissions refused, and a draft that enables SSH with nothing filled in.
- [x] Write failing tests for host key policy: an unknown key is refused, a mismatched key is refused, a hashed `known_hosts` entry matches, and a missing file is a refusal rather than an accept.
- [x] Implement the session: connect, verify the host key, authenticate with key and optional passphrase, keepalive at 30 seconds with 3 unanswered, and the whole opening bounded by the profile's connect timeout.
- [x] Implement `SshManager`: one session per profile, reference-counted, the 5-minute idle close on the existing sweep, and close on profile edit, delete, disconnect and application close.
- [x] Route `PostgresSession::connect` through a forwarded channel when the profile has SSH, keeping TLS verification against the database hostname, and open a second channel for `CancelRequest`.
- [x] Run the Rust suite; exercise PostgreSQL through the bastion live, including a cancelled long query and a timeout, and assert the session stays reusable afterwards.

## Task 2: ClickHouse, metadata and the connection test through the tunnel

Files: `src-tauri/src/ssh/forward.rs`, `src-tauri/src/queries/clickhouse.rs`, `src-tauri/src/metadata/{mod,cache}.rs`, `src-tauri/src/connections/{model,store,probe,credentials}.rs`.

- [x] Write failing tests for the loopback forwarder: it binds `127.0.0.1` only, it opens one channel per accepted connection, a non-loopback peer is refused, and the listener closes with its session.
- [x] Implement the authenticated fixed-target SOCKS5h forwarder and route the ClickHouse client through it, preserving SNI, `Host`, CA verification and refusal of redirects/external proxies.
- [x] Verify `KILL QUERY` reaches the server on its own channel while a query occupies another, which is the ClickHouse half of the cancellation path.
- [x] Migrate `profiles.sqlite3` to `user_version = 2` with `ssh_credential_ref`, and write the failing test first: an existing profile survives the migration, and deleting a profile removes both Keychain entries.
- [x] Add the SSH target to `same_target` and to the metadata cache fingerprint, with a test that a changed bastion discards the cached tree and refuses to keep a saved password.
- [x] Route the metadata connection and `test_connection` through the same manager, and report a bastion failure distinguishably from a database failure.

## Task 3: Connection form

Files: `src/connections/types.ts`, `src/components/ConnectionForm.vue`, `tests/connection-form.test.ts`, `tests/ui/`.

- [x] Add failing tests: enabling SSH reveals and requires its fields, a saved profile shows the passphrase as kept rather than blank, disabling SSH offers to forget the passphrase, and Test reports which hop failed.
- [x] Implement the section in the existing visual language, with a native file picker for the key path and the existing Keep/Replace/Forget affordance for the passphrase. The picker is an `NSOpenPanel` behind a `choose_ssh_private_key` command, on the AppKit binding the CSV export already uses: a web file input reports a name, never a path.
- [x] Keep the form usable at the existing minimum width and leave every direct-connection path byte-identical in behavior.
- [x] Verify with unit tests, WebKit tests at the IPC boundary, TypeScript and the production build.

## Task 4: Review, verification and tracking

- [x] Review for secret leakage, for a session or listener left behind on every failure path, and for any place a tunnel weakens TLS verification. Self-review by the implementing session, recorded with its own caveat in [the tracker](../tasks/M2.md).
- [x] Run `npm run check:all`, Clippy with warnings denied, both formatters and the desktop build.
- [x] Exercise both engines natively through the bastion: browse the tree, run a query, cancel one, and confirm the tunnel closes when the profile is disconnected. Driven by hand through the built application, with the socket evidence and the one defect it found recorded in [the tracker](../tasks/M2.md).
- [x] Measure and record connect latency added by the tunnel and query latency through it against the direct numbers, in `docs/benchmarks/`. See [the SSH latency reference](../benchmarks/2026-09-14-m2-ssh.md).
- [x] Update `ROADMAP.md`, `docs/architecture/ROADMAP.md`, `docs/tasks/M2.md` and `README.md`. M2 stays open: M2.3 and M2.4 remain.

## Sources to check during implementation

- [russh client API](https://docs.rs/russh/latest/russh/client/index.html)
- [RFC 4254 section 7 — TCP/IP forwarding](https://www.rfc-editor.org/rfc/rfc4254#section-7)
- [PostgreSQL protocol — CancelRequest](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS)
- [reqwest proxy configuration](https://docs.rs/reqwest/latest/reqwest/struct.Proxy.html)
- [SOCKS5 protocol](https://www.rfc-editor.org/rfc/rfc1928)
- [OpenSSH known_hosts format](https://man.openbsd.org/sshd.8#SSH_KNOWN_HOSTS_FILE_FORMAT)
