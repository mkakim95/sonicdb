# Progress — 2026-09-12

| Stage | Status | Evidence |
|---|---|---|
| M0 | **Complete for macOS.** Every budget and check is met, with the idle-memory target restated from RSS to footprint on evidence | [Tasks](docs/tasks/M0.md), [macOS baseline](docs/benchmarks/2026-09-11-macos.md) |
| M1 | **Complete for macOS acceptance scope.** Profiles, sessions, exact bounded results, grid/inspector/CSV; live million-candidate, cancellation, cleanup and sampled memory verified | [M1 tracker](docs/tasks/M1.md), [M1 acceptance evidence](docs/benchmarks/2026-09-12-m1-results.md), [connection plan](docs/plans/M1-connections.md), [session plan](docs/plans/M1-query-sessions.md), [result plan](docs/plans/M1-typed-results.md), [result UI plan](docs/plans/M1-result-ui.md) |
| M2 | **Every block delivered; the stage is open on one defect and the usage period.** The lazy schema explorer, server-side search, the SQLite cache and its invalidation work against real PostgreSQL and ClickHouse, with expansion measured on schemas well past the per-node cap. Both engines now reach a bastion-only database over SSH, configured from the connection form and driven through a real bastion in the built application — tree, query, cancellation and the tunnel closing with its last consumer — at a measured cost of one ~45 ms bastion login per profile. M2.3 history and JSON export has recording, its UI and JSON export delivered; its native pass confirmed recording, recall, clearing and a JSON export whose exact `18446744073709551615` survives as a string on disk, after fixing the one defect it found; M2.4 status indicators is delivered and natively accepted, with the boundary it declares — indicators report last known state, so a backend the server kills while idle is still drawn as connected — measured against a real PostgreSQL rather than asserted. DESIGN levels L4–L5 left the stage's scope by decision on 2026-09-15 and both native passes were run and completed the same day; the one defect they found, the history list collapsing to nothing on the packaged app's WebKit, is fixed and guarded. **Every M2 block is delivered**. A review of the delivered stage raised three P2 findings and all three are fixed, each guarded by a regression observed failing against the unfixed code: the explorer kept the previous server's tree when a profile's SSH route changed; history named the profile's database rather than the one the open session is connected to, now reproduced live against PostgreSQL by `current_database()` and corrected; and the 1,000-row per-node cap bounded a listing rather than their sum, so the tree now draws at most 2,000 rows and names the rest, measured in WebKit before and after — ten tables of a thousand columns fell from 40,033 elements and ~1 s of expansion to 7,998 elements and ~150 ms. That measurement is the UI-side evidence the *large schemas do not freeze the UI* criterion was missing; it is a render bound rather than virtualization, which is recorded as the better answer if usage hits it. A later review raised a fourth P2, also fixed and guarded the same way: a schema change that an error inside a transaction did not undo — `CREATE TABLE`, `SAVEPOINT`, an error, `ROLLBACK TO SAVEPOINT`, `COMMIT` — was read as a change that never happened, so the committed table never reached the tree. All six review fixes have now been driven by hand in the built application against disposable PostgreSQL 16 and ClickHouse 26.3: five hold as claimed, the 2,000-row bound holds exactly — 3,012 rows open, *1,012 more rows are open but not drawn* — and its escape hatch has a hole, because a revealed search hit moves the drawn window past every branch row the marker asks the user to collapse. That run found one new defect, **not yet fixed**: expanding a single thousand-column table shrinks the sidebar's connections panel to nothing and draws the objects tree over it, taking the per-connection indicators, Edit and delete with it. A first verdict on the exit criteria is now recorded: *metadata loading is demonstrably lazy* is **met**; *large schemas do not freeze the UI* is **not met**, because nothing freezes but the sidebar defect above breaks the panel a user needs while a wide table is open; and *usable against production-like PostgreSQL and ClickHouse behind a bastion* is **open and not closable by a run** — every database, bastion and network in the stage has been a disposable container on loopback, so it is the STOP POINT's question. What remains is that defect and that usage period | [M2 tracker](docs/tasks/M2.md), [M2.1 plan](docs/plans/M2-schema-explorer.md), [M2.2 plan](docs/plans/M2-ssh-tunnel.md), [M2.3 plan](docs/plans/M2-history-export.md), [large-schema measurements](docs/benchmarks/2026-09-14-m2-metadata.md), [what the tree costs to draw](docs/benchmarks/2026-09-15-m2-tree-render-bound.md), [what the tunnel costs](docs/benchmarks/2026-09-14-m2-ssh.md), [M2.4 status indicators plan](docs/plans/M2-status-indicators.md) |

Work after M2 — completion, data editing, exports, sessions and the rest — is summarised in the README's Status section; this table records the staged milestones only.

M0 covers macOS only. Windows was removed from its scope on 2026-09-11 by decision, not by evidence: a Windows build is unvalidated, its WebView2 helpers have no memory attribution, and the footprint metric the memory target now uses is macOS-only. [Scope](docs/tasks/M0.md#scope-macos-only) lists what would have to be established before Windows numbers mean anything.

---

# SonicDB Roadmap

The roadmap is intentionally short.

SonicDB should be used on real databases before advanced features are planned in detail.

# M0 — Shell + Performance Harness

Goal: prove that the desktop stack itself is compatible with the product performance target.

Deliverables:

- Tauri 2 shell;
- Vue 3 app;
- CodeMirror 6 editor;
- tab model;
- empty schema sidebar;
- development performance panel;
- startup benchmark;
- RSS benchmark;
- CI benchmark harness.

Exit criteria:

- editor is responsive;
- memory is measured;
- startup baseline is known on macOS.

# M1 — Query Core

Goal: execute real PostgreSQL and ClickHouse queries safely.

Deliverables:

- PostgreSQL direct connection;
- ClickHouse direct connection;
- OS keychain credentials;
- TLS certificate verification/configuration;
- connection and query timeouts;
- lazy session creation;
- query execution;
- protocol-aware cancellation;
- `CANCELLING` + PostgreSQL `DRAINING` activity states;
- PostgreSQL failed-transaction state;
- typed result model with lossless fallbacks;
- Rust-owned exact result storage, canonical text or native binary;
- ClickHouse type-expression parser;
- bounded interactive fetch;
- result truncation;
- fixed-height virtualized grid;
- row + column virtualization through a two-dimensional viewport API;
- value inspector;
- Messages panel;
- Unicode-safe PostgreSQL error-position highlighting;
- ClickHouse partial-stream failure detection;
- ClickHouse server-side safety limits;
- CSV export.

Exit criteria:

- accidental large queries cannot grow JS memory without bound;
- cancellation works;
- 1M-row benchmark does not materialize full result in JS;
- closing a result releases its memory;
- core benchmarks run in the repeatable local check entry point.

Two M1 items changed by decision on 2026-09-12, not by evidence. Arrow is deferred: ADR-002 prefers it only where a mapping is lossless, every delivered type is exact as canonical text or native binary, and nothing was added solely to wrap text. CI stays local: no remote is configured, so `npm run check:all` is the repeatable entry point and the committed workflow has never executed. See [the M1 consolidation note](docs/tasks/M1.md#consolidation--2026-09-12).

# M2 — Real Database Usability

Goal: make SonicDB practical on real production-like environments.

Deliverables:

- lazy schema explorer;
- server-side metadata search;
- local SQLite metadata cache;
- manual refresh;
- TTL refresh;
- conservative schema-level invalidation after DDL;
- SSH tunnel;
- SSH cancellation path;
- query history;
- JSON export;
- connection/session status indicators;
- PostgreSQL idle-in-transaction timer and warning.

Exit criteria:

- usable against production-like PostgreSQL and ClickHouse instances behind a bastion;
- large schemas do not freeze the UI;
- metadata loading is demonstrably lazy.

M2.1 delivered DESIGN levels L1–L3: namespaces, tables and views, columns. L4–L5 were **removed from M2's scope by decision on 2026-09-15**, pending evidence from real use. See [the decision in the M2 tracker](docs/tasks/M2.md#decision--design-l4l5-leave-m2s-scope-2026-09-15). ClickHouse L4 and the remaining L5 work are still candidates for a later stage.

On 2026-09-25, use of PostgreSQL Open Data brought part of L4 and data editing into M2 under [ADR-008](docs/architecture/ADR/ADR-008-data-editing.md). The tree now shows [keys, foreign keys and indexes](docs/tasks/M2.md#keys-foreign-keys-and-indexes-in-the-tree--and-the-decision-to-edit-data-2026-09-25). A keyed table supports [cell editing](docs/tasks/M2.md#editing-a-tables-cells-2026-09-25) and [adding, duplicating and deleting rows](docs/tasks/M2.md#adding-deleting-and-duplicating-rows-2026-09-25). Its foreign keys support [navigation to referenced and referencing rows](docs/tasks/M2.md#go-to-referenced-row-and-referencing-rows-2026-09-25). This PostgreSQL path does not make ClickHouse's L4 metadata or data editable.

M2.2 is delivered as specified by [the SSH tunnel plan](docs/plans/M2-ssh-tunnel.md): a bastion session per profile, PostgreSQL carried on the forwarded channel itself, ClickHouse on an authenticated loopback forwarder, and cancellation on a second channel of the same session. Host keys are checked against `known_hosts` with no trust-on-first-use, TLS is still verified against the database's own name on both routes, and the passphrase has its own Keychain entry. The form configures it all, and the native acceptance run drove both engines through a real bastion. The one defect it found — WebKit correcting a typed `tunnel` into `Tunnel` — is fixed: every typed field in the form now turns off capitalization, correction and spell checking, asserted by a WebKit test, with the behaviour itself still to be confirmed in the built application.

M2.3 is planned by [the query history and JSON export plan](docs/plans/M2-history-export.md). Its first three tasks are delivered: every submission is recorded in a durable store of its own, a dialog reads, searches, recalls and deletes what was recorded with the per-connection switch in the connection form, and a retained result set exports as JSON — every value a string except SQL NULL, because JSON's number type would round a bigint. Its review, measurements, live runs and native pass are done. The pass found one defect — `.history-scroll` used a percentage flex basis with no definite height to resolve it against, which the packaged app's WebKit reads as zero and collapses the list out of sight while the dialog still reports the entries — fixed by giving it a content basis, guarded by a test that fails on a percentage, and re-driven by hand afterwards: the list draws, a statement recalls into a new tab, and clearing leaves the empty state that had never been reachable. History gets its own durable `history.sqlite3` rather than a table in the discardable metadata cache, records every submission the session manager accepted — including ones that failed before reaching a server — and is disabled per connection as DESIGN section 13 requires. JSON export reuses the CSV export's plan, generation check, streaming and single-export guard, and writes every value as a string except SQL `NULL`, because JSON's number type would silently round a `bigint` or a `numeric`.

M2.4 is delivered by [the status indicators plan](docs/plans/M2-status-indicators.md), native acceptance included: each connection in the sidebar carries its own state, the header aggregates them instead of speaking for the active tab, the toolbar has one status vocabulary, and the transaction shows `Open`/`Failed` with its age as `mm:ss` and warns in words only while the session is idle inside the block — the case the deliverable names. Automatic rollback is not offered, as ADR-005 requires. It adds no IPC command and no backend state: every fact the indicators need is already in the session snapshot the workbench holds per tab, so a per-profile connection state is a fold over it. Idle sessions are deliberately not polled and never probed — the transaction state has exactly one writer, the ReadyForQuery observer at the end of a statement — so the indicators claim last known state rather than live state. That boundary is measured against a real server rather than asserted: a live test confirms the snapshot agrees with `pg_stat_activity` while the session is alive, and that after the server's own `idle_in_transaction_session_timeout` ends the backend the snapshot is unchanged until the next statement observes it. The block was largely a correction: M1.2 had already shipped the per-tab status line and a first transaction timer, and what was missing was the per-connection indicator, one status vocabulary, the duration in ADR-005's `mm:ss`, a warning that fires only when the session is actually idle, and a warning that is not encoded in colour alone.

The six fixes raised by the stage's three reviews were driven by hand in the built application on 2026-09-15, in [one native run](docs/tasks/M2.md#m2-native-acceptance-of-the-six-review-fixes-and-the-defect-it-found--2026-09-15). Five hold as claimed: the tree is dropped when a profile's SSH route changes, history names the database the open session reached rather than the profile's current one, a ClickHouse session stays where `USE` put it, a recalled statement refuses to bind a profile that has moved and says why, and a schema change a savepoint rescues from an error reaches the tree at `COMMIT`. The 2,000-row bound holds exactly — 3,012 rows open, *"1,012 more rows are open but not drawn"* — but its escape hatch has a hole: revealing a search hit moves the drawn window past every branch row the marker asks the user to collapse. The run also found a defect: expanding a single thousand-column table shrank the sidebar's connections panel to nothing and drew the objects tree over it, so the per-connection indicators, `Edit` and delete became unreachable until the branch was collapsed again. It is **fixed** — the flex basis that WebKit resolved to nothing was corrected on 2026-09-19 in `1e8c79c`, guarded by a WebKit regression, and the sidebar has since become [one tree](docs/tasks/M2.md#one-tree--the-connection-holds-its-databases-2026-09-20), where there is no second panel left to collapse.

The stage's exit criteria have a first verdict, recorded in [the tracker](docs/tasks/M2.md#m2-exit-criteria--the-verdict-2026-09-16) on 2026-09-16 against a re-established evidence base — `npm run check:all` and the 55-test live suite both passing, four native runs and three measurement references. *Metadata loading is demonstrably lazy* is met, demonstrated at the protocol, against real servers and in the built application. *Large schemas do not freeze the UI* is not: reads and the DOM are both bounded and measured, but a single thousand-column table collapses the sidebar's connections panel, so the UI stops working on a large schema without ever freezing. *Usable against production-like PostgreSQL and ClickHouse behind a bastion* is mechanically satisfied and evidentially open — everything so far has been disposable containers on loopback, which is exactly what the usage period below exists to answer. That verdict was written before the sidebar defect was fixed and before the sidebar became one tree, and the criterion it rests on has not been re-judged since.

The usage period has recorded its first friction, and the first work it
justifies: [the connection form](docs/tasks/M2.md#usage-friction--the-connection-form-2026-09-19),
judged against the DataGrip data-source dialog the user actually works in. `TLS
mode` asked a question they had no basis to answer, two three-way selects spoke
about stored secrets in the store's vocabulary rather than theirs, and the
timeouts sat next to the host. The dialog now leads with the essentials, puts
the tunnel and TLS behind tick boxes that reveal their own fields, keeps the
timeouts and the history switch behind `Advanced`, names an unnamed connection
`user@host`, and prints the route a save would take. A new profile now defaults
to no TLS — on 5432 and on ClickHouse's 8123 — with the form saying *"This
connection is not encrypted."* or *"The SSH tunnel encrypts this connection."*
rather than disabling verification silently, as DESIGN section 11 requires.
Saved profiles keep the transport they were saved with: only the default for a
new draft moved, and both transports are untouched. `npm run check:all` passes
on it, with eight new frontend tests and the connection specs rewritten — and
it has **no native run yet**. The larger half of the same friction is still
open at the time: SSH authenticated by private key only, so the user's own
tunnel to `mock-server`, which DataGrip holds as `Authentication type:
Password`, could not be reproduced at all. That is the slice below.

The second piece of that friction is closed in code: **an SSH tunnel can log in
with a password**, which is how the user's own bastion is configured and the
reason the form alone did not help. `SshSettings` carries `auth` —
`privateKey` or `password` — and the session sends russh's `password` method
for the latter; DESIGN section 12 now lists it, along with the rule that the
method is part of the profile's identity, so switching it invalidates the
stored SSH credential and, because the route is part of the database
password's target, that one too. A key path a password login would not use is
refused rather than carried, and the form keeps it aside so switching back
costs nothing. Only the `password` method is sent: a server offering
`keyboard-interactive` instead is reported by naming what it offers rather than
as a wrong password, which is [recorded as a boundary](docs/tasks/M2.md#a-boundary-this-does-not-cross)
rather than implemented on speculation. `npm run check:all` passes — 138
frontend, 175 Rust and 67 WebKit tests — and so does the live suite, now **58
tests** against a disposable bastion that gained a password account for the
purpose: a password login is proved to open *and to carry traffic* to a
database only the bastion can reach, and a wrong, empty or absent password is
refused without falling back to a key. That run also corrected the change: a
test asserting that a key-only account refuses the password *method* was wrong
about real `sshd` behaviour — `PasswordAuthentication yes` offers the method for
every account — so the message logic moved behind a pure function with unit
tests, and the live test now asserts what the server actually does. A native
run is no longer what it is waiting on: on 2026-09-19 the built application
opened a password tunnel to the user's own internal PostgreSQL — not a
container — in [one native run](docs/tasks/M2.md#native-acceptance--a-password-tunnel-to-a-real-server-2026-09-19), where `Test connection` came back in
1,302 ms cold and 625 ms on the next press, the difference being the
per-profile bastion login the registry had already paid. The attempt before it,
made with the VPN down, is recorded too: it failed as *"The SSH connection to
172.17.10.32 timed out."*, naming the SSH hop rather than the database. What
that run did **not** do is save the profile, open a session or run a user query
over the tunnel.

The third piece of friction is that **the tree had no databases at all**: the
user's DataGrip shows the 25 databases of the same server as rows, and
SonicDB showed schemas only — *"Я сейчас не вижу список баз данных."* DESIGN
section 8 has said `L1 databases/schemas` since M2 was planned, and M2.1
delivered the schema half of it, which is as far as one connection reaches. The
explorer now starts at the server: the root lists every database the account
can open, each expands into its own schemas, and a PostgreSQL profile opens a
connection per database it is asked for, bounded at four with the least
recently used dropped — a server with 25 databases must not become 25
connections. ClickHouse is unchanged in shape; its databases already were that
level and are now named as one. Two boundaries are stated rather than hidden:
the database the profile connects to is marked `queries run here`, because a
PostgreSQL session stays where it connected and browsing elsewhere does not
move it, and search covers that one database, which the reply says and the
sidebar prints. The metadata cache is versioned to 2 and a version-1 file is
dropped and refilled from the server, so a listing in one database can never
answer for the same schema name in another. `npm run check:all` passes — 139
frontend, 187 Rust and 73 WebKit tests — and so does the live suite, 65 tests,
whose new one proves the level against a real server: templates and databases
the role cannot open are excluded, a table created in a *second* database is
read on a connection opened for it, and browsing five databases leaves exactly
four open. What it does not have is a native run, a picker for choosing which
databases the tree shows, or any way to move an open session to another
database — the tree can now browse further than the editor can reach. See
[the tracker](docs/tasks/M2.md#usage-friction--the-tree-had-no-databases-2026-09-20).

The same friction closed the rest of the way the same day: **the connection
form now chooses which databases the tree shows**, as DataGrip's `Schemas` tab
does. `Show all databases in the explorer` is ticked by default and by
migration, which is the tree every existing profile already had; unticked, the
list appears with the profile's own database chosen, `Load from server` fills
it in through a new `list_databases` command — the same catalog code the tree
reads, so a picker cannot offer what the tree would not show — and the choice
is stored on the profile. The choice is bound into the listing query on both
engines, so the per-node cap counts what was chosen rather than cutting the
server's alphabet short of it; it is part of the cache fingerprint and of the
sidebar's comparison, so a narrowed profile reloads its tree with no Refresh;
and it is deliberately not part of the credential target, so narrowing a tree
never asks for the password again. Unticking the last database is the same as
showing all of them, and a chosen database the server no longer has stays in
the list marked *not on this server* rather than living on invisibly.
`npm run check:all` passes — 146 frontend, 191 Rust and 76 WebKit tests — and
the live suite still passes, 65 tests, now driving the picker command with a
stored password and narrowing a live profile to two databases and one that
does not exist. What DataGrip still has and this does not: per-schema ticks and
their `1 of 4` counts, the pattern fields, and a search that covers more than
the one database a session connects to. See
[the tracker](docs/tasks/M2.md#the-picker--choosing-which-databases-the-tree-shows-2026-09-20).

The same friction closed a third time, and this time by moving the sidebar
rather than the form: **the sidebar is one tree, and a server's databases hang
off the connection itself**, as DataGrip's Database Explorer holds them. The
`CONNECTIONS` list and the `OBJECTS` panel are gone as separate things; every
connection is a root row with its twisty, its indicator, its engine and its
host, and opening one draws that server's databases underneath it. Opening is
per connection and lazy — an unopened connection costs no metadata connection
and no catalog query, and opening one never speaks to another — while the
connection the active tab is bound to still opens itself, which is the one
habit the old sidebar was worth keeping. `Refresh` moved onto the row it
refreshes, beside `Edit` and delete, and the three fade in on hover so the
row's own line keeps its full width. The 2,000-row bound is now spent on
objects summed across every open connection, with connection rows drawn
outside it: the window may leave out everything a user opened, and can never
leave out the controls that undo it — which closes the escape-hatch hole the
native run recorded. `npm run check:all` passes — 147 frontend, 191 Rust and
77 WebKit tests — with one new test at each level and the render-bound tests
re-measured rather than relaxed. Nothing in `src-tauri` changed. What it does
not have is a native run, a search that covers more than the one connection
the box names, or any connect and disconnect on the row itself. See
[the tracker](docs/tasks/M2.md#one-tree--the-connection-holds-its-databases-2026-09-20).

The usage period's fourth report moved the tree from browsing to reading:
**double-clicking a table or a view opens its rows**, as DataGrip does.
*"сделай так чтобы при нажатий 2 раза в таблицу выходили записи из таблицы... по
умолчанию 500 записей"* — until then, looking inside a table meant reading the
schema off the sidebar and typing the statement by hand. A tab now opens named
after the object, `public.orders`, carrying
`SELECT * FROM "public"."orders" LIMIT 500`, and runs it. The 500 is the
statement's rather than a setting's, so changing it is an edit the user makes
and sees; identifiers are always quoted on both engines, because a name that is
a keyword or holds a dot is exactly the one an unquoted statement would read as
another object; and a database, a schema or a column opens nothing at all.

The first shape of it refused a table outside the session's own database, which
is consistent with every boundary the stage had written down and was useless in
practice: a native run on the user's own server had three data tabs open with
`Run` greyed out on all of them, because the profile connects to `postgres` and
every table worth opening lives elsewhere. **A tab now carries its own
database.** `execute_query` takes the database to run in and the session binds
it beside the profile — a live session refuses to be moved rather than silently
ignoring it — the stored password is still resolved against the profile's own
target before the draft is retargeted, and the toolbar prints
`Database: reporting` whenever the tab is not where its profile connects.
`npm run check:all` passes — 161 frontend, 195 Rust and 80 WebKit tests — with
thirteen new frontend tests, two new Rust ones and three new WebKit ones, two of
those watched failing first. What it does not have is DataGrip's pager — there
is no `1-500 of 501+`, no next page and no count, so row 501 is an edit of the
`LIMIT` away — a native run of the fix, a live run of the per-tab database, an
`ORDER BY` to make the same 500 rows the same twice, a recall that rebinds a
cross-database statement, or a keyboard path to the same thing. See
[the tracker](docs/tasks/M2.md#usage-friction--a-tables-rows-were-a-statement-away-2026-09-20).

The same friction closed the rest of the way: **a table opened from the tree
has a pager**, as DataGrip's data editor does — *"теперь сделай пейджер как в
DataGrip"*. First, previous, the range, next, last and the page size float over
the grid, opening on 500. The pager owns the statement and says so by writing
it: pressing `>` replaces the tab's text with `... LIMIT 500 OFFSET 500` and
runs that, so nothing is paged behind the user's back — and editing that text
retires the pager, because rewriting SQL somebody typed is not something this
app may do. `of 501+` is a lower bound the pager got for free; a page that comes
back short is the end of the relation, so the count becomes exact at no cost and
is remembered across a page back. An exact count over the whole relation is the
classic way to hang a SQL client, so it runs only when the user presses `count`
or `>|`, which does both in order; a count too large for a double reports no
exact total rather than a wrong one. The `#` gutter counts from the page's
offset, so the second page starts at 501. `npm run check:all` passes — 174
frontend, 195 Rust and 85 WebKit tests — with thirteen new frontend tests on the
arithmetic and five new WebKit ones, all five watched failing first, driving a
simulated relation of 1,203 rows. Nothing in `src-tauri` changed and no IPC
command was added: a page is an ordinary statement. What it does not have is a
native or live run, a page-number jump, a reload button, or a history list that
does not record the counts. See
[the tracker](docs/tasks/M2.md#the-pager--paging-a-relation-the-way-datagrip-does-2026-09-20).

**Clicking a column header sorts**, which is what makes those pages slices of
anything — *"теперь сделай сортировку по клику на заголовок колонки"*.
Ascending, then descending, then not at all, DataGrip's own cycle, with the
arrow and `aria-sort` on the header and
`SELECT * FROM "public"."orders" ORDER BY "id" ASC LIMIT 500` in the tab. A sort
returns to the first page, because the row that was on page three is not on page
three of a different order; the column is quoted for its engine; and only a tab
that owns its statement sorts at all — a header is a button where clicking it
does something and a span where it does not, which is the same rule that retires
the pager when the text is edited, and which gives the sort a keyboard path the
pager still lacks. The pager now says `unsorted` exactly where that can cost a
row: not on a relation of one page, and not once a sort is on. A count already
paid for survives a sort, since the order does not change how many rows there
are. `npm run check:all` passes — 178 frontend, 195 Rust and 88 WebKit tests —
with four new frontend tests and three new WebKit ones, two of them watched
failing first against a mock relation that now honours `ORDER BY`. Nothing in
`src-tauri` changed. What it does not have is more than one sort column at a
time, stable ties — `ORDER BY` on one column leaves equal values in whatever
order the engine returns, and the unique key that would fix it is DESIGN's L4,
outside M2 — or any measurement of what a sort costs on an unindexed column. See
[the tracker](docs/tasks/M2.md#sorting--a-column-header-makes-a-page-mean-something-2026-09-20).

**The sidebar groups connections into folders and marks each one by its
engine**, which is how the user's own Database Explorer looks — *"здесь есть
папки: localhost, mock-server. нужно для nimbleDB реализовать такой же
функционал. И иконки тоже сделай такими же"*. A profile names a folder or none;
folders and unfiled connections share one name order, so `@172.17.10.31` sits
above `localhost` and `mock-server` the way the screenshot shows. A folder is
a field on the profile and nothing else — it exists exactly as long as a
connection names it, so there is nothing to migrate, delete or orphan, and it
sits outside `target_key` and `same_target` on purpose: filing a connection
must not ask for its password again or throw its cached tree away. Closing one
is remembered rather than opening, so a folder that appears because a
connection was just filed into it shows what it holds; a closed folder's
connections never reach the layout at all, so the sidebar's row bound is spent
only on what is visible. The form files a connection with one text field and a
`datalist` of the folders that already exist, which both picks an existing one
and makes a new one. The marks are inline SVG traced from the same screenshot:
the ClickHouse columns exactly, the PostgreSQL elephant redrawn and checked
against the reference at 14, 28 and 56 px, each a single path whose holes are
cut by `evenodd` so the selected row's blue shows through rather than a fill
that only matches an unselected one. The engine stays in words under the name,
so nothing is encoded in colour and shape alone. `npm run check:all` passes —
183 frontend, 196 Rust and 89 WebKit tests — with one new Rust test, five new
frontend ones and one new WebKit one, and the sidebar was driven in WebKit with
six seeded profiles and screenshotted open and closed. What it does not have is
a native run, collapse remembered between launches, nested folders, a rename
that moves a whole folder at once, or an empty folder — which followed from
storing nothing, and is closed by the New menu below. See [the tracker](docs/tasks/M2.md#folders-and-engine-icons--the-sidebar-reads-like-datagrips-2026-09-20).

**The sidebar's `+` is a menu now**, with the reference's shape and this app's
contents — *"при нажатий на плюс должен быть только: Data Source, Folder.
Только эти 2 сделай для SonicDB. В Data Source должен быть: PostgreSQL,
ClickHouse"*. DataGrip's own `+` carries a dozen entries this app has no
feature behind, so the menu is the two things SonicDB can make rather than
that list with ten dead rows in it. The engine is picked before the dialog
opens, the way a driver is in the reference, and the draft starts on that
engine and its own port — 8123 for ClickHouse, not 5432 relabelled. `Folder`
closes the one thing the folders slice recorded as the cost of storing
nothing: a folder can now be made before the connection that will live in it.
It is the sidebar's own state — a list of names in `localStorage`, merged with
the folders the profiles name when the tree is grouped — so Rust is unchanged
and a folder is still a field on a profile; a name a connection already uses
is that folder rather than a second beside it, and only an empty folder can be
deleted, because a folder holding connections is its connections. **A folder's
own row carries the same menu on right-click** — *"внутри folder должен быть
возможность создать Data Source"* — and what it makes is filed into that
folder: the dialog opens on the engine, in the folder, and saving puts the
connection where the menu was opened, which is the only way to file one
without typing the folder's name into the form. Being menus rather than rows
of buttons, both carry the roles and the keyboard: down into them, right into
the submenu, left back out, Escape one level at a time with the focus handed
back to whatever opened it. `npm run check:all` passes — 189 frontend, 208
Rust and 93 WebKit tests — with six new frontend tests, four new WebKit ones
and the eight existing specs routed through the menu the way a user reaches
the dialog. What it does not have is a native run, a folder that travels with
the profiles rather than the window, nested folders, a rename, `Set Color` or
`Move`, or any way to move an existing connection except the form's own folder
field. See [the tracker](docs/tasks/M2.md#the-new-menu--a-data-source-or-a-folder-2026-09-20).

**A result column resizes**, because a type's allowance is not a promise that
a value fits inside it — *"для колонки title я не вижу полностью текст. сделай
чтобы я мог расширять длину колонок. чтобы я мог видеть весь текст"*. Every
column was drawn at the width its type implied, so a `title varchar` of Russian
sentences read `Запрос на недавно зарегистрированные устройст…` at 224 px and
the rest of it was reachable only by clicking the cell open, one cell at a time.
The header's own border is a grip now: drag it, arrow it 16 px a step, or
double-click it to fit the column to the widest value the grid is holding —
measured in a canvas with the fonts read off the drawn cells, with room left for
the `…` and `hex` markers a value carries, and bounded at 56 px so a column
cannot be parked out of existence and at 1200 px so one value cannot push the
row off the screen. It is the same `ResizeHandle` the sidebar and the results
pane are split with, so the keys and the `role="separator"` came with it. A
width outlives the grid that drew it: results are keyed on the active tab and
rebuilt on every switch, so widths are held against the result's shape — its
column names, their types and their order — and survive paging, sorting,
re-running and a walk to another tab and back, in a store bounded to 32 shapes
and held per column index, because two columns of one name are ordinary.
`npm run check:all` passes — 229 frontend, 218 Rust and 94 WebKit tests — with
six new frontend tests and one new WebKit one, observed failing three times
before it passed: once for the missing grip, once for an arrow key that widened
the column and walked the grid's selection sideways at the same time, and once
for a fit that landed 0.26 px short and left the ellipsis it was drawn to
remove. Nothing in `src-tauri` changed; a column width is not a property of a
result. What it does not have is a native run, widths kept between launches, a
*fit every column* or a reset to the type's default, or a fit that measures
past the rows already read. See
[the tracker](docs/tasks/M2.md#columns-resize-and-a-double-click-fits-one-to-its-widest-value-2026-09-21).

**A table tab filters and orders from its own header, and ⌘/Ctrl+Enter runs
what a tab holds** — *"видишь в header-е есть WHERE, ORDER BY где можно сразу
написать и нажать enter и выполниться запрос. И в DataGrip запрос можно
выполнить через Command+Enter"*. Over the grid of a tab the tree opened there
are now two clause boxes, each beside the keyword it stands for, each running
the relation again on Enter and writing what it runs into the tab:
`SELECT * FROM "public"."orders" WHERE id > 700 ORDER BY id desc LIMIT 500`.
The order is one clause and not two — `sort` is gone from the page, a header
click writes into the same `ORDER BY` the box shows, and the arrow a header
draws is read back out of that text, so a click continues the cycle a typed
`id desc` started and an order no single arrow could describe is in effect with
no header claiming it. A changed clause starts the relation over, because page
three of a relation is not page three of the rows a filter selects; the same
clause again keeps the page, which is the reload the pager never had. The count
now counts what the filter selects, a filter gives up a count already paid for
while an order keeps it, a refused clause stays in the box where it can be
corrected, and Escape puts a box back to what is actually running. ⌘/Ctrl+Enter
joins ⌘T and ⌘W and answers to the same predicate as `▶ Run`, so the keyboard
can never reach a session the button greys out; a field that submits on Enter
keeps its own, so in a clause box the chord applies that clause instead of
re-running the statement it has not changed yet. `npm run check:all` passes —
240 frontend, 218 Rust and 97 WebKit tests — with eleven new frontend tests and
three new WebKit ones, each of the three observed failing first: no box to type
into, ⌘Enter in a clause box running the unfiltered statement, and a count that
reported `1-500 of 1203` over the 503 rows a filter had selected. Nothing in
`src-tauri` changed; a clause is part of an ordinary statement. What it does
not have is a native run, validation or binding of a clause the user writes,
clauses remembered once the pager retires, completion inside the boxes, or a
`Statements` popup for the statement under the caret — this app does not split
a tab into statements, so selecting one is still how a tab of several says
which to run, exactly as it was for `▶ Run`. See
[the tracker](docs/tasks/M2.md#where-order-by-and-commandenter-2026-09-21).

**A database opens a query console, the console switches database in place,
and typing completes its tables** — asked for as four acceptance criteria and
built to DataGrip's console. Right-clicking a database row, or a connection row
for the database its profile names, opens `Open Query Console`: an empty tab
bound to that connection and database, connecting on its first statement. The
toolbar's `Database: x` label became a `Query database` menu on every tab with a
connection; on a connected tab a choice closes the session and the next run
opens one in the new database, asking first when that would roll back an open
transaction, and a table tab the pager owns keeps its database and says why.
The editor gained autocompletion, which it did not have, with the tables and
views of the tab's database read through the metadata cache — `public` or the
ClickHouse database unqualified, other schemas after their name. Both reads are
on demand, the list when the menu opens and the hints on the first completion,
because the first version read them when a tab chose a connection and three
explorer tests that pin M2's lazy-loading exit criterion failed on it. This
pulls a first slice of *metadata-backed autocomplete* forward from Candidate
M3: tables and views, no columns. `npm run check:all` passes — 249 frontend,
222 Rust and 114 WebKit tests — with seven new unit tests and five new WebKit
ones; nothing in `src-tauri` changed. What it does not have is a native run, a
measured first-keystroke latency on a large catalog, columns, `search_path`,
schemas past the 50th, or a console from a schema or table. See
[the tracker](docs/tasks/M2.md#query-console--opened-from-a-database-switched-in-place-completing-its-tables-2026-09-24).

**ClickHouse results decode up to five times faster** — found by a
performance pass that measured each suspect before naming it. The RowBinary
decoder dropped consumed bytes after every row, moving the rest of each chunk
each time, and formatted every integer, date and narrow decimal with the
routine that exists for 256-bit values. It now reads rows forward and drops
the prefix once per chunk, and formats widths up to 64 bits natively. 100,000
rows at 64 KiB chunks: the M1 fixture from 69 to 14 ms, a six-column typed
table from 152 to 43 ms, with output unchanged — two new tests, each observed
failing against a broken copy of its change, and 224 Rust tests pass. It is a
decoder measurement, not an end-to-end one, and PostgreSQL is unaffected. The
same pass measured two larger items it leaves open: retained results use 2–8×
the memory one buffer per row would, so a 50-column table stops at the byte
limit after 37,863 rows; and the tree redraws every row on each click. See
[the measurement](docs/benchmarks/2026-09-24-clickhouse-decode.md) and
[the tracker](docs/tasks/M2.md#clickhouse-results-decode-up-to-five-times-faster-2026-09-24).

**A retained row is one allocation, and a wide table keeps all its rows** —
the second item from the performance pass. A cell was a 32-byte enum plus an
allocation of its own, so a 50-column table of small integers stopped at the
64 MiB byte limit after 37,863 of 100,000 rows, and the budget undercounted the
heap by up to 1.6×. A row is now a `u32` per cell, holding its kind and end,
followed by the bytes, and both decoders write into it directly rather than
building a string per cell. Real heap per row falls 1.9–7.8×, the budget and
the heap agree to within half a byte, the wide table keeps all 100,000 rows in
35 MiB, and 100,000 typed ClickHouse rows decode and store in 27.8 ms rather
than 34.2 and release in 3.9 ms rather than 27.0. A first version that packed
rows at insert moved the cost of freeing every cell onto the query path and
was replaced. 226 Rust tests pass, two new, one of which failed on the previous
commit. Not timed against a server. See
[the measurement](docs/benchmarks/2026-09-24-result-memory.md) and
[the tracker](docs/tasks/M2.md#a-retained-row-is-one-allocation-and-a-wide-table-keeps-all-its-rows-2026-09-24).

**The schema tree draws only the rows in view, and the 2,000-row bound
goes** — the third item from the performance pass, and the virtualization the
render bound recorded as the better answer. The explorer draws the rows in the
viewport and 400 px either side, measures each one it draws so rows of any
height scroll to where they are, and stands spacers in for the rest; every
open row is reachable by scrolling, and a revealed search hit is scrolled to
by its place in the list. In WebKit with mocked IPC and 2,013 rows open, the
document holds 40 rows rather than 2,001, a selection costs 3 ms rather than
13, collapsing a thousand-column table 6 rather than 17, and reopening it 7
rather than 52; scrolling a full screen per event rose from 1 to 5 ms. `npm run
check:all` passes — 251 frontend, 226 Rust and 114 WebKit tests — with the
bound's tests replaced and each new WebKit test observed failing against a
broken copy. Not driven in the built application; branch sizes are not
announced to screen readers. See
[the measurement](docs/benchmarks/2026-09-24-tree-virtualization.md) and
[the tracker](docs/tasks/M2.md#the-schema-tree-draws-only-the-rows-in-view-and-the-2000-row-bound-goes-2026-09-24).

# STOP POINT

After M2:

> Use SonicDB as the primary SQL client for 2–3 weeks.

Do not implement M3 until concrete friction is observed.

Track:

- missing workflows;
- performance regressions;
- repeated manual actions;
- session problems;
- autocomplete pain;
- result-navigation pain;
- SSH reliability;
- memory behavior.

# Candidate M3 — Only If Usage Justifies It

Possible features:

- metadata-backed autocomplete — **delivered**: tables and views on 2026-09-24, columns afterwards (README, *SQL completion*);
- command palette;
- favorites;
- EXPLAIN helpers — **delivered** as PostgreSQL and ClickHouse query analysis (README, *Features*);
- PostgreSQL manual transaction mode — **delivered** (README, *Sessions*);
- transaction duration indicator — **delivered** as the manual transaction age warning (README, *Sessions*);
- additional export formats — **delivered**: XLSX, Markdown and SQL INSERT from a fresh run (README, *Export*);
- better object search.

The items not marked delivered are still uncommitted. Each needs friction observed in real use (see the Scope Rule).

# Candidate M4 — Advanced Result Handling

Only if large-result workflows justify the complexity:

- PostgreSQL portal-based resumable paging;
- disk-backed/spill-to-disk interactive results;
- Arrow IPC persistence tuning;
- Parquet export;
- resumable result exploration.

# Explicitly Deferred

Do not schedule unless product direction changes:

- AI assistant;
- ER diagrams;
- plugin system;
- MySQL;
- Oracle;
- SQL Server;
- cloud sync;
- connection sharing;
- telemetry;
- auto-update;
- schema migration tooling;
- full IDE features.

# Scope Rule

If a feature does not solve a problem observed during real SonicDB usage, it does not enter the roadmap by default.
