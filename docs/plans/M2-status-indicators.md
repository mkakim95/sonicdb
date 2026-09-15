# M2.4 — Connection and session status indicators

Status: **Delivered**, 2026-09-15. All four tasks are done: the model, the indicators, the idle-in-transaction timer and warning, and the review, verification, live run and native pass that close the block. Nothing in `src-tauri` has changed for this block, and nothing will. User authorized `start M2.4` on 2026-09-15, after [M2.3](M2-history-export.md) delivered its first three tasks; the open parameters are settled in this plan rather than during implementation, as they were for [M2.1](M2-schema-explorer.md), [M2.2](M2-ssh-tunnel.md) and M2.3.

**Goal:** At any moment the user can tell, without running a statement, which connections hold a live session, what each session is doing, and whether one of them is sitting inside an open transaction long enough to be a problem for the server.

**Architecture:** No new IPC and no new backend state. Every fact these indicators need is already in `SessionSnapshot`, which the workbench holds per tab in `QuerySessions.states` — profile, activity, transaction, connected, and the transaction's start. This block adds one derivation in TypeScript that turns those per-tab snapshots into a per-tab status and a per-profile status, one place that formats them, and the three views that display them: the sidebar connection list, the editor toolbar and the header.

**Tech stack:** existing. No dependency is added.

**Spec:** accepted [DESIGN](../architecture/DESIGN.md) section 3 (*query status*, *transaction indicators*) and [ADR-005](../architecture/ADR/ADR-005-session-model.md), whose Idle-in-Transaction section fixes three rules: the duration must be visible, a configurable threshold raises a warning, and automatic rollback is off and stays off. Roadmap block [M2](../../ROADMAP.md#m2--real-database-usability), deliverables *connection/session status indicators* and *PostgreSQL idle-in-transaction timer and warning*.

## What already exists, and what this block actually is

M1.2 shipped a working per-tab status line and a first transaction timer; this block is not a green field, and the plan says so rather than re-specifying what is already there. [The toolbar](../../src/components/QueryControls.vue) already prints the activity, shows `Transaction: <state>` with an elapsed second count for engines that declare `manualTransactions`, and carries a `Warn after N s` threshold persisted in `localStorage`. What is missing is the rest of the roadmap line and the trustworthiness of what exists: no connection in the sidebar shows whether it is live, the header presents one tab's state as the workspace's, the status vocabulary is inconsistent, the warning is encoded in colour alone, and the timer warns for a transaction that is busy executing as loudly as for one that is abandoned — which is the case the roadmap names.

## Decisions taken for this block

| Decision | Choice | Why, and what was rejected |
|---|---|---|
| Where the status comes from | Derived in the frontend from the `SessionSnapshot`s the workbench already holds, in one module with no Vue in it | Checked, not assumed: `QuerySessions.states` holds every open tab with its `profileId` and last snapshot, so a per-profile roll-up needs no backend call. Rejected: a new `session_statuses` command — a second source of the same truth that can disagree with the one the toolbar already renders. Rejected: Tauri events pushed from `SessionSlot` — an emit in the query path to deliver state the outcome already carries |
| Whether idle sessions are polled | No. The frontend's 250 ms poller keeps polling only busy tabs, and an idle session's status is the one its last outcome reported | Checked, not assumed: `postgres_state` is called from exactly one place, the ReadyForQuery observer at the end of a statement, so a session's transaction state cannot change while no statement runs — except when the *server* ends it. Polling idle tabs would therefore return the same snapshot at IPC cost. Rejected: a liveness probe on a timer — it would put NimbleDB's own traffic on the user's connection to answer a question the user did not ask, and a probe inside an open transaction is exactly the statement that must not be sent |
| What the indicator claims | Last known state, never live state. The wording commits to what NimbleDB observed, and nothing asserts a connection is healthy *now* | The one case the paragraph above leaves open is real: PostgreSQL's own `idle_in_transaction_session_timeout` can kill a backend while NimbleDB shows an open transaction, and so can a bastion or a network drop. An indicator that would rather be honest than confident is the only one that survives that. This boundary is stated in the block's tracker entry, not hidden |
| Per-profile connection state | One derived state per profile, rolled up from that profile's tabs: **no session**, **connecting**, **connected**, **busy**, or **lost** | These are the five states a user acts on differently. A profile with three tabs is one connection in the sidebar; the per-tab detail stays in the toolbar where the tab is |
| Where the connection indicator goes | A dot and a state on each row of the sidebar's connection list, beside the name | The sidebar is where a connection is chosen, edited and deleted, and [the M2.3 plan](M2-history-export.md) already reserved it for session status. Rejected: a separate status panel — a fourth region for one word per connection |
| The header indicator | Becomes an aggregate over all tabs — how many connections hold a live session — and stops speaking for the active tab only | Today it reads `Connected` from the active tab's snapshot while sitting in the application header, which reads as a statement about the workspace and is wrong the moment a second tab is bound elsewhere. Rejected: removing it — the header is the only place visible when the sidebar is collapsed |
| The dot | Carries the state as a colour **and** is never the only carrier: every dot sits beside its own word, and a `data-state` attribute makes that rule checkable rather than reviewed | `.status-dot` is currently a fixed muted grey that never changes, so it means nothing today. Colour alone fails WCAG 1.4.1, and *connected* against *lost* is exactly the pair a red/green-blind user must not have to distinguish by hue |
| Status vocabulary | One vocabulary, capitalized once: `Idle`, `Connecting`, `Running`, `Cancelling`, `Draining`, `Disconnecting`, `Disconnected`, `Lost` | The toolbar currently mixes `Disconnecting`, `connecting`, `idle` and `Disconnected` in one line because three of them come from the snapshot's serialized enum and the rest are literals. The mapping belongs in the derivation, not in the template |
| Transaction display | `Transaction: Open · 07:32` / `Failed · 07:32`, `mm:ss` and `h:mm:ss` past an hour, for engines declaring `manualTransactions` | ADR-005 asks for the duration visibly and writes it `07:32`; a bare second count stops being readable at exactly the point the number starts to matter. `Failed` is kept as its own state rather than folded into `Open`: in PostgreSQL every statement fails until the block is ended, which is a different thing for the user to do next |
| What the timer measures | Time since the transaction opened, not since it last went idle | The alternative resets on every statement, so a transaction issuing one statement a minute would never warn while holding its locks all afternoon. ADR-005 says *transaction duration*, and that is also the number the server's own `idle_in_transaction_session_timeout` is not measuring — stating the transaction's age is the more conservative of the two |
| When the warning fires | Only when the session is **idle** inside the transaction — `transaction != none && activity == idle` — past the threshold | This is the deliverable the roadmap names: *idle-in-transaction*. A transaction whose statement is still running is working, the user can see it running, and warning about it trains the user to ignore the warning. The duration stays visible in both cases; only the warning is conditional |
| What the warning looks like | The elapsed time keeps its colour change and gains a word — `Transaction: Open · 12:30 · idle too long` — plus `role="status"` so it is announced once | Colour plus text, never colour alone. Rejected: a modal or a toast — an interruption for a state the user may have created deliberately |
| The threshold | Stays one global value in `localStorage`, default 60 s, minimum 1 s, edited where it is today | It is a habit, not a property of a database, and a per-profile threshold would cost a profile-store migration and a form field for it. Rejected: defaulting it from the server's `idle_in_transaction_session_timeout` — it would take a catalog read per connect, and a server that has the timeout set does not need NimbleDB to warn before it acts |
| Automatic rollback | Not offered, not now and not behind a setting in this block | ADR-005: off by default, and only ever as an explicit user setting. Rolling back a transaction the user is holding open is destructive and silent, which is the pair this project does not ship |
| The SSH tunnel | Not indicated separately; a tunnelled session is *connected* like any other | The tunnel's health is only observable through the session it carries, and there is no action a user takes on "the bastion is up but the database is not" that differs from reconnecting. Rejected: a second dot per profile, which needs a new command and an event path for a distinction that changes nothing |
| ClickHouse | Gets the connection indicator and the activity, and no transaction row | It declares no `manualTransactions` capability, and ADR-005 disables manual transaction mode for it in v1. The toolbar already branches on the capability rather than on the engine name, and that stays |

## Global constraints

- macOS stays the validated platform. Nothing here may weaken the M1 or M2.2 credential, TLS, session, cancellation or result-lifetime guarantees, and every existing test keeps passing unchanged.
- No new IPC command, no new backend state, no change to `SessionSnapshot`, and no new traffic on any user connection. If a task finds it cannot hold this line, the plan is wrong and gets amended before the code does.
- An indicator must never block, delay or alter a query, and must never be the reason a tab re-renders while a result is being scrolled.
- Every state is readable without colour, and nothing the block adds makes a supported width overflow that did not overflow before it. (Amended in Task 2: the workbench is dark-only, and 420 px is the dialogs' width, not the workbench's.)
- Query history, JSON export and their native pass stay in [M2.3](M2-history-export.md). Manual transaction mode, a transaction-duration *indicator in the tab strip* and automatic rollback stay out of M2 entirely; the first is a Candidate M3 item.

## Task 1: The status model — delivered 2026-09-15

Files: `src/queries/status.ts` (new), `tests/query-status.test.ts` (new).

- [x] Write failing unit tests for the per-tab derivation: each `activity` maps to its word, `closing` outranks everything, a bound tab whose snapshot reports `connected: false` is `Lost` and not `Disconnected`, an unbound tab is `Disconnected`, and a tab reserved but not yet established reads `Connecting` rather than `Idle`.
- [x] Write failing unit tests for the per-profile roll-up: no tabs is *no session*; any tab connecting is *connecting*; any tab running, cancelling or draining is *busy*; any tab lost is *lost* even when a sibling is fine; otherwise *connected*. Assert the precedence with a profile holding one tab of each. **The precedence this list left ambiguous is settled by the delivery:** `lost` outranks `busy`, which outranks `connecting`, which outranks `connected`; and a disconnecting tab counts as *busy*, which the list did not mention at all.
- [x] Write failing unit tests for the transaction formatting: `mm:ss` under an hour, `h:mm:ss` over it, a missing `transactionStartedAt` renders no duration, and a clock that steps backwards clamps at `00:00` rather than printing a negative.
- [x] Implement the module as pure functions over `QueryTab`, with no Vue import, so the tests above are the whole contract.

## Task 2: The indicators — delivered 2026-09-15

Files: `src/components/{ConnectionManager,QueryControls}.vue`, `src/App.vue`, `src/style.css`, `tests/ui/{connections,query-sessions}.spec.ts`.

- [x] Write failing WebKit tests: a profile with no bound tab shows *no session*; binding a tab moves it to *connected*; a second profile's row is unaffected; a lost session shows *lost* while its sibling profile stays *connected*; and the header counts connections rather than reporting the active tab.
- [x] Write a failing WebKit test that no indicator encodes its state in colour alone — every dot has a text sibling naming the same state.
- [x] Implement the sidebar row indicator, the header aggregate and the toolbar's single vocabulary, reading Task 1's functions and holding no state of their own.
- [x] Give `.status-dot` its states, and check the toolbar and the sidebar at the widths the workbench supports. **Two corrections the delivery made to this bullet:** the workbench is dark-only by [the 2026-09-13 decision](../tasks/M2.md#theme-decision--dark-only-2026-09-13), so there are not two themes to give states in; and 420 px is the dialogs' minimum, not the workbench's — `useWorkbenchLayout` pins the sidebar at 220 px below roughly 800 px and the workbench's own overflow test uses 900 px, where the toolbar was measured to overflow *before* this task and by exactly the same amount after it.

## Task 3: The idle-in-transaction timer and warning — delivered 2026-09-15

Files: `src/components/QueryControls.vue`, `src/queries/status.ts`, `src/style.css`, `tests/ui/query-sessions.spec.ts`, `tests/query-status.test.ts`.

- [x] Write failing tests for the warning rule: at the threshold with the session idle it warns; one second under it does not; with the same duration while a statement runs it does not warn but still shows the duration; a failed transaction warns on the same rule; and the warning carries its word, not only its colour.
- [x] Write a failing test that the warning and the duration disappear together when the transaction closes, and that the threshold survives a reload and refuses a zero, a negative and a non-number.
- [x] Implement, replacing the current second count with the ADR's `mm:ss`, and announce the warning once through `role="status"` rather than on every tick.
- [x] Confirm the one-second tick does not re-render the result grid: assert the grid's viewport requests do not increase over ten ticks.

## Task 4: Review, verification and tracking

- [x] Review for the three things this block can get wrong: an indicator that claims a liveness it cannot know, a state that exists in the model but is unreachable in the UI, and a timer that keeps a tab re-rendering while results are being read.
- [x] Run `npm run check:all`, Clippy with `--all-targets` and warnings denied, both formatters and the desktop build.
- [x] Exercise live against real PostgreSQL through the existing harness: open a transaction, leave it idle past a short threshold, confirm what the server reports for that backend in `pg_stat_activity` agrees with what NimbleDB shows, then let the server's own `idle_in_transaction_session_timeout` kill it and record what the indicator says afterwards — the boundary this plan states, measured rather than asserted.
- [x] Drive the built application by hand: two connections, one idle in a transaction past the threshold, one running; confirm the sidebar, header and toolbar agree, and that the warning is legible. (*Both themes* is void — the workbench is dark-only.) Run on 2026-09-15 against the disposable topology; recorded in [the tracker](../tasks/M2.md#m24-task-4--native-acceptance-2026-09-15).
- [x] Update `ROADMAP.md`, `docs/architecture/ROADMAP.md`, `docs/tasks/M2.md` and `README.md`, and settle the two things M2 cannot close without. L4–L5 is settled: removed from M2's scope by the user's decision on 2026-09-15. M2.3's native pass is not, and neither is this block's; the README's delivery headline is held until both are run.

## Sources to check during implementation

- [ADR-005](../architecture/ADR/ADR-005-session-model.md) — Idle-in-Transaction, and the affinity rules the status words must not contradict
- [PostgreSQL `idle_in_transaction_session_timeout`](https://www.postgresql.org/docs/current/runtime-config-client.html) and [`pg_stat_activity`](https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW), whose `state` column is the live check in Task 4
- [WCAG 2.2 — 1.4.1 Use of Color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html)
- [ARIA `role="status"`](https://www.w3.org/TR/wai-aria-1.2/#status) — a polite live region, announced without stealing focus
