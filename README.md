# SonicDB

A focused desktop SQL workbench for PostgreSQL and ClickHouse.

**Current delivery: M0 editor, the M1.1–M1.4 query workbench, and all four M2 blocks — the schema explorer, the SSH tunnel, query history with JSON export, and the status indicators.** CodeMirror SQL tabs, resizable panels, a dark workbench, PostgreSQL/ClickHouse profile management and real connection tests. Profiles persist locally and passwords use macOS Keychain. Per-tab PostgreSQL/ClickHouse sessions execute SQL with timeouts, cancellation and exact bounded results held in Rust. The virtualized grid, exact-value inspector, database messages and native CSV export are available. Objects are browsed lazily from the sidebar and searched on the server. A profile can reach a database that is only routable through a bastion, over SSH. Every submission is recorded in a durable per-connection history that can be searched, recalled into a new tab and cleared, and a retained result set exports as CSV or JSON. Each connection in the sidebar shows whether it holds a live session and what that session is doing, the header aggregates them, and a PostgreSQL transaction left open shows its age and warns once the session has been idle inside it past a configurable threshold. SQL tabs and Open Data page settings persist locally between launches.

## Progress

- [Roadmap and stage status](ROADMAP.md)
- [M0 tasks and verification evidence](docs/tasks/M0.md)
- [M1 progress and verification evidence](docs/tasks/M1.md)
- [M1.1 connection implementation plan](docs/plans/M1-connections.md)
- [M1.2 query sessions implementation plan](docs/plans/M1-query-sessions.md)
- [M1.3 typed results implementation plan](docs/plans/M1-typed-results.md)
- [M1.4 result UI implementation plan](docs/plans/M1-result-ui.md)
- [M2 progress and verification evidence](docs/tasks/M2.md)
- [M2.1 schema explorer implementation plan](docs/plans/M2-schema-explorer.md)
- [M2.2 SSH tunnel implementation plan](docs/plans/M2-ssh-tunnel.md)
- [M2.3 query history and JSON export implementation plan](docs/plans/M2-history-export.md)
- [M2.4 status indicators implementation plan](docs/plans/M2-status-indicators.md)
- [Exact result mappings and bounded IPC](docs/architecture/M1-result-mappings.md)
- [Architecture decisions](docs/architecture/README.md)
- [M0 implementation plan](docs/plans/M0.md)
- [Benchmark method](docs/benchmarks/README.md)
- [macOS measurements and outstanding limits](docs/benchmarks/2026-09-11-macos.md)
- [M2.1 metadata on large schemas](docs/benchmarks/2026-09-14-m2-metadata.md)
- [M2.2 what the SSH tunnel costs](docs/benchmarks/2026-09-14-m2-ssh.md)

A task is complete only after its acceptance checks pass. macOS is the only validated platform: M0 was narrowed to macOS on 2026-09-11, and a Windows build should be treated as unvalidated.

## SSH tunnel (M2.2)

A profile can reach a database that is only routable through a bastion. The SSH section of the connection form takes the bastion's host, port, user and private key — chosen through a native panel or typed as a full path — plus an optional key passphrase, which gets its own Keychain entry beside the database password.

One authenticated session is opened per profile and shared by everything that profile does: the editor tabs, the object browser and Test Connection each open their own channel on it, so a bastion sees one login rather than one per tab. PostgreSQL consumes a forwarded channel as its stream, so no local port exists for another process to reach; ClickHouse, whose transport is HTTP, is served by an authenticated loopback SOCKS5h listener locked to that one target. Cancelling a query opens a second channel on the same session, never a second login and never the channel the query is using.

The route changes; who is verified does not. TLS still terminates against the database's own hostname on both engines, and the bastion's host key is checked against `~/.ssh/known_hosts`, including hashed entries, with no trust-on-first-use: an unknown or changed key refuses the connection and names the fingerprint. A key file readable by anyone but its owner is refused, as OpenSSH does, and only its path is ever stored. The SSH target joins the connection's identity, so moving a profile to another bastion requires an explicit decision about the saved password and discards the cached tree.

A session closes when its last consumer drops it and five idle minutes pass, and on profile edit, delete, disconnect and application close. A dead session is never re-established underneath a live connection: the connections on it fail and report lost session state, and the next connect builds a fresh tunnel.

What it costs is measured in [the SSH latency reference](docs/benchmarks/2026-09-14-m2-ssh.md): the bastion login is about 45 ms and a profile pays it once, after which a tunnelled connection is indistinguishable from a direct one, and per query the tunnel adds nothing measurable on loopback. Known limits: authentication is by key only, with no `ssh-agent` support, and the tunnel has no indicator of its own — a tunnelled session shows the same connection state as a direct one, because its health is only observable through the session it carries and "the bastion is up but the database is not" asks for the same reconnect either way.

## Language

English is the language for all product UI text, accessibility labels, documentation, code comments, and test descriptions. Non-English text is reserved for user data and intentional Unicode or keyboard-layout test fixtures, not application copy.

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

macOS app output: `src-tauri/target/release/bundle/macos/SonicDB.app` (local development bundle; not notarized for distribution).

## Editor

- New tab: Cmd+T on macOS, Ctrl+T on Windows.
- Close tab: Cmd+W / Ctrl+W. Dirty file tabs ask whether to save; an active query session asks before closing.
- Search/replace: Cmd+F / Ctrl+F.
- Open a local SQL file: Shift+Cmd+O / Shift+Ctrl+O.
- Save the active SQL document: Cmd+S / Ctrl+S. Save As: Shift+Cmd+S / Shift+Ctrl+S. The tab menu also offers these actions for a background tab.
- Open table data from SQL: Cmd+B / Ctrl+B on a table name or alias qualifier. Uses the console's connection, database and schema search path.
- Quick Documentation: Option+Space / Alt+Space on the same name, or right-click → Quick Documentation. Shows columns and types, PostgreSQL primary/unique/foreign keys, and actions to open data or reveal the table in the explorer. Escape closes it; editing or switching context dismisses pending lookups.
- Undo/redo: standard platform editor shortcuts.
- Resize panels by dragging a divider, or focus the divider and use arrow keys.
- Active queries: right-click a connection → **Active queries…**. The list refreshes every three seconds; **Cancel query** asks for confirmation and uses that connection's server privileges. ClickHouse shows the current server node.
- Native window close and Quit resolve dirty files, workspace save failures and active query sessions before exit; session cleanup follows those decisions.

Closing the last tab opens a new empty one. Switching tabs preserves document, selections, undo and scroll. Select a saved profile in each tab, then **Run** the selection or the query at the cursor. The Run menu offers **Current query**, **Selection**, and **Entire script** with their shortcuts; Shift+Cmd+Enter / Shift+Ctrl+Enter runs the entire script. Opening a tab or selecting a profile does not connect. **Cancel query** requests cancellation; completion can race with cancellation, so it never proves that a write was undone. **Disconnect** cancels active work, closes the session and rolls back any still-open PostgreSQL transaction. When the last editor session for a profile disconnects, its metadata connection and SSH pool entry are released too. Object browsing stays paused until Refresh or a new editor connection. Disconnect before changing profiles or applying profile edits. Lost sessions are never silently reconnected.

The local workspace restores SQL text, tab names and order, the active tab, and each tab's saved connection route. Open Data tabs also restore their relation, applied WHERE/ORDER BY, page size and offset. They start as **Data not loaded**: switching tabs or restarting does not execute SQL or reconnect. Use **Load data** to read the saved page and refresh its metadata; results, pending data edits, row versions and transactions are not restored. If the saved profile is missing or its target changed, the SQL and page settings remain visible, but loading needs an explicit connection choice. Editing a table tab's generated SQL by hand makes it an ordinary SQL tab and leaves its text intact.

**Open SQL File…** uses the macOS file chooser and opens one UTF-8 `.sql` file (up to 1 MiB) in a separate tab. Opening does not run SQL or connect. Save writes the whole document to the same file; an unbound tab opens Save As. Open Data's Save As writes a copy of its page SQL and leaves the table page and pending data edits alone. File tabs show a dot when their text differs from the last file save. Workspace autosave preserves drafts between launches but does not write the SQL file or clear that dot. A changed or removed disk file blocks Save and leaves the draft available for Save As to a different path. On close, choose Save, Don't Save or Cancel; Quit can save files or keep drafts if workspace persistence succeeds. LF/CRLF and UTF-8 BOM are preserved for uniform files; mixed line endings are normalized to LF with a notice.

### SQL completion

Completion follows the tab's connection. PostgreSQL and ClickHouse each have their own dialect and their own keywords, types and functions — `ON CONFLICT`, `jsonb`, `date_trunc` on one; `PREWHERE`, `ARRAY JOIN`, `LowCardinality`, `uniqExact` on the other — and these work offline, before anything is read from the server. Functions are inserted as their bare name. Nothing is offered inside a comment or string literal, even on Ctrl+Space; inside an unfinished quoted name it is.

Tables and columns come from the catalog of the tab's database and from the SQL around the cursor:

- **Tables after FROM, JOIN, UPDATE and INSERT INTO.** PostgreSQL resolves an unqualified name by the session's own `search_path`, as the server confirmed it after the last statement (`SET`, `RESET`, and a `SET LOCAL` a rollback undid, all count). `schema.` offers that schema's tables and nothing else. On ClickHouse, unqualified names mean the session's current database as the server confirmed it after a `USE`; `other_db.` reads that database. A `USE` or `SET` that has only been typed changes nothing. When a moved ClickHouse session's database cannot be confirmed, only qualified names are completed, and the database button shows `?`.
- **Columns of the tables the statement actually names.** They are offered through an alias (`o.`), bare, and for `UPDATE … SET`, `INSERT INTO t (` and `DELETE … WHERE`. A column two tables share is offered as `o.id` / `u.id`, never as a bare `id`, unless `USING` merged it. An alias hides its table's own name, and an unknown qualifier gets nothing rather than some other table's columns.
- **Scope follows the SQL.** A FROM after the cursor counts. Each statement, subquery and UNION branch keeps its own aliases, and an inner alias hides an outer one. A PostgreSQL correlated subquery sees the outer query's aliases.
- **Simple CTEs and derived tables** offer the columns their SELECT states: an explicit column list, `AS` aliases, bare column references, and `*` / `alias.*` expanded from the catalog. An expression with no name is left out, never guessed. ClickHouse's scalar `WITH 10 AS x` is offered as a name, not a table.
- **Names are inserted exactly.** Only the name being typed is replaced. A name is quoted when it has to be — `"Order Total"`, `"UserID"` on PostgreSQL, `` `a.b` `` on ClickHouse — and a quote you already opened is finished once.

The catalog is read lazily, over the metadata connection and never the tab's own session, only when completion asks:

- **What is read.** PostgreSQL reads the schemas on the search path, up to 50, without being asked; any other schema is read once named. ClickHouse reads only the current database. Columns are read only for tables the statement mentions — at most 16 per attempt, two reads at a time per connection.
- **How long it waits.** An attempt waits at most 2 seconds and keeps what it has.
- **How long answers last.** Answers are kept for 15 minutes, shown as possibly out of date while they are read again, and dropped by Refresh or by DDL any tab commits — DDL still inside an open transaction is not seen until it commits.
- **Failures.** A failed read is retried by typing only after 30 seconds; Ctrl+Space retries at once.
- **Answers that arrive too late.** They are not shown once the tab, engine, connection route, database or search path has changed, or once the statement was edited elsewhere.
- **The status bar.** It says `Completion is partial`, `may be out of date` or `paused`, with the reason on hover. Every listing is capped at 1,000 items, and a cut is reported, not hidden.

What completion does not see, and does not promise:

- **Objects only your own session can see.** Temporary tables, and DDL not yet committed in the tab's PostgreSQL transaction, are invisible to the separate metadata connection.
- **DDL run by other clients.** It appears after Refresh or the 15-minute expiry.
- **Session state beyond the search path and the current database.** `SET ROLE` and changed parser settings are not tracked.
- **Full SQL analysis.** Recursive CTEs offer only their explicit column list. Beyond the supported subset — more than 32 nested query blocks or a statement over 100,000 characters — only keywords and functions are offered.

It is not a full SQL analyser. Editing and running SQL never depend on it. Latency is measured in [the completion reference](docs/benchmarks/2026-09-25-completion.md).

## Connections

Use **+** in the connection sidebar to add PostgreSQL or ClickHouse. Choose the host, port, database, username and TLS mode; optionally paste a PEM CA certificate. In a new profile, **Import URL** can fill the same editable form without testing, connecting or saving. It replaces connection settings while retaining the name, folder and history choice. Examples with disposable credentials:

```text
postgresql://demo:example@localhost:5432/app?sslmode=verify-full
https://demo:example@localhost:8443/?database=default
```

PostgreSQL import supports `postgresql://` and `postgres://`, including one TCP host, percent encoding, IPv6 in brackets and query keys `host`, `port`, `dbname`, `user`, `password`, `sslmode`, `ssl=true` and `connect_timeout`. ClickHouse import supports HTTP(S) endpoint URLs with an empty path or `/`, and only `database`, `user` and `password` query keys. HTTP(S) without a port uses 80/443; explicit ports remain unchanged. Other query keys, native ClickHouse URLs, JDBC and multi-host URLs are refused rather than silently ignored.

Imported PostgreSQL URLs use verified TLS by default. `sslmode=disable` uses plaintext; `verify-full` is used as supplied. `require`, `verify-ca` and `ssl=true` are strengthened to certificate and hostname verification, with a visible notice. `allow`, `prefer` and `ssl=false` are not imported. ClickHouse HTTP uses plaintext and HTTPS verifies certificate and hostname. Manual profiles retain their existing TLS controls: selecting **Use SSL** enables verification. ClickHouse uses its HTTP(S) port, normally 8123 or 8443 in the manual form, not native TCP port 9000. Import is a limited convenience, not a full libpq, JDBC or ClickHouse native URL parser.

**Show all databases in the explorer** is ticked by default, which shows every database the account can open. Untick it to choose: the profile's own database is chosen for you, **Load from server** fills the list in over a connection of its own, and the tree shows exactly what is ticked. Unticking everything is the same as showing all of them, so the explorer is never left empty; a chosen database the server no longer has stays in the list marked _not on this server_ so it can be removed. The choice is part of the connection profile and of the tree's identity — saving a narrower one reloads the tree — but not of the credential's, so narrowing never asks for the password again.

**Test connection** runs a fixed `SELECT 1` and closes the temporary connection. Success does not open an editor session. Saving a profile performs no network operation. Profiles can be edited and deleted; passwords are kept, replaced or removed explicitly. Changing the target or TLS configuration requires re-entering a saved password or choosing no password.

Non-secret profiles live in an application-private SQLite file. A released build stores passwords only in macOS Keychain and never returns them to the form. Browser preview displays the form but explains that Test/Save require the desktop app. Credential storage in a released build is macOS-only. Keychain access failures return an error instead of waiting on a system dialog; unlock Keychain or re-enter the password.

A development build does not read Keychain for a password it already has. An ad-hoc signed binary has no stable code identity, so macOS knew each rebuild as a different application and asked again for access to every entry the previous build had saved. Debug builds therefore keep passwords in `dev-credentials.json` beside the profiles, owner-readable but plain text, and both that file and the code that writes it exist only in a debug build. A password is still written to Keychain as well, so one entered in a development build is the one a released build finds; and a reference the file does not hold — every profile saved before this file existed — is read from Keychain once and kept in the file, so the system is asked for it once rather than once per rebuild. Set `SONICDB_KEYCHAIN=1` to put a development build back on Keychain alone, which is how the real path is exercised without a release build.

Connection timeout is 1–120 seconds; query timeout is 1–3600 seconds. PostgreSQL applies these to connection establishment and its test query separately. ClickHouse limits connection establishment and server execution separately, with an overall HTTP test deadline of their sum.

To repeat the live integration checks on macOS with Docker Desktop running:

```sh
bash scripts/test-connections-live.sh
```

The runner starts disposable PostgreSQL/ClickHouse containers on random loopback ports, generates a temporary TLS certificate, checks authentication and CA/hostname verification, and removes its containers on exit. The Keychain test creates, reads and deletes one temporary SonicDB entry. These live tests (profiles, TLS, Keychain, session persistence, transactions, query cancellation and timeouts) are separate from `npm run check:all`; the regular suite uses local protocol fixtures and isolated profile storage.

## Query sessions (M1.2)

PostgreSQL uses a dedicated connection per active editor session. `SET`, temporary tables and explicit SQL transactions persist across Run operations. The UI displays transaction state from PostgreSQL's protocol — `Open` or `Failed`, the second requiring `ROLLBACK` — with the block's age as `mm:ss` and a configurable threshold, 60 seconds by default. Past the threshold it warns in words, `idle too long`, and only while the session is **idle** inside the block: a transaction whose statement is still running shows its age and nothing else. There is no automatic idle rollback or reconnect. After cancellation the connection remains unavailable until protocol recovery completes; failed recovery closes it.

ClickHouse uses a unique logical HTTP session and query IDs. Cancellation uses a separate authenticated `KILL QUERY` request without the occupied session ID. Server sessions expire after 60 idle seconds; a missing established session is reported as lost and is never silently recreated. Disconnect drops the local HTTP client; server-side temporary state expires with the session timeout. Manual ClickHouse transaction controls are not supported.

M1.3 adds Rust-owned exact results. PostgreSQL retains server text and native OID/type modifiers from the original response; ClickHouse uses binary RowBinaryWithNamesAndTypes. Values remain in Rust, with descriptors and bounded viewport/exact-cell APIs across IPC. M1.4 displays bounded previews in a grid that virtualizes rows and columns.

Defaults are 100,000 retained rows / 64 MiB decoded allocations per query and 256 MiB globally. Runtime settings can lower those budgets or change row limits within validated bounds. Old inactive results can be evicted; reactivating their tab shows an explicit rerun message. Rerunning, disconnecting, releasing or closing the owner cleans up data. There is no automatic spill to disk. These are result-storage limits, not total process-memory guarantees; M1.5 measurements distinguish retained storage from whole-app footprint; see the [acceptance method](docs/benchmarks/M1-results.md).

ClickHouse reads typed results one of two ways, decided once per session by asking the server itself. A server that sends `X-ClickHouse-Exception-Tag` (26.3 and later) is read as it streams. A server without it is asked to complete each query before it answers, so an exception arrives as an HTTP status instead of untagged text at the end of a body, and rows arrive at once rather than progressively; the session says so once, as a notice. A session asks to stay alive for an hour while nothing runs — a server that caps it lower is asked again for 60 seconds — and one the server expires anyway says so rather than reporting an unverifiable response. Omit explicit FORMAT or use RowBinaryWithNamesAndTypes. Tagged late exceptions, unsupported types/formats and partial values fail explicitly. Structured values/UUID/FixedString can retain exact native binary bytes, and dates/timestamps currently retain exact epoch values plus their type declarations. See [result mappings](docs/architecture/M1-result-mappings.md) for presentation limitations.

SQL is sent once as authored. PostgreSQL accepts simple-query batches with its own transaction semantics; ClickHouse rejects multiple statements. There is no client-side statement splitter. `COPY` streaming remains unsupported. There are at most 32 open backend sessions and 1 MiB of SQL per execution. Native execution requires the desktop app.

## Results, messages and CSV (M1.4)

Choose a result set, scroll in either direction, and click a cell to inspect its exact value. Arrow keys move the selection; Escape closes the inspector. NULL is distinct from empty text. Preview truncation is marked with an ellipsis. JSON objects and arrays open as a formatted, collapsible view with search across keys and values, including closed branches. Valid `json`/`jsonb` values larger than one source page load the full value for this view up to 1 MiB; other JSON-like text can be loaded on demand. In text mode, the inspector replaces each 64 KiB source page instead of accumulating a large value; native binary values are shown as hexadecimal. Exact copy supports up to 1 MiB of encoded text.

Messages show bounded PostgreSQL notices, command completions, errors and SQLSTATE. **Go to error** accounts for Unicode and a selected SQL fragment; editing the document clears obsolete highlighting. Query/server messages remain in memory and are not logged or persisted.

**Execute query and export all rows…** reruns the selected SQL (or the statement at the cursor) on a separate read-only connection and streams all returned rows to a file. Choose CSV, Excel (XLSX), Markdown, or SQL INSERT. Progress and cancellation remain available through finalization; errors and cancellation discard the temporary file and preserve an existing destination. Temporary tables and uncommitted changes from the editor session are unavailable.

- CSV keeps the direct database stream. Other formats preserve source column types while converting rows in Rust, without retaining the complete result.
- XLSX spools rows to disk using [rust_xlsxwriter constant-memory mode](https://docs.rs/rust_xlsxwriter/latest/rust_xlsxwriter/performance/index.html). Each sheet has a header and up to 1,048,575 data rows; additional rows continue on new sheets. Exact decimals, floating-point values, dates, complex values and integers longer than 15 digits are text. Text is never interpreted as a formula. NULL and empty values appear as blank cells. More than 16,384 columns or a value exceeding 32,767 UTF-16 code units stops the export instead of silently truncating it.
- Markdown escapes markup and pipes, represents newlines with `<br>`, and displays NULL as `NULL`.
- SQL INSERT requires a target table and optional schema/database, entered as literal names without SQL quotes. It uses the source database dialect and explicit source type casts, writes one INSERT per row, and does not create tables. Result column names must be non-empty and unique; alias expressions and duplicate names before exporting. The destination must have compatible columns and types.
- Markdown, XLSX and SQL INSERT require UTF-8 text; PostgreSQL binary values use the server's hex representation. The native file picker currently requires macOS.

**Export loaded rows** saves the selected result set held in Rust without rerunning SQL. The menu offers CSV and JSON. Truncated, cancelled or failed results are explicitly incomplete; a result-limit warning links to **Execute query and export all rows…**, which reruns the SQL that produced that result even if the editor has changed. CSV uses quoted UTF-8 values and headers, CRLF record separators, unquoted `\N` for NULL, `""` for empty text and `\x` plus hex for native binary. Quotes and embedded line breaks are preserved. Closing or replacing a result during export aborts the unfinished file; an existing destination is replaced only after successful writing. Native CSV export on other operating systems is not implemented.

M1.5 adds generated live PostgreSQL/ClickHouse acceptance, deterministic frontend bounds, a macOS process-group memory sampler and a CI workflow that is committed but has never executed, since no remote is configured. See the [method](docs/benchmarks/M1-results.md) and [reference evidence](docs/benchmarks/2026-09-12-m1-results.md). Sampled memory peaks are not continuous peak or direct JS-heap measurements.

## Schema explorer (M2.1)

The sidebar browses the server the connection selected for the active SQL tab points at, lazily, level by level: the databases the profile shows — every one the account can open, unless the connection form narrowed them — then a PostgreSQL database's schemas, then tables and views, then columns with their native types. A ClickHouse database holds its tables directly, which is one level fewer. Opening a node reads that node alone; nothing loads a level the user has not opened. A node that fails reports on itself and retries alone, leaving the rest of the tree working.

Objects are read over a connection of their own, never an editor session, so browsing cannot run inside a user's open transaction. The cost is that **uncommitted DDL is invisible until it commits**, which the panel states. A schema-changing statement run from the editor discards the cached tree and reloads what is open, at the moment the change actually becomes visible rather than when the statement text was submitted.

Listings stop at 1,000 children per node and search at 200 hits, both reported rather than silently cut; search runs on the server, needs two characters, and reveals a hit by opening its ancestors. The tree itself draws at most 2,000 rows however many branches are open — the per-node cap bounds one listing, not their sum — and says how many open rows it is not drawing; a revealed search hit is always drawn, even past that bound. Cached objects live 15 minutes, and the whole tree can be refreshed by hand. The cache is a separate discardable `metadata.sqlite3` keyed by the connection's target, so changing a profile's host, database, role, TLS settings or SSH route drops what an earlier role could see. It stores object names and type text only — no values, no SQL, no credentials.

Visibility follows what the role can actually read, per column: a table granted only some of its columns is listed with only those columns, because that role can still query it. The same rule picks the databases — one the role cannot connect to, and a template, are not listed. Metadata connections are capped at eight profiles, close after five idle minutes and are dropped when a profile is saved, deleted or disconnected; within one profile, PostgreSQL holds a connection per database being browsed, at most four, because no connection can read another database's catalog.

A session stays in the database its profile names, so the tree reaches further than the editor does: that database is marked **queries run here**, and search — which reads one database's catalog — says which database it covered.

Expansion on schemas well past the cap is measured in [the large-schema reference](docs/benchmarks/2026-09-14-m2-metadata.md), and what the tree costs to draw in [the render-bound reference](docs/benchmarks/2026-09-15-m2-tree-render-bound.md). Known limits: a schema change made inside a procedure, or by a statement whose leading keyword is `WITH`, is not detected, so the 15-minute TTL is what bounds staleness there; indexes and constraints are not browsable yet; databases are chosen whole, with no per-schema ticks, no pattern fields and no schema counts beside a row; an open session cannot be moved to another database; and the render bound is a bound, not virtualization — past it a branch has to be collapsed, or search used, before the rest can be opened. The tree has now been browsed against a database reachable only through a bastion, in the built application.

History recall binds automatically only when the recorded server, database, user, TLS configuration and SSH route still match the saved profile. Legacy entries without a recorded target, and entries whose target changed, open without a connection selected.

PostgreSQL transaction age is a client estimate from submission time, confirmed by server transaction state. It includes execution time and resets at observed transaction boundaries; it is not the server's exact `xact_start`. Server statement timeouts with PostgreSQL's English timeout message are reported as timed out. SQLSTATE 57014 alone cannot distinguish a timeout from external cancellation: unrecognized or localized messages use the cancelled status with an explicit cancellation-or-timeout explanation.
