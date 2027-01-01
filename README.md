# SonicDB

A focused desktop SQL workbench for PostgreSQL, ClickHouse and Amazon Redshift, built with Tauri 2, Vue 3, CodeMirror 6 and Rust.

## Status

See the [release notes](CHANGELOG.md) for changes, limitations and upgrade guidance.

Stages M0–M2 of the [roadmap](ROADMAP.md) are delivered: the editor shell, the query core (profiles, per-tab sessions, exact bounded results, the grid, the inspector and CSV export), the lazy schema explorer, the SSH tunnel, query history with JSON export, and the status indicators. Later work followed friction found in daily use: SQL completion, table data editing, CSV import, full-query export to XLSX, Markdown and SQL INSERT, query analysis, a read-only connection mode, confirmation before destructive SQL, manual transactions, an active-query monitor, SQL files and settings.

macOS is the only validated platform. M0 was narrowed to macOS on 2026-09-11, so treat any other build as unvalidated. Keychain credential storage and the native file pickers are macOS-only. A task counts as complete only after its acceptance checks pass.

## Features

- **Editor:** CodeMirror SQL tabs, completion for each engine, formatting, search and replace, SQL files, Quick Documentation, and a workspace restored between launches.
- **Connections:** PostgreSQL, Amazon RDS, Aurora, Amazon Redshift and ClickHouse profiles with TLS verification, URL import, folders, colours, a read-only mode and SSH through a bastion. Passwords are kept in macOS Keychain.
- **Table designer:** New Table on PostgreSQL schemas and ClickHouse databases; Modify Table on PostgreSQL ordinary tables and partitioned parents, and ClickHouse MergeTree tables. Edit columns, types, defaults, identity, keys, foreign keys, checks and indexes, including ClickHouse skipping indexes. Preview SQL, open it in a console, or execute through the ordinary Run path. Richer catalog items show their definition with rename and drop only; existing ClickHouse skipping-index names are locked because the server has no rename operation. Ordinary PostgreSQL scripts are atomic; standalone concurrent index builds run outside a transaction. ClickHouse scripts apply statement by statement. The designer never drops and recreates a table or emits `DROP … CASCADE`.
- **Sessions:** one session per tab, with timeouts, cancellation, explicit reconnect and database switching inside the tab. PostgreSQL adds manual transactions with an age warning. Destructive SQL, including `ALTER TABLE … DROP` of a column or partition, needs confirmation first.
- **Results:** exact values kept in Rust, a virtualized grid and pinnable result tabs. There is an exact-value and JSON inspector, find in results, selection totals, messages with **Go to error**, and query analysis.
- **Export:** loaded rows as CSV or JSON, or all rows from a fresh run streamed to CSV, XLSX, Markdown or SQL INSERT.
- **Table data:** a pager with WHERE and ORDER BY. PostgreSQL tables with a usable key also get cell and row editing, spreadsheet paste and foreign-key navigation. Open Data supports CSV import for PostgreSQL and ClickHouse tables.
- **Explorer:** a lazy, virtualized tree with server-side search, **Go to Table** and object menus. It shows databases, schemas, tables, views and columns, plus PostgreSQL keys, foreign keys and indexes, and database objects such as routines, sequences, types, triggers, extensions, roles and ClickHouse functions, dictionaries, users and roles. Each object opens its definition or prepares Create, Edit and Drop SQL in a console.
- **History and monitoring:** searchable query history for each connection, live session indicators, and a monitor that lists active queries and can cancel them. For PostgreSQL it also shows who blocks whom, the slowest statements and table health, and can end a blocking session.

## Install

On a Mac with Apple Silicon or Intel, run this in Terminal:

```sh
curl -fsSL https://github.com/mkakim95/sonicdb-releases/releases/latest/download/install.sh | bash
```

The installer downloads the latest release, checks it against its published SHA-256, and puts `SonicDB.app` in `/Applications`, or in `~/Applications` when `/Applications` is not writable. It does not use `sudo`. Run the same command to update; quit SonicDB first. The app has no Developer ID signature. A download made with `curl` is not quarantined, so macOS opens it without the unidentified-developer warning. After an update, macOS may ask once per saved password before SonicDB can read it from Keychain.

To uninstall, move `SonicDB.app` to the Trash. Profiles, history, saved queries and settings stay in `~/Library/Application Support/com.sonicdb.app`, and saved passwords stay in Keychain under `com.sonicdb.app.connections`. Delete those as well to remove everything.

### Update an installed app

1. Launch the installed `SonicDB.app`. It checks for a newer published version at startup. You can also click the update icon in the **top-right corner** to check manually, including when the app was already open when a release was published.
2. A dot on the icon means an update is available. Click it to see the version and release notes. If your version is current, the window says **You're up to date**.
3. Click **Update and Restart**. SonicDB downloads the package, verifies its signature against the trusted public key, and installs it. Keep the app open until installation finishes. A download or verification failure appears in the update window and can be retried.
4. Before restarting, SonicDB uses its usual SQL-file, table-edit and transaction protection. Resolve any prompts to save files, keep workspace drafts, apply table edits, or discard pending work. If you cancel the restart, the update stays installed; reopen the icon and choose **Restart SonicDB** when ready.

Updates are offered only when the published version is newer. Debug builds, browser previews and executables outside a macOS `.app` bundle cannot install updates. The original **0.1.0** release has no updater: install the first release containing this feature manually using the Terminal command above. Later releases can be installed from the update icon.

### Publish from your Mac

Releases are built locally and hosted in [mkakim95/sonicdb-releases](https://github.com/mkakim95/sonicdb-releases). This workflow uses no GitHub Actions or update server. Set up the GitHub CLI (`brew install gh`, then `gh auth login`) with write access to both `mkakim95/sonicdb` and `mkakim95/sonicdb-releases`. Install both Rust targets with `rustup target add aarch64-apple-darwin x86_64-apple-darwin`, and install the UI test browser with `npx playwright install webkit`.

For each release, commit your source changes on `main` and make sure the working tree is clean, then run from the repository root:

```sh
npm run release
```

The command performs the release in this order:

1. Check GitHub authentication and write access, the clean `main` checkout, remote branch state, both Rust targets, and the signing key.
2. Increase the patch version in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`. For example, `0.1.0` becomes `0.1.1`; you do not need to edit the version manually.
3. Run `npm run check:all`, then commit the version bump.
4. Build a universal app for Apple Silicon and Intel on this Mac, sign the update package, and verify its signature against the public key embedded in SonicDB.
5. Push the source commit to `mkakim95/sonicdb` on `main`.
6. Upload all install and update assets to a draft in `mkakim95/sonicdb-releases`, then publish it as the latest release. Only then can installed apps discover the new version.

A normal **`git push` does not publish an app update**. Use **`npm run release`** whenever you want to distribute a new build. Your Mac must remain awake and connected to the Internet while checks, the build and publication run. A failed check, build or source push stops publication.

The updater private key is stored in the ignored `.release-keys/updater.key`, with owner-only permissions; its public key is embedded in `src-tauri/tauri.conf.json`. **Back up the private key securely.** Existing installations trust that key, so do not generate a replacement for subsequent releases. Another Mac can use the backed-up file at the same path, or set `TAURI_SIGNING_PRIVATE_KEY` to its path/content and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when the key is encrypted. Tauri update signing is separate from Apple's Developer ID signing; this workflow continues to support an ad-hoc app signature.

If a release stops, keep the existing version until you determine which stage failed:

| Failure | Recovery |
| --- | --- |
| Authentication, access or prerequisites fail before the version bump | Fix the reported issue, then run `npm run release` again. Use `gh auth login` if authentication needs to be restored. |
| Checks fail after the version bump | Fix the failure and commit the updated files, including the version files. Run `npm run release -- --resume` to check and build that version without another bump. |
| The build fails after the version commit | Fix the build, commit any source changes, then run `npm run release -- --resume`. |
| The build succeeds but push or upload fails | Restore connectivity/access and run `npm run release -- --publish`. This reuses the existing packages without rebuilding. |
| Source changes after the packages were built | Commit the intended source and use `npm run release -- --resume`; packages from another source commit cannot be published. |

The publisher verifies package checksums, the updater signature and the source commit before uploading. It can resume an unfinished draft and refuses to overwrite a published version. After a successful release, the next normal `npm run release` creates the next patch version.

For a local package without publishing, run `bash scripts/release-macos.sh` from a clean committed checkout. It writes the install ZIP/checksum, `install.sh`, signed updater archive, `latest.json` and local build record to `src-tauri/target/sonicdb-release/v<version>/`. `bash scripts/release-macos.sh --publish` uses the checked release workflow for the current version.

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

- [Roadmap and stage status](ROADMAP.md)
- Progress and verification evidence: [M0](docs/tasks/M0.md), [M1](docs/tasks/M1.md), [M2](docs/tasks/M2.md)
- [Architecture overview](docs/architecture/README.md) and [ADRs](docs/architecture/ADR/), including [data editing](docs/architecture/ADR/ADR-008-data-editing.md)
- [Exact result mappings and bounded IPC](docs/architecture/M1-result-mappings.md)
- Stage plans: [M0](docs/plans/M0.md), [M1.1 connections](docs/plans/M1-connections.md), [M1.2 query sessions](docs/plans/M1-query-sessions.md), [M1.3 typed results](docs/plans/M1-typed-results.md), [M1.4 result UI](docs/plans/M1-result-ui.md), [M2.1 schema explorer](docs/plans/M2-schema-explorer.md), [M2.2 SSH tunnel](docs/plans/M2-ssh-tunnel.md), [M2.3 history and JSON export](docs/plans/M2-history-export.md), [M2.4 status indicators](docs/plans/M2-status-indicators.md)
- [ADR-009: Table designer](docs/architecture/ADR/ADR-009-table-designer.md)
- [Table designer implementation plan](docs/superpowers/plans/2026-10-05-table-designer.md)
- Feature plans since M2: [docs/superpowers/plans](docs/superpowers/plans/)
- Benchmarks: [method](docs/benchmarks/README.md), [macOS M0 reference](docs/benchmarks/2026-09-11-macos.md), [M1 result acceptance](docs/benchmarks/2026-09-12-m1-results.md), [large schemas](docs/benchmarks/2026-09-14-m2-metadata.md), [SSH tunnel cost](docs/benchmarks/2026-09-14-m2-ssh.md), [history and JSON export](docs/benchmarks/2026-09-14-m2-history-export.md), [ClickHouse decoding](docs/benchmarks/2026-09-24-clickhouse-decode.md), [retained row memory](docs/benchmarks/2026-09-24-result-memory.md), [tree virtualization](docs/benchmarks/2026-09-24-tree-virtualization.md), [completion latency](docs/benchmarks/2026-09-25-completion.md), [formatting and result search](docs/benchmarks/2026-09-26-search-format-json.md), [early results and workspace saves](docs/benchmarks/2026-09-26-stream-workspace-completion.md)

## Editor

At the start of a statement, type `sel` (SELECT), `ins` (INSERT), `upd` (UPDATE) or `cte` (WITH) and press **Tab**. Templates work offline. Move between fields with **Tab** and **Shift+Tab**, leave with **Escape**, or immediately **Undo** to restore the abbreviation. Read-only profiles hide write templates and generated writes.

Place the cursor on `o.*` in a simple join or on `*` with a single base table. Choose **Expand wildcard** in the editor menu or command palette. Review the visible columns in catalog order before applying the edit. Permissions and engine settings can affect which columns a wildcard returns. If the source is ambiguous or the listing incomplete, the SQL stays unchanged.

Each open tab remembers its panel layout. A new SQL tab (⌘T or Ctrl+T) opens a focused editor with no connection selected. To keep the current destination, choose **New console on current connection** in the connection menu or command palette. The blank console starts its own session on first execution. The original transaction and results stay in their tab. ClickHouse consoles use the database confirmed after USE, while Open Data uses the qualified table database. If SonicDB cannot verify the destination, choose a connection and database explicitly in a new tab.

| Action | macOS | Other |
|---|---|---|
| Command palette and keyboard shortcut reference | ⌘K or ⇧⌘P | Ctrl+K or Shift+Ctrl+P |
| New tab / close tab | ⌘T / ⌘W | Ctrl+T / Ctrl+W |
| Reopen closed tab | ⇧⌘T | Shift+Ctrl+T |
| Recent tabs | ⌘E | Ctrl+E |
| Go to Table (across open connections) | ⌘O | Ctrl+O |
| Run current query or selection | ⌘Enter | Ctrl+Enter |
| Run entire script | ⇧⌘Enter | Shift+Ctrl+Enter |
| Cancel query | ⌘. or ⌘F2 | Ctrl+. or Ctrl+F2 |
| Format SQL | ⌥⌘L | Alt+Ctrl+L |
| Find in editor, or in results when they have focus | ⌘F | Ctrl+F |
| Open SQL file / Save / Save As | ⇧⌘O / ⌘S / ⇧⌘S | Shift+Ctrl+O / Ctrl+S / Shift+Ctrl+S |
| Open table data, or go to the referenced row in the grid | ⌘B | Ctrl+B |
| Quick Documentation | ⌥Space | Alt+Space |
| Toggle comment | ⌘/ | Ctrl+/ |
| Completion | Ctrl+Space | Ctrl+Space |
| Tree row menu | ⇧F10 | Shift+F10 |

- **Open table data** works on a table name or alias qualifier. It uses the console's connection, database and schema search path.
- **Quick Documentation** also opens from the right-click menu. It shows columns and types, PostgreSQL primary, unique and foreign keys, and actions to open the data or reveal the table in the explorer. Escape closes it. Editing or switching context dismisses pending lookups.
- **Resizing panels:** drag a divider, or focus it and use the arrow keys. The status bar can hide the tree and expand either the editor or the results. Panel sizes and these choices persist.
- **Session monitor:** right-click a connection → **Session monitor…**. **Active queries** shows up to 200 running queries. Filter by query, user or database, sort the list, or pause its three-second refresh. Polling pauses while the document is hidden or a cancellation is awaiting confirmation. **Cancel query** asks for confirmation and uses that connection's server privileges. **Diagnostics** reads the selected section on a separate metadata connection, with optional five-second refresh while visible. PostgreSQL shows blocked sessions, direct blockers and wait events, plus transactions open for at least one minute, including idle transactions, and has two more sections described below. A restricted statistics role gets an explicit limited-visibility notice, including for empty lists. ClickHouse shows unfinished mutations and their last failure, running merges and part mutations with progress, and replica queues, lag, Keeper session state and errors. Redshift shows waiting locks and visible granted locks on the same relations using `SVV_TRANSACTIONS`. Each diagnostic section is capped at 100 rows, with a truncation notice; PostgreSQL shows up to eight blockers per session. Visibility depends on the account's privileges. ClickHouse reads the selected server's system tables and does not aggregate cluster nodes. Diagnostics never change server settings, and act on a session only after you confirm.
- **PostgreSQL diagnostics:** three tools in **Session monitor… → Diagnostics** help when a server is slow or blocked.
  - **Terminate session** appears on blockers and on long transactions, including idle ones that have no query to cancel. It closes that connection and rolls back its open transaction. The server first checks that the process, user, connection start and transaction start still match, so a session that has moved on is left alone. It requires the same role membership, `pg_signal_backend` or superuser rights, and is not available on read-only connections.
  - **Slow queries** lists up to 100 statements of the connection's database from `pg_stat_statements`, ranked by total time, mean time or calls. The extension must be preloaded and created by an administrator; SonicDB explains what is missing but installs nothing. Passwords are removed from the text. **Open in console** copies a complete statement into a new console without running it.
  - **Tables** lists up to 100 tables and materialized views by size or dead rows, with index size, the dead-row share, the last vacuum and analyze, and whether autovacuum is off. Row counts are PostgreSQL's estimates. When a table is locked or sizes take too long to read, the sizes come from the last vacuum or analyze and are marked **Estimated**.
  - **Slow queries** and **Tables** refresh only when you ask, because reading them costs the server more than the other sections.
- **Closing the window or quitting:** the app first resolves dirty files, workspace save failures, pending data edits and active query sessions. Session cleanup follows those decisions.

Closing the last tab opens a new, empty one. Switching tabs keeps each document's text, selections, undo history and scroll position. Automatic console titles use the first recognizable relation in the first 4,096 characters of SQL. Otherwise they follow the connection or database. Duplicate automatic titles are numbered. Double-click a tab to set a permanent title or clear it to resume automatic naming. **Recent tabs** (⌘E) searches titles, destinations and the SQL in open tabs. Each tab shows its connection and database below its title. A connection's colour also marks its tree row, its tabs and the toolbar. **Expand editor** in the query toolbar and **Expand results** in the output header maximize their respective panels; **Restore** returns to the previous split.

The local workspace restores SQL text, tab names and order, the active tab, and each tab's saved connection route. Open Data tabs also restore their relation, applied WHERE/ORDER BY, page size and offset. They start as **Data not loaded**: switching tabs or restarting does not execute SQL or reconnect. **Load data** reads the saved page and refreshes its metadata. Results, pending data edits, row versions and transactions are not restored. If the saved profile is missing or its target changed, the SQL and page settings stay visible, but loading needs an explicit connection choice. Editing a table tab's generated SQL by hand turns it into an ordinary SQL tab and leaves the text intact. Typing is saved after a short pause, and pending text is flushed on explicit save, on quit and when the window loses visibility.

### Private SQL tabs

Choose **New private SQL tab** (the lock beside **+**) before entering sensitive SQL. In a connection's **Advanced** settings, **Private SQL tabs for this connection** also makes open SQL tabs on that connection private. Those tabs stay private when duplicated or switched to another connection. To resume ordinary autosave, open a new regular tab on a non-private connection.

Private tabs skip automatic workspace storage, recently closed tabs and query history. Save important work explicitly before closing. Explicit file saves, saved queries, exports, clipboard copies and server logs remain separate. Turning off history alone still allows ordinary draft recovery. Ordinary drafts can contain unredacted SQL.

To remove stored drafts, choose **Settings → SQL drafts → Clear local drafts…** and confirm. Open SQL stays in memory in private tabs. Draft recovery copies and the list of recently closed tabs are cleared. This leaves SQL files, saved queries and existing history in place. Clearing local data does not guarantee forensic erasure.

### SQL files

**Open SQL File…** uses the macOS file chooser and opens one UTF-8 `.sql` file of up to 1 MiB in a separate tab. After restarting SonicDB, choose a restored file once with Open or Save As to authorize further saves. Both the selected name and its resolved target must have a `.sql` extension. Opening does not run SQL or connect. Save writes the whole document to the same file; an unbound tab opens Save As instead. In an Open Data tab, Save As writes a copy of the page SQL and leaves the table page and any pending data edits alone. A file tab shows a dot while its text differs from the last file save. Workspace autosave keeps drafts between launches, but it does not write the SQL file or clear that dot. If the file on disk changed or was removed, Save is blocked and the draft stays available for Save As to a different path. When closing, choose Save, Don't Save or Cancel. Quit can save files, or keep drafts if workspace persistence succeeds. Files with uniform LF or CRLF line endings keep them, and a UTF-8 BOM is preserved. Mixed line endings are normalized to LF, with a notice.

**Format SQL** runs in a background worker for the tab's dialect. It formats the selection or the whole document and applies the result as a single undo step. Cancelling the format, or editing while it runs, discards the result.

### SQL completion

Press **Ctrl+Space** while completing a table to choose a name alone or a name with an alias such as `orders AS o`. After `FROM orders o JOIN users u ON `, press **Ctrl+Space** to see declared foreign keys whose columns are visible. Choose the intended constraint when billing and shipping both reference users. Each composite key contributes all of its column pairs.

```sql
SELECT o.id, u.name
FROM orders o JOIN users u ON o.user_id = u.id
WHERE o.status = E'waiting';
```

For a direct PostgreSQL enum column, request completion after `=`, `<>` or `!=` before opening quotes, or type a value prefix. SonicDB reads up to 101 catalog labels in declaration order, shows up to 100 and marks longer lists as partial. It inserts escaped text even for labels like `NULL`. It never samples table rows. Use **Refresh** in the explorer after external schema changes.

Completion follows the tab's connection. PostgreSQL and ClickHouse each have their own dialect with its own keywords, types and functions. PostgreSQL has `ON CONFLICT`, `jsonb` and `date_trunc`; ClickHouse has `PREWHERE`, `ARRAY JOIN`, `LowCardinality` and `uniqExact`. These work offline, before anything is read from the server. Functions are inserted as their bare name. Nothing is offered inside a comment or string literal, even on Ctrl+Space, but completion does work inside an unfinished quoted name.

Tables and columns come from the catalog of the tab's database and from the SQL around the cursor:

- **Tables after FROM, JOIN, UPDATE and INSERT INTO.** PostgreSQL resolves an unqualified name through the session's own `search_path`, as the server confirmed it after the last statement. `SET`, `RESET`, and a `SET LOCAL` undone by a rollback all count. `schema.` offers that schema's tables and nothing else. On ClickHouse, unqualified names mean the session's current database as the server confirmed it after a `USE`, and `other_db.` reads that database. A `USE` or `SET` that has only been typed changes nothing. When a moved ClickHouse session's database cannot be confirmed, only qualified names are completed, and the database button shows `?`.
- **Columns of the tables the statement actually names.** They are offered bare, through an alias (`o.`), and in `UPDATE … SET`, `INSERT INTO t (` and `DELETE … WHERE`. A column that two tables share is offered as `o.id` or `u.id`, never as a bare `id`, unless `USING` merged it. An alias hides its table's own name, and an unknown qualifier gets no columns rather than some other table's.
- **Scope follows the SQL.** A FROM after the cursor counts. Each statement, subquery and UNION branch keeps its own aliases, and an inner alias hides an outer one. A PostgreSQL correlated subquery sees the outer query's aliases.
- **Simple CTEs and derived tables** offer the columns their SELECT states: an explicit column list, `AS` aliases, bare column references, and `*` or `alias.*` expanded from the catalog. An expression with no name is left out, never guessed. ClickHouse's scalar `WITH 10 AS x` is offered as a name, not a table.
- **Names are inserted exactly.** Only the name being typed is replaced. A name is quoted when it has to be (`"Order Total"` and `"UserID"` on PostgreSQL, `` `a.b` `` on ClickHouse), and a quote you already opened is closed once.

The catalog is read lazily, only when completion asks. Reads use the metadata connection, never the tab's own session.

- **What is read.** PostgreSQL reads the schemas on the search path, up to 50, without being asked; any other schema is read once named. ClickHouse reads only the current database. Columns are read only for tables the statement mentions, at most 16 per attempt and two reads at a time per connection.
- **How long it waits.** An attempt waits at most 2 seconds and keeps whatever it has.
- **How long answers last.** Answers are kept for 15 minutes and marked as possibly out of date while they are read again. Refresh drops them, and so does DDL committed from any tab. DDL still inside an open transaction is not seen until it commits.
- **Failures.** After a failed read, typing retries only after 30 seconds; Ctrl+Space retries at once.
- **Answers that arrive too late** are not shown if the tab, engine, connection route, database or search path changed, or the statement was edited elsewhere.
- **The status bar** says `Completion is partial`, `may be out of date` or `paused`, with the reason on hover. Every listing is capped at 1,000 items, and a cut is reported, not hidden.

What completion does not see, and does not promise:

- **Objects only your own session can see.** The separate metadata connection cannot see temporary tables, or DDL not yet committed in the tab's PostgreSQL transaction.
- **DDL run by other clients.** It appears after Refresh or the 15-minute expiry.
- **Session state beyond the search path and the current database.** `SET ROLE` and changed parser settings are not tracked.
- **Full SQL analysis.** Recursive CTEs offer only their explicit column list. Past the supported size (more than 32 nested query blocks, or a statement over 100,000 characters), only keywords and functions are offered.

Completion is not a full SQL analyser, and editing and running SQL never depend on it. Latency is measured in [the completion reference](docs/benchmarks/2026-09-25-completion.md).

### Transfer connections

Use **Connections → New → Export Connection Profiles** to save a JSON file, or **Import Connection Profiles** to add profiles from one. Import validates the full file and creates new profiles. Name conflicts get a copy suffix. The file includes connection, TLS, SSH and AWS settings, connection colors, and local paths to certificate and key files. Backups with colors use format version 2. Backups without colors retain version 1, and SonicDB can import either version. Use 0.1.6 or later to import profiles that carry the private tab setting. It contains no Keychain credentials, private key contents or AWS credentials. Set up credentials and any machine-specific settings on the destination Mac. The Session Manager plugin is resolved from the destination Mac's configuration.

## Connections

New manual profiles start with certificate and hostname verification, including on localhost. PostgreSQL defaults to port 5432 and ClickHouse to HTTPS on 8443. For a local development server without TLS, open **TLS / SSL** and turn off **Use SSL** explicitly. ClickHouse HTTP normally uses 8123. Check the port if you entered a custom value. Editing an existing profile preserves its saved TLS mode.

Use **+** in the connection sidebar to add a PostgreSQL or ClickHouse profile, a folder, or a profile inside a folder. An empty sidebar offers **Add connection** directly. Choose the host, port, database, username and TLS mode, and optionally paste a PEM CA certificate. Expand the route, TLS, database or advanced section as needed. General includes a profile color and a password visibility control. When creating or editing a profile, use **Import URL** or paste a connection URL into **Host**. Review the imported settings before testing or saving. Editing keeps the profile identity, color, folder and history choice. These examples use disposable credentials.

```text
postgresql://demo:example@localhost:5432/app?sslmode=verify-full
https://demo:example@localhost:8443/?database=default
```

PostgreSQL import accepts `postgresql://` and `postgres://` URLs with one TCP host, percent encoding and IPv6 in brackets. It accepts the query keys `host`, `port`, `dbname`, `user`, `password`, `sslmode`, `ssl=true` and `connect_timeout`. Optional PostgreSQL parameters `application_name`, `pgbouncer` and `channel_binding=prefer` or `disable` produce a warning and are ignored. Import refuses `channel_binding=require` because the driver cannot enforce it. ClickHouse import accepts HTTP(S) endpoint URLs whose path is empty or `/`, with only the query keys `database`, `user` and `password`. An HTTP(S) URL without a port uses 80 or 443; explicit ports stay unchanged. Other query keys, native ClickHouse URLs, JDBC URLs and multi-host URLs are refused rather than silently ignored.

Imported PostgreSQL URLs use verified TLS by default. `sslmode=disable` uses plaintext, and `verify-full` is used as supplied. `require`, `verify-ca` and `ssl=true` are strengthened to certificate and hostname verification, with a visible notice. `allow`, `prefer` and `ssl=false` are not imported. ClickHouse HTTP uses plaintext, and HTTPS verifies the certificate and hostname. Manual profiles keep their own TLS controls. Selecting **Use SSL** verifies the certificate and hostname. **Certificate check** can relax this to **Verify certificate only**, which skips the hostname, or **Encrypt only, no verification**, which trusts any certificate. The form says what each weaker choice skips. A profile can also present a client certificate: choose its PEM certificate and unencrypted PKCS#8 key under **Use SSL**. Both files are read when connecting, the key must be readable only by its owner, and neither file is copied into the profile. **Use certificate to log in to ClickHouse** enables certificate authentication instead of a password; leave it off when the identity is required only for TLS. ClickHouse connects over its HTTP(S) port, normally 8123 or 8443, not native TCP port 9000. Import is a limited convenience, not a full libpq, JDBC or ClickHouse native URL parser.

Right-click a connection and choose **Mark as production** to display **PROD** on its tree row, tabs and connection selector. Choose **Remove production marker** to clear it. The marker stays on this Mac, independently of the connection color and access permissions.

**Read-only connection** disables SQL writes, table editing, CSV import, and canceling queries or terminating sessions from the Session monitor for that profile. An **RO** badge identifies it in the explorer and on its SQL tabs. SonicDB only accepts statements that start with `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE`, `EXISTS`, `EXPLAIN` without `ANALYZE`, or `USE`, plus bare `BEGIN`, `COMMIT` and `ROLLBACK`. The database itself is the second barrier, for writes hidden behind a read verb such as a data-modifying CTE or a function: PostgreSQL sessions start with `default_transaction_read_only=on`, and ClickHouse sessions send `readonly=1`. For Redshift, the client checks the statement and its CTEs for writes, including `SELECT INTO`, and accepts ordinary column names and aliases in read queries. Use database grants to enforce read-only access on Redshift. Changing the mode closes the profile's open sessions.

**Show all databases in the explorer** is ticked by default, and shows every database the account can open. Untick it to choose which databases appear. The profile's own database, where new sessions start, is chosen for you and marked _queries run here_. **Load from server** fills the list over a separate connection, and the tree shows exactly what is ticked. Unticking everything is the same as showing all databases, so the explorer is never left empty. A chosen database that the server no longer has stays in the list, marked _not on this server_, so it can be removed. The choice belongs to the connection profile and to the tree's identity, so saving a narrower choice reloads the tree. It is not part of the credential's identity, so narrowing never asks for the password again.

**Test connection** runs a fixed `SELECT 1` and closes the temporary connection. Success does not open an editor session. Saving a profile performs no network operation. The row menu edits, duplicates (with its own Keychain copies of the secrets), colours and deletes profiles. Passwords are kept, replaced or removed explicitly. Changing the target or TLS configuration requires re-entering a saved password or choosing no password. An open editor session keeps the settings it connected with, and a saved edit takes effect on its next connect. Saving always drops the profile's metadata connection and SSH tunnel.

Non-secret profiles live in an application-private SQLite file. A released build stores passwords only in macOS Keychain and never returns them to the form. The browser preview shows the form but explains that Test and Save need the desktop app. Credential storage in a released build is macOS-only. If macOS requires permission, SonicDB waits up to 20 seconds for its Keychain dialog and then returns an error while retaining the pending request.

During one app run, successfully read or saved Keychain passwords are reused from memory for each credential reference, including database passwords and SSH passphrases. Testing, reconnecting, or duplicating a connection does not ask macOS again for a password already available in that run. Changing or removing a saved password invalidates its cached value. An unanswered Keychain dialog remains a single pending request even after SonicDB's 20-second wait expires; answer that existing dialog and retry. Quit SonicDB to clear the in-memory credentials. In the macOS dialog, **Always Allow** remembers access for the current app build; **Allow** grants one Keychain read. Ad-hoc signed updates can still require fresh permission.

Debug builds now use the separate `com.sonicdb.app.dev` data directory and the `com.sonicdb.app.dev.connections` Keychain service. To reuse earlier profiles in development, export and import the profiles and enter their passwords again. Debug builds use Keychain by default. Only use `SONICDB_KEYCHAIN=0` with disposable credentials. This enables a plaintext `dev-credentials.json` in the development directory.

If you used an earlier debug build, the release directory may still contain a legacy `dev-credentials.json`. The release can recover a missing Keychain item from that file. Verify that you can access each connection and have a way to re-enter its password before removing the legacy file.

The connection timeout is 1–120 seconds and the query timeout is 1–3600 seconds. PostgreSQL applies them separately to connection establishment and to its test query. ClickHouse limits connection establishment and server execution separately, and the overall HTTP test deadline is their sum.

### AWS databases

Choose **Amazon RDS PostgreSQL**, **Amazon Aurora PostgreSQL**, **Amazon Redshift**, or **Amazon Redshift Serverless** from **New → Data Source**. Enter the database endpoint and port, or use the discovery button in **AWS Configuration** to choose an endpoint in the selected AWS profile and region. RDS and Aurora list writer and reader endpoints where available. Choosing a reader enables **Read-only connection**. Discovery also fills provisioned Redshift cluster identifiers and Serverless workgroup names. Enter the database name separately. The default ports are 5432 for RDS and Aurora and 5439 for Redshift. Import accepts PostgreSQL and `redshift://` URLs and identifies standard AWS endpoint hostnames.

AWS presets start with **Verify certificate and hostname** and the matching bundled AWS CA certificates. To trust a private or regional CA, select **Custom CA certificate (PEM)** and paste the bundle or choose **Load PEM file…**. PostgreSQL and Redshift accept PEM bundles up to 512 KiB. SonicDB verifies the database hostname on direct, SSH, AWS SSM and Kubernetes routes in this mode. [AWS RDS TLS certificates](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) · [Redshift TLS certificates](https://docs.aws.amazon.com/redshift/latest/mgmt/connecting-ssl-support.html)

Choose **AWS IAM** to use environment credentials or a local AWS profile. Shared profiles support static or session credentials, `credential_process`, role chains using `source_profile`, and AWS IAM Identity Center. For Identity Center, choose **Sign in with AWS SSO** in the connection form and approve access in your browser. The form and query console display the cached session's expiration. SonicDB saves sign-in tokens to the shared AWS CLI cache and refreshes eligible cached tokens. Interactive MFA requires a credential provider that can complete it outside SonicDB. Database IAM tokens and temporary database passwords stay in memory. Saving a profile after switching it to IAM removes its saved database password. [AWS CLI Identity Center cache](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html)

- **RDS and Aurora** use 15-minute IAM database authentication tokens. Set up IAM database authentication and grant the database user `rds_iam` and the AWS identity `rds-db:connect`. [AWS RDS IAM setup](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html)
- **Kubernetes or external port forwarding** can reach RDS or Aurora through a pod or proxy. For SonicDB's Kubernetes route, select the Kubernetes target and enter its forwarded port in **Port**. For a forward you run yourself, choose **Direct** and enter its listening address and port. In **TLS / SSL**, set **Endpoint hostname** to the database endpoint if **Host** differs, and set **IAM endpoint port** if the database uses a different port. For example, a forward listening on `localhost:15432` can verify the Aurora certificate and sign the IAM token for the Aurora endpoint on port `5432`. [RDS CLI connection guide](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.Connecting.AWSCLI.PostgreSQL.html) · [Aurora CLI connection guide](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/UsingWithRDS.IAMDBAuth.Connecting.AWSCLI.PostgreSQL.html)
- **Redshift Provisioned** uses `GetClusterCredentials` when you supply a database user and `GetClusterCredentialsWithIAM` when you leave it blank. **Redshift Serverless** derives the database user with `GetCredentials`. Standard endpoints supply the AWS region and resource identifier. Custom endpoints may require the region and cluster or workgroup name. [Redshift provisioned IAM credentials](https://docs.aws.amazon.com/redshift/latest/mgmt/generating-iam-credentials-steps.html) · [Redshift Serverless GetCredentials](https://docs.aws.amazon.com/redshift-serverless/latest/APIReference/API_GetCredentials.html)
- **AWS SSM port forwarding** uses AWS Session Manager plugin newer than 1.2.497.0, an SSM-managed node that can reach the database, and permissions to start and terminate a remote-host forwarding session. Choose the SSM route and discover online managed nodes, or enter the node ID. The picker uses EC2 Name tags when the profile has `ec2:DescribeTags` permission. Enter the database hostname covered by its TLS certificate. SSM requires certificate and hostname verification. The region and AWS profile can be overridden. The plugin is discovered on PATH and in standard macOS install locations, or configured by its absolute path under **Additional settings**. [AWS Session Manager port forwarding](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html#sessions-remote-port-forwarding)

Choose **AWS Secrets Manager** under **Authentication** and enter the secret ARN or name. An ARN supplies the secret's region. A name uses the configured AWS region, endpoint region, or AWS defaults. SonicDB fetches the current value for each new database connection. A JSON secret can supply the password and username. If you enter a database user in the form, it takes precedence and also allows a plain-text password secret. SonicDB keeps the retrieved value in memory and saves only the reference in the local profile. Re-enter the reference after importing a profile backup. [AWS Secrets Manager database secret format](https://docs.aws.amazon.com/secretsmanager/latest/userguide/reference_secret_json_structure.html)

Redshift has its own editor dialect, catalog browsing, Spectrum external tables, and storage information for distribution, sorting, and encoding. **Session monitor → Diagnostics** shows waiting locks, table size and health, recent queue and execution times, spill metrics and query alerts, and COPY load errors. The available rows and views depend on the database account and deployment. [Redshift system monitoring views](https://docs.aws.amazon.com/redshift/latest/dg/sys_view_reference.html)

Choose **Redshift S3…** from the editor's **Export** menu for guided `UNLOAD` and `COPY` SQL. Select CSV or Parquet, enter an S3 prefix or path, and use the warehouse's default IAM role or specify a role ARN. Review the statement in its new tab before running it. Use `UNLOAD` for large exports to S3. Full exports to a local file on a database connection use a Redshift server cursor, which materializes results on the leader node. [Redshift UNLOAD](https://docs.aws.amazon.com/redshift/latest/dg/r_UNLOAD.html) · [Redshift COPY](https://docs.aws.amazon.com/redshift/latest/dg/r_COPY.html) · [Redshift cursor constraints](https://docs.aws.amazon.com/redshift/latest/dg/declare.html)

New Redshift profiles allow 60 seconds to connect. If a provisioned cluster is paused, resume it in AWS. A Serverless workgroup can take time to accept the first request.

For private clusters or workgroups, select **Redshift Data API (HTTPS)** under **Connection route** and enter the AWS profile, region, warehouse identifier, and database. This route uses AWS IAM and runs one independent statement at a time, including `UNLOAD` and `COPY`. It supports query cancellation and paginated results. A database connection provides manual transactions, session state, object browsing and completion, the Session monitor, and server-cursor exports. The Redshift data grid is read-only on both routes. [Redshift Data API](https://docs.aws.amazon.com/redshift/latest/mgmt/data-api.html)

Real-AWS validation requires existing RDS or Aurora endpoints, Redshift deployments, an Identity Center login and a managed SSM node. Local tests exercise signing, API responses, certificate handling, and the desktop form with fixtures.

### SSH tunnel

A profile can reach a database that is only routable through a bastion. The SSH section of the connection form takes the bastion's host, port and user, and logs in by password, private key or **SSH agent**. A private key can be chosen in a native panel or typed as a full path, with an optional passphrase. The SSH password or key passphrase gets its own Keychain entry beside the database password.

**SSH agent** asks the system agent, or the agent at the socket you enter, to sign with its keys in order. Leave **Agent socket** empty to use `SSH_AUTH_SOCK`. No private key or passphrase is read or saved, and changing to agent login removes any saved SSH credential.

Each profile opens one authenticated session, shared by everything that profile does. The editor tabs, the object browser and Test Connection each open their own channel on it, so the bastion sees one login rather than one per tab. PostgreSQL uses a forwarded channel as its stream, so there is no local port for another process to reach. ClickHouse uses HTTP, so it is served by an authenticated loopback SOCKS5h listener locked to that one target. Cancelling a query opens a second channel on the same session. It never logs in again and never uses the channel the query is running on.

The route changes; who is verified does not. On both engines, TLS still terminates against the database's own hostname. The bastion's host key is checked against `~/.ssh/known_hosts`, including hashed entries, with no trust on first use: an unknown or changed key refuses the connection and names the fingerprint. A key file readable by anyone but its owner is refused, as OpenSSH does, and only its path is ever stored. The SSH target is part of the connection's identity, so moving a profile to another bastion requires an explicit decision about the saved password and discards the cached tree.

A tunnel session closes when its last consumer drops it and five idle minutes pass. It also closes on profile edit, delete or disconnect, and when the application closes. A dead tunnel session is never re-established underneath a live connection. Connections on it fail and report lost session state, and the next connect builds a fresh tunnel.

The cost is measured in [the SSH latency reference](docs/benchmarks/2026-09-14-m2-ssh.md). The bastion login takes about 45 ms and a profile pays it once. After that, a tunnelled connection behaves like a direct one, and on loopback the tunnel adds nothing measurable per query. Known limits:

- Agent-held SSH user certificates and agent forwarding are not supported. An agent with many keys can reach the bastion's authentication-attempt limit before the right key is tried.
- The tunnel has no indicator of its own. A tunnelled session shows the same connection state as a direct one, because the tunnel's health is only observable through the session it carries. "The bastion is up but the database is not" calls for the same reconnect either way.

## Query sessions

Choose a saved connection and database in each tab's toolbar, then **Run** the selection or the query at the cursor. The Run menu offers **Current query**, **Selection** and **Entire script**. Opening a tab or choosing a connection does not connect; the first Run does. While a query runs, **Cancel query** requests cancellation. Completion can race with cancellation, so a cancel never proves that a write was undone. **Disconnect** cancels active work, closes the session and rolls back any PostgreSQL transaction that is still open. When the last editor session for a profile disconnects, its metadata connection and SSH pool entry are released too. Object browsing stays paused until Refresh or a new editor connection.

The toolbar switches a tab's connection or database in place by reconnecting. If the tab has an open transaction, it asks first, because the reconnect rolls the transaction back. An Open Data tab stays in the database of the table it reads; to query another database, edit its statement or open a console.

A lost session is never silently re-established. The tab keeps its SQL and states that its transactions, temporary tables and settings are gone. **Reconnect** opens a fresh session on the same connection and database, and the SQL then has to be run again by hand.

Before SQL runs, Rust scans it for `DELETE` or `UPDATE` without `WHERE`, `DROP` and `TRUNCATE`. If any is found, **Run dangerous SQL?** shows the target, the reasons and the exact SQL, and nothing runs until you confirm. The backend refuses unconfirmed dangerous SQL as well. SQL that cannot be scanned, for example because a quote, comment or parenthesis is unclosed, is not run.

### PostgreSQL

Each active editor session has a dedicated connection. `SET`, temporary tables and explicit SQL transactions persist across Run operations. The **Tx** menu switches between **Auto** and **Manual** transaction modes. In Manual mode, SonicDB issues `BEGIN` before the first statement and keeps the transaction open until **Commit** or **Roll back**. Auto can be selected again only when no transaction is open. The UI takes transaction state from PostgreSQL's protocol: `Open`, or `Failed`, which requires `ROLLBACK`. It shows the transaction's age as `mm:ss`, with a configurable threshold of 60 seconds by default. Past the threshold it warns `idle too long`, but only while the session is **idle** inside the transaction; while a statement is still running, only the age is shown. There is no automatic idle rollback or reconnect. After a cancellation, the connection stays unavailable until protocol recovery completes, and a failed recovery closes it.

The transaction age is a client estimate from submission time, confirmed by the server's transaction state. It includes execution time and resets at observed transaction boundaries; it is not the server's exact `xact_start`. A server statement timeout with PostgreSQL's English timeout message is reported as timed out. SQLSTATE 57014 alone cannot distinguish a timeout from an external cancellation, so unrecognized or localized messages get the cancelled status with an explanation that it was a cancellation or a timeout.

### ClickHouse

Each tab uses its own logical HTTP session and query IDs. Cancellation sends a separate authenticated `KILL QUERY` request without the occupied session ID. A session asks the server to keep it alive for an hour while nothing runs; if the server caps that lower, it asks again for 60 seconds. If the server expires an established session anyway, it is reported as lost and never silently recreated. Disconnect drops the local HTTP client, and any temporary state on the server expires with the session. ClickHouse has no manual transaction controls.

SonicDB asks the server once per session how to read typed results. A server that sends `X-ClickHouse-Exception-Tag` (26.3 and later) is read as it streams. A server without it is asked to complete each query before answering. This way an exception arrives as an HTTP status, not as untagged text at the end of a body, but rows arrive all at once instead of progressively; the session says so once, in a notice. Omit an explicit FORMAT or use RowBinaryWithNamesAndTypes. Tagged late exceptions, unsupported types or formats, and partial values fail explicitly. Structured values, UUID and FixedString can keep their exact native binary bytes. Dates and timestamps keep exact epoch values plus their type declarations. See [result mappings](docs/architecture/M1-result-mappings.md) for presentation limitations.

### Execution limits

PostgreSQL accepts simple-query batches with its own transaction semantics. ClickHouse scripts are split at statement terminators outside strings, quoted identifiers and comments, then sent sequentially in the same session. Use **Entire script** (⇧⌘/Ctrl+Enter), or select several commands and run the selection. Each command has a result tab, including empty results for commands without rows. Execution stops on the first error, cancellation, timeout or result limit; earlier commands remain applied because the script is not a transaction. Messages identify the command that stopped the script. The timeout and retained-result budgets cover the whole script, with at most 32 result sets. Raw `INSERT … FORMAT` data consumes the rest of the submission and must be the final command. Query analysis and the result's full-export shortcut are available for single ClickHouse statements; loaded rows from any script result can still be exported. `COPY` streaming from the editor is unsupported. There are at most 32 open backend sessions, and each execution is limited to 1 MiB of SQL. Native execution requires the desktop app.

Results stay in Rust as exact values. PostgreSQL keeps the server's text plus native OID and type modifiers from the original response; ClickHouse uses binary RowBinaryWithNamesAndTypes. Only descriptors and bounded viewport and exact-cell requests cross IPC. The defaults are 100,000 retained rows and 64 MiB of decoded data per query, and 256 MiB globally. Change these in **Settings → Result limits**. The row cap accepts 1–1,000,000 rows, the per-query budget accepts 1 KiB–64 MiB, and the global budget accepts at least the per-query budget and up to 256 MiB. The app saves accepted values and applies them on launch. Old inactive results can be evicted; reactivating their tab shows an explicit rerun message. Rerunning, disconnecting, releasing or closing the owner cleans up the data. Nothing spills to disk. These limits cover result storage only; they do not bound the whole process's memory. See the [acceptance method](docs/benchmarks/M1-results.md) and the [retained row reference](docs/benchmarks/2026-09-24-result-memory.md).

## Results

Returning to a retained result restores both scroll directions and the selected cell or range. Each pinned result has its own position. The Inspector stays open at the width you chose for that tab. A new result starts with a fresh grid position.

Rows appear while a query is still running and the grid grows in place. Completion, cancellation or a late failure updates the status without resetting the selected result or the scroll position. Each run adds one result tab per result set. A tab is named after the table the statement reads, or an excerpt of its SQL, and shows the start time, row count and duration; hovering shows the full SQL. Truncated, cancelled and failed results are marked partial, and an evicted result says so. A new run replaces the tab's earlier results except the pinned ones. Use **×** on a finished result to close just that result set.

The grid virtualizes rows and columns. Select a cell, then choose **Inspector** to see its exact value. The selection stays put when you close the inspector. Drag its divider to resize it, or double-click the divider to reset it. Arrow keys move the selection. Page Up and Page Down move by one visible page. Home and End move to the first or last column. Click **#** or press ⌘A/Ctrl+A in the grid to select all cells. Escape closes the inspector. NULL is distinct from empty text, and truncated previews end with an ellipsis. Click a column name to cycle ascending, descending and original order. In the SQL console this sorts retained rows in memory. Open Data updates its server-side ORDER BY and returns to the first page. Use **Columns** to find a column by name, jump to it or pin it on the left. **Row View** lists the selected row's fields and values vertically, with column search and controls for moving between rows. The status bar shows Count for the selection, plus Sum and Avg when the values are numeric. ⌘C copies tab-separated text. The grid menu offers CSV, JSON, SQL INSERT, Markdown and a SQL IN clause for a one-column selection. Exact copy supports up to 1 MiB of encoded text. **Find in results** searches the retained values in the background.

Editable values open in edit mode. The JSON view can expand or collapse the tree, search keys and values across collapsed branches, and copy a node’s value or JSON path. Valid `json` and `jsonb` values larger than one source page load in full for this view, up to 1 MiB, and other JSON-like text can be loaded on demand. In text mode, the inspector replaces each 64 KiB source page instead of accumulating a large value. Native binary values are shown as hexadecimal.

**Messages** shows bounded PostgreSQL notices, command completions, errors and SQLSTATE. **Go to error** selects the position reported for that message, including in SQL executed from a selection. Hover over the highlight to see the error text. Editing the document clears obsolete highlighting. Query and server messages stay in memory and are never logged or persisted.

**Analysis** is available for a completed query:

- **PostgreSQL:** **Run EXPLAIN ANALYZE** runs one read statement (`SELECT`, `WITH`, `VALUES` or `TABLE`) again on a separate read-only connection, with a 30-second limit. It shows the plan tree with execution and planning time, the slowest node by estimated own time, each node’s share of execution time, estimated and actual rows, conditions and buffer activity. Collapse branches to focus on a subtree or use **Copy plan** for the full JSON. Temporary tables, uncommitted changes and session settings may differ from the tab's session, and functions called from SELECT can still have external effects.
- **ClickHouse:** the panel reads the query's duration, rows and bytes read, and memory usage from `system.query_log`, retrying while the log has not been flushed yet. For SELECT queries it also shows `EXPLAIN indexes = 1`.
- **Redshift:** **Run EXPLAIN** shows the estimated plan for one read-only SELECT or WITH on a separate connection. The plan highlights `DS_BCAST_INNER` and `DS_DIST_ALL_INNER`, with the redistribution described on hover.

### Export

**Export…** in the query toolbar offers **Loaded rows as CSV…**, **Loaded rows as JSON…**, **Copy to clipboard**, and **Execute query and export all rows…**. The loaded-row options use the currently selected result set and do not execute SQL.

CSV and JSON save the loaded result as received. Clipboard copies include staged edits. Truncated, cancelled or failed results are explicitly marked incomplete. A result-limit warning links to **Execute query and export all rows…**, which reruns the SQL that produced that result even if the editor text has changed since. CSV uses quoted UTF-8 values and headers, CRLF record separators, unquoted `\N` for NULL, `""` for empty text, and `\x` plus hex for native binary. Quotes and embedded line breaks are preserved. JSON keeps exact integers beyond JavaScript's safe range as strings. If a result is closed or replaced during export, the unfinished file is aborted. An existing destination is replaced only after a successful write.

**Execute query and export all rows…** reruns the selected SQL, or the statement at the cursor, on a separate read-only connection and streams every returned row to a file. PostgreSQL and Redshift exports accept one query and apply the read-only SQL checks even when the saved profile permits writes. The formats are CSV, JSON, NDJSON, Excel (XLSX), Markdown and SQL INSERT. Progress and cancellation are available until the file is finalized. An error or cancellation discards the temporary file and leaves any existing destination untouched. Temporary tables and uncommitted changes from the editor session are not visible to this connection.

- **CSV** is written straight from the database stream. The other formats keep the source column types and convert rows in Rust without holding the complete result.
- **JSON** writes an array of row objects. **NDJSON** writes one row object per line. Both preserve exact text as strings and write SQL NULL as JSON `null`. Repeated or empty column names receive unique keys.
- **XLSX** spools rows to disk using [rust_xlsxwriter constant-memory mode](https://docs.rs/rust_xlsxwriter/latest/rust_xlsxwriter/performance/index.html). Each sheet has a header and up to 1,048,575 data rows, and further rows continue on new sheets. Exact decimals, floating-point values, dates, complex values and integers longer than 15 digits are written as text. Text is never interpreted as a formula. NULL and empty values appear as blank cells. More than 16,384 columns, or a value over 32,767 UTF-16 code units, stops the export instead of silently truncating it.
- **Markdown** escapes markup and pipes, writes newlines as `<br>`, and shows NULL as `NULL`.
- **SQL INSERT** needs a target table and an optional schema or database, entered as literal names without SQL quotes. It uses the source database's dialect with explicit casts to the source types, writes one INSERT per row, and does not create tables. Result column names must be non-empty and unique, so alias expressions and duplicate names before exporting. The destination must have compatible columns and types.
- JSON, NDJSON, Markdown, XLSX and SQL INSERT need UTF-8 text. PostgreSQL binary values use the server's hex representation.

The native file picker requires macOS.

## Table data

Double-click a table in the tree, or choose **Open Data**, to open its rows in their own tab, in the database the table lives in. The tab has a pager (100, 500, 1,000 or 5,000 rows; 500 by default), **WHERE** and **ORDER BY** fields, and sortable column headers. Table tabs start with expanded results. Choose **Show SQL** to inspect or edit the generated statement and **Hide SQL** to return to the compact view. Editing the statement turns the table tab into a SQL tab. The SQL panel starts small. Drag the divider to resize it or double-click to restore automatic sizing. On narrower windows the **•••** buttons open more query and result actions. Choose **Filter** to edit both clauses. **Apply filters** and Enter apply them together. **Not applied** marks pending changes. Escape restores the focused field. **Clear** resets only its own clause. Collapsing the fields keeps active conditions visible.

Unapplied drafts stay with the open table tab. When both fields have drafts, Enter applies them together. After a restart only the applied clauses return. Choose **Load data** to fetch rows.

With no pending WHERE draft, **Filter by value** and **Filter IS NULL** replace and run the filter immediately. To refine a condition, right-click a cell and choose **Add to filter (AND)** or **Add to filter (OR)**. For example, adding customer 42 to `status = 'NEW' OR priority > 5` with AND stages `(status = 'NEW' OR priority > 5) AND ("customer_id" = 42)`. Review it and choose **Apply filters** or press Enter.

**Exclude value**, **Filter IS NOT NULL** and **Filter IN selected values** also stage conditions. Select values in one column for IN. A selection containing NULL includes a separate IS NULL check. Excluding NULL uses IS NOT NULL. **Undo filter** and **Recent filters** restore a draft without running SQL. Each table tab keeps up to ten undo steps and ten distinct nonempty applied filters in memory until it closes.

PostgreSQL tables opened this way can be edited if they have an immediate primary key, or a valid immediate unique index that is not partial and has no expressions and whose key columns are all `NOT NULL`. Ordinary inheritance parents are read-only because their keys do not constrain all descendant rows; partitioned keys remain supported. Views, generated columns and `GENERATED ALWAYS AS IDENTITY` columns are read-only, and so are ClickHouse grids and read-only connections.

Ordinary SQL results also support cell updates for a single-table **SELECT * FROM table** or **SELECT id, column FROM table**, including **WHERE**, **ORDER BY**, integer **LIMIT** and **OFFSET**, with every row-key column included once. Double-click a cell, change its value, then choose **Apply**. JOINs, aggregates, expressions or aliases in the projection, table aliases, CTEs, locking clauses and multiple statements remain read-only. Comments and quoted names are supported. Apply refreshes the exact executed SELECT and leaves the editor text intact. Adding, deleting and duplicating rows are Open Data actions.

An arbitrary ORDER BY can still leave ties between rows. The pager offers **Add row key** on PostgreSQL tables to append a primary key or usable unique NOT NULL key to the visible SQL. Rows can still move between pages when data changes.

- **Changes stay pending until Apply** (⌘Enter in the grid). You can edit cells, **Set NULL**, **Add row**, **Delete Row(s)**, revert a cell or everything, and **Preview SQL**.
- **Apply is atomic.** It sends one PL/pgSQL `DO` block through the tab's own session. Every changed row must affect exactly one row, or nothing is written.
- **Conflicts are detected.** Updates and deletes check the row's original key plus `tableoid`, `xmin` and `ctid`, which were read with the page. A row that changed since then is reported by key and is not overwritten.
- **Transactions.** Inside an open transaction, Apply uses a savepoint. A failed transaction refuses submission.
- **Spreadsheet paste.** A range copied from Excel or Numbers pastes into the grid as pending changes. Paste new records into rows you have already added. For large ranges, use CSV import.
- **CSV import.** **Import CSV** maps a UTF-8 file's columns to table columns and previews the first rows. Choose comma, semicolon, tab or pipe as the delimiter. For a file without a header, turn off the header option and map the numbered columns. The default unquoted NULL marker is `\N`. Change or disable it for other files. A quoted marker stays literal text. Check the updated preview and mapped samples before importing. PostgreSQL streams the mapped rows with `COPY` in one transaction. You can cancel until the commit begins. A record may be up to 1 MiB, and a file up to 1,024 columns.
- **Foreign keys.** **Go to Referenced Row** (⌘B) opens the referenced row in a filtered tab. The tree lists each PostgreSQL table's keys, foreign keys and indexes.

The design and its limits are recorded in [ADR-008](docs/architecture/ADR/ADR-008-data-editing.md).

**ClickHouse CSV import** is available in Open Data for writable tables. It uses the same mapping and preview flow, validates the entire file before uploading, and streams the selected columns over HTTP. ClickHouse can retain rows if the request fails after the insert starts. The dialog reports upload progress. Check the table before retrying if an upload failed or was cancelled.

## Schema explorer

Right-click a table and choose **Generate SQL** to open an editable draft on that table's connection and database. The original session and transaction stay in place. Only **Run** submits the draft. **SELECT * in console** remains available for a quick start.

| Authoring feature | PostgreSQL | ClickHouse | Redshift |
|---|---|---|---|
| SELECT and CTE templates | Yes | Yes | Yes |
| Write templates | INSERT and UPDATE | INSERT | INSERT and UPDATE |
| Aliases, wildcard preview, SELECT with columns and COUNT | Yes | Yes | With catalog access |
| Generated INSERT | Writable tables | Writable tables with known column flags | Unavailable |
| Generated SELECT, UPDATE and DELETE by primary key | Verified primary row key | Unavailable | Unavailable |
| JOIN completion and generation | Declared foreign keys | Unavailable | Informational declarations only |
| Enum values | Direct scalar columns | Unavailable | Unavailable |

Redshift Data API connections without catalog access keep local editor features. Redshift does not enforce declared relationships, so check the data assumptions before using a JOIN. Generated INSERT skips generated, identity-always and defaulted columns. A key-based draft requires every primary key column in declared order, including composite keys.

Use **JOIN related tables…** for a direct relationship, or **Generate JOIN** in an ER diagram for multiple tables. Choose a connected set of relationships without cycles. Review the INNER JOIN preview and aliases before opening the console. Matching column names alone do not establish a relationship.

Right-click a table or view and choose **Add to favorites**. Expand **Favorites** or **Recent tables** in the sidebar, or press ⌘O / Ctrl+O and leave the search field empty. Favorites appear first, followed by recent tables within the selected connection and database scope. Use the arrow keys and Enter to open a table.

SonicDB saves up to 100 favorites locally per profile and keeps the ten most recently opened tables per profile in memory. Renaming a connection preserves its favorites. If its destination changes, remove the unavailable favorite and add it again from the verified connection.

The sidebar holds one tree, with a node for each connection, grouped into folders. It is loaded lazily, one level at a time: a connection's databases, then a PostgreSQL database's schemas, then tables and views, then columns with their native types. ClickHouse has one level fewer, because a database holds its tables directly. PostgreSQL tables also list their keys, foreign keys and indexes. Opening a node reads that node alone, and nothing loads a level that has not been opened. A node that fails reports the error on itself and retries alone, while the rest of the tree keeps working.

Right-click a row, or press ⇧F10, for its actions:

- **Connection rows:** New Query Console, Active queries…, Refresh, Edit…, Duplicate, Color, Mark as production and Delete….
- **Database rows:** New Query Console (bound to that database), Refresh and Copy Name.
- **Table rows:** Open Data, SELECT * in Console, Show DDL, Copy Name, and the Edit SQL, Drop SQL and Create SQL entries described under [Database objects](#database-objects).

Objects are read over a separate connection, never an editor session, so browsing cannot run inside a user's open transaction. The cost is that **uncommitted DDL is invisible until it commits**. A schema-changing statement run from the editor discards the cached tree and reloads what is open. The reload happens when the change actually becomes visible, not when the statement text was submitted.

Search runs on the server, needs two characters, covers every database open in the tree, and reveals a hit by opening its ancestors. Listings stop at 1,000 children per node and search stops at 200 hits; both limits are reported, never cut silently. The tree draws only the rows in view, so every open row can be reached by scrolling, however many branches are open. Cached objects live for 15 minutes, and the whole tree can be refreshed by hand. The cache is a separate, discardable `metadata.sqlite3` keyed by the connection's target. Changing a profile's host, database, role, TLS settings or SSH route therefore drops what an earlier role could see. The cache stores object names and type text only: no values, no SQL and no credentials.

Visibility follows what the role can actually read, column by column. A table where the role was granted only some columns is listed with only those columns, because the role can still query it. The same rule applies to databases: ones the role cannot connect to, and templates, are not listed. Metadata connections are capped at eight profiles. They close after five idle minutes, and are dropped when a profile is saved, deleted or disconnected. Within one profile, PostgreSQL holds one connection per database being browsed, at most four, because a connection cannot read another database's catalog.

Measurements: [expansion on schemas well past the cap](docs/benchmarks/2026-09-14-m2-metadata.md) and [what virtualization changed](docs/benchmarks/2026-09-24-tree-virtualization.md). Known limits:

- A schema change made inside a function, procedure or `DO` block is not detected, so the 15-minute TTL is what bounds staleness there.
- ClickHouse tables show no keys or indexes.
- Databases are chosen whole, with no per-schema ticks, no pattern fields and no schema counts beside a row.

### Table designer

Right-click a schema or ClickHouse database for **New Table…**, or a supported table for **Modify Table…**. Read-only profiles hide these actions. Structure is read fresh; applying checks again for table changes and connection changes before opening a console. Closing with edits asks before discarding them. ClickHouse key columns stay locked. Validation messages take you to the affected field across designer tabs. Use the up and down controls to order keys, foreign-key references and index columns. The header and action buttons stay visible while you scroll the form and SQL preview.

Right-click a supported table and choose **Add index…** for a compact form with a suggested name, autofocus and SQL preview. PostgreSQL supports ordered keys, NULLS placement, operator classes, INCLUDE columns and predicates. Method validation prevents unsupported unique and multicolumn combinations. Index names are checked against all relations in the schema, including a fresh check before execution; equivalent index definitions produce an overhead warning.

For PostgreSQL, ordinary builds block writes. Select **Concurrently** for an existing non-partitioned table: this must be the only change in the script and must run outside a transaction. Failed concurrent builds can leave an invalid index; the retained draft explains when explicit cleanup or rebuilding in Console is required. Catalog options that the form cannot represent, including custom collations and storage options, remain read-only.

ClickHouse **Build for existing data** explicitly materializes historical parts. ADD alone changes metadata and does not immediately build those parts. Execution waits for the local mutation to finish; after a timeout or cancellation, check mutation progress in **Server diagnostics**, because the server may still be working. If ADD succeeded but MATERIALIZE failed, the retained form retries MATERIALIZE alone and can also materialize an existing index from **Modify Table → Indexes**.

For a single addition, right-click a supported table and choose **Add column…**. The compact form focuses the name and shows type suggestions, a SQL default expression, a comment, and a live SQL preview. PostgreSQL includes **Not null**; ClickHouse includes the default kind and column position (last by default). Enter parameterized types directly, such as `numeric(10, 2)` or `Nullable(String)`. **Open in Console** prepares the SQL without running it; **Execute** uses the usual execution path and keeps the draft if execution fails.

For an existing column, expand its table and choose **Edit column…** from the column's context menu. The compact form starts with current values and shows a **Before / After** summary with per-field **Reset** buttons. Type changes show the original and proposed types, plus a PostgreSQL **USING expression** and a cast example. SQL preview, stale-structure checks and draft recovery use the same path as the full designer.

Column deletion is available from a column's **Drop column…** context menu or
**Modify Table…**. Review the SQL preview, objects to remove, and blocking
dependencies before executing. PostgreSQL catalog dependencies include checks,
indexes, generated columns, foreign keys and views. ClickHouse expression
references keep skipping indexes and dependent columns visible; dependent
columns require explicit selection. SonicDB never adds `CASCADE` automatically.
**Restore column** also restores objects selected automatically by that removal,
while keeping separately requested removals.

After an execution error, the designer reads the current structure and retains
remaining changes. Already removed objects are excluded from the next script.
Concurrent edits or name collisions block retry until reviewed; the original
draft is retained when recovery cannot safely reconcile the changes. ClickHouse
statements apply independently, so earlier successful statements remain applied.

PostgreSQL primary-key columns must stay **Not null** while their key remains in the draft. Enabling identity on an existing column requires an explicit positive **Identity start** within its integer type's range. Choose a start above every existing ID and coordinate concurrent writers; SonicDB does not inspect row values or automatically synchronize the sequence. Changing a PostgreSQL default affects future inserts and updates using DEFAULT, not existing rows.

ClickHouse codec changes apply to newly written parts and do not immediately recompress old parts. **Materialize existing values** is a separate, opt-in background mutation for existing non-key columns with DEFAULT or MATERIALIZED expressions. It runs after expression changes. MATERIALIZED expressions are recomputed for stored rows; DEFAULT behavior depends on the server version (24.2+ preserves explicitly supplied values). Review the SQL and mutation cost before executing. See the [ClickHouse column alteration documentation](https://clickhouse.com/docs/reference/statements/alter/column#materialize-column).

**Add column** focuses the new column's name. ClickHouse `ALIAS` and `MATERIALIZED` columns require an expression; PostgreSQL warns when a new `NOT NULL` column has no default or an explicit `NULL` default. If **Execute** fails or is cancelled, the designer reopens with its draft preserved for editing and another attempt. Review statements that may already have succeeded, especially on ClickHouse; retrying still checks the current table structure.

The form does not edit tablespaces, storage parameters, UNLOGGED, owners, privileges, partitions, inheritance, statistics, exclusion constraints, NOT VALID constraints, concurrent indexes, ON CLUSTER, projections, ClickHouse constraints, existing TTL or sorting keys. Use **Open in Console** for those statements.

### Database objects

Object groups hang off the places they belong to and load only when opened:

| Engine | Where | Objects |
| --- | --- | --- |
| PostgreSQL | each schema | Functions, Procedures (with their argument types), Sequences, Enums, Domains, Types (composite and range) |
| PostgreSQL | each table | Triggers and check constraints, listed beside the key groups when the table has some |
| PostgreSQL | each database | Extensions |
| PostgreSQL | the connection | Roles, listed once for the server |
| PostgreSQL | existing relation locations | Tables, views, **materialized views** and **foreign tables**, with their own icons |
| ClickHouse | the connection | Functions, Users, Roles and configuration-file Dictionaries |
| ClickHouse | each database | SQL Dictionaries, plus tables, views and **materialized views** |

A routine's identity is its schema-qualified input types, so overloads stay distinct in the tree, in search and in generated SQL, whatever the connection's `search_path` is. Generated array types, table row types and multirange helper types are not listed. Visibility follows the role: routines need `EXECUTE`, sequences and types their own privileges, and an object group the role cannot read reports its own error without breaking the tables beside it.

Right-click or ⇧F10 on an object for **Show DDL**, **Edit SQL**, **Drop SQL** and **Copy Name**, and on a group, schema or table for **Create … SQL**. Double-clicking a table opens its rows; double-clicking any other object opens its definition. Every one of these only opens SQL in a console on the correct database: nothing runs until you press Run, and Run keeps its usual checks (read-only profiles, confirmation of destructive SQL, transactions and cancellation). Read-only profiles hide the mutation entries, and the backend refuses a script request on them before it touches the network.

- **Create** opens a documented starter with obvious placeholders. It needs no server round trip.
- **Edit** opens a replacement where the server can replace in place (functions, procedures, views, ordinary triggers on PostgreSQL 14 and later, ClickHouse SQL functions and dictionaries). Everything else opens an `ALTER` template whose alternatives are commented out, so running it unchanged changes nothing. Sequence and role templates re-assert the current settings. Edit never drops and recreates an object.
- **Drop** names the exact object, including the routine's argument types or the trigger's table, and never adds `CASCADE`. An index owned by a constraint drops through its constraint, and a sequence owned by an identity column offers neither Edit nor Drop.

Definitions are read from the server on demand and are never cached. Dependencies are always schema-qualified, and sequence definitions never read or move the sequence's position. They are **not always complete restore scripts**: role definitions include attributes and direct memberships but never passwords, password hashes or object privileges, and ClickHouse definitions are requested with secret display switched off, so a dictionary shows `[HIDDEN]` and its edit template asks you to enter the credential again. If a dictionary's definition cannot be read safely, only a commented template without its source is shown. ClickHouse executable functions, configuration-file dictionaries and configuration-managed users and roles are shown with their origin as comments and offer no Edit or Drop. Generated templates may need editing before they run.

Configuration dictionaries retain their server scope in the tree and search, so a same-named SQL dictionary in a database stays a different object. Dictionary-engine tables remain available as tables. Access-object actions use the actual storage type and read-only setting, including directories with custom names.

Search covers these objects too, reports a group or database it could not search beside the hits it did find, and Go to Table still lists tables and views only. Committed DDL, including role and membership changes, refreshes the affected groups. Live acceptance fixtures target disposable PostgreSQL 16 and ClickHouse 26.3 servers. PostgreSQL role memberships use the options PostgreSQL 16 records (admin, inherit, set); earlier servers use legacy membership syntax and omit unavailable options. A separate PostgreSQL 15 membership replay test accepts `SONICDB_TEST_PG15_PORT`.

## Saved queries

You can save a generated draft before filling in values. For example, a generated predicate such as `WHERE "id" = :key_id` keeps its named placeholder when you save it. Review the destination and press **Run** to supply the value.

**Saved** keeps a query under a name, for one connection or for any connection. A selection is saved when present, otherwise the whole tab. Search covers names and SQL. **Save current query…** opens the naming form. **Update SQL** replaces an existing entry after confirmation and keeps its original destination. **Open in new tab** and **Insert in current tab** both leave execution to you. The original server route must still match before a connection is selected automatically; an unknown ClickHouse database also requires an explicit connection choice. An any-connection query inherits the active tab's confirmed connection and database. **Save…** in History preserves the entry's original route. Rename, copy and delete are available in the list.

Use `:name` or `$1` in value positions in SQL. When you run the query, **Query parameters** prompts once per placeholder and lets you choose Text, Number, Boolean or NULL. The SQL excerpt highlights each occurrence of the selected placeholder. Repeated placeholders share a value. Subsequent runs in the same tab remember the last submitted type and value for each name. Cancelling leaves those values unchanged. Closing the tab or restarting the app clears them. Use a SQL cast for database-specific types. In a PostgreSQL or Redshift array subscript, write a named parameter as `array[(:index)]` so its colon is distinct from a slice operator. The editor and query history keep the template, and the database receives the expanded statement.

Saved queries live in the private `saved-queries` application data directory beside history. They are kept when a connection is deleted and are never automatically evicted. The store accepts at most 1,000 entries and 1 MiB of SQL per entry.

## Query history and status

Private tabs skip history. For ordinary tabs, each submission is recorded for its connection unless **Record query history for this connection** is unticked in the profile. **History** searches the recorded SQL and filters by execution status. Focus a row and use the up and down arrows to move, Enter to open it in a new tab, or the platform copy shortcut to copy the full statement. **Insert in current tab** inserts at the editor selection and leaves the current connection unchanged. History recall binds the new tab automatically only when the recorded server, database, user, TLS configuration and SSH route still match the saved profile. Older entries without a recorded target, and entries whose target changed, open without a connection selected. Deleting a profile also deletes its history.

Use **History → Keep history for** to choose 1, 7, 30, 90 (default), 180 or 365 days for all connections. Confirming a change removes expired entries immediately. History is also pruned when the store opens and on subsequent history operations. Each profile keeps at most 2,000 entries and 16 MiB of SQL, dropping the oldest first. Saved queries are kept separately until you delete them. New failures use a generic summary in history to avoid retaining SQL echoed in server errors.

Password literals after `PASSWORD` or `IDENTIFIED … BY`, and strings containing a `password = …` setting or a URL password, are replaced by `/* password removed by SonicDB */` before recording. PostgreSQL escape strings and every segment of continued literals are removed together. Review redacted statements and retype their passwords before reuse. An unreadable statement that may contain credentials is replaced by an explanatory comment. Existing history is cleaned when first opened by this version; older builds cannot read the upgraded history file. This is lexical protection: passwords in SQL comments, positional arguments to table functions, or arbitrary encryption functions are not detected.

Each connection in the sidebar shows whether it holds a live session and what that session is doing, and the header aggregates them. The indicators report the last known state, so a backend that the server kills while idle is still shown as connected.

## Settings

Open **Settings** from the status bar to change these preferences.

- **Appearance** includes Dark, Light, Umber and System themes and interface scale (90–150%).
- **Editor** controls SQL font size (11–20 px) and line wrapping.
- **Data** sets the default page size for newly opened table tabs and the limits for retained query results. The defaults are 100,000 rows, 64 MiB per query and 256 MiB total.
- **Transactions** sets the threshold in seconds for the open-transaction warning. You can also reach it from the **Tx** menu.

Valid edits apply when you finish editing a field. **Done** and Escape also apply valid pending edits. An invalid number stays visible with an explanation so you can correct it or discard the unapplied value. **Reset settings** asks for confirmation. Preferences are stored locally. An unreadable value falls back to its own default.

## Language

English is the language for all product UI text, accessibility labels, documentation, code comments and test descriptions. Non-English text is reserved for user data and intentional Unicode or keyboard-layout test fixtures, and is never used as application copy.
