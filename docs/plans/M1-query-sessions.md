# M1.2 — Query sessions

Status: Complete for macOS (execution summaries); verified 2026-09-12. User authorized execution on 2026-09-12.

Authority: `docs/tasks/M1.md`, DESIGN and accepted ADR-004/005/006.
Continue in the existing clean `codex/m1-connections` checkout as established for M1.

## Scope and rulings

- Rust owns lazy per-tab sessions. One running request per tab; other tabs are independent. A profile change requires explicitly closing the old session first. No automatic reconnection of lost session state, retry, commit or rollback.
- PostgreSQL pins a physical connection. Observe actual ReadyForQuery transaction status; never infer transaction state from SQL text. Cancellation must finish draining before reuse, or close and report lost session state after a bounded recovery deadline.
- ClickHouse uses a UUID session_id and fresh query_id per request. Cancellation uses a separate authenticated request without the occupied session_id. Session expiration must be detected rather than silently recreating lost session state.
- M1.2 returns bounded execution summaries only. PostgreSQL streams/discards rows up to 100,000 rows / 64 MiB wire value bytes, then cancels. This is a temporary execution guard, NOT the decoded-result budget of M1.3. ClickHouse uses default_format=Null until the binary decoder arrives in M1.3; no JSON/text result fallback. Explicit output formats are not supported in this block and an unexpected nonempty body is never reported successful. No rows cross IPC in this block.
- Run executes the selection, or the whole editor text when selection is empty. SQL is submitted exactly once as authored; PostgreSQL simple-query batches retain server semantics, ClickHouse rejects multiple statements. No naive statement splitter. COPY streaming and manual ClickHouse transactions are not offered.
- UI includes per-tab profile selection, Run/Cancel, explicit Disconnect (warn that transactions roll back and session state is lost), activity/transaction indicators and elapsed transaction warning (60-second default, configurable). Results grid, exact typed values, notices/error positions and export remain M1.3–M1.4.
- Frontend close/quit protection includes session state and active work, even if SQL was erased. Close disposes backend sessions before removing tabs/exiting.
- Passwords loaded only on lazy creation through existing serialized store. Queries/profile credentials never logged or included in raw errors.

## IPC contract

`execute_query({tabId, profileId, queryId, sql}) -> QueryOutcome`; queryId is frontend UUID, validated and echoed to guard stale cancellation. The backend binds profileId lazily on first execution.
`cancel_query({tabId, queryId}) -> void` signals cancellation for exactly that operation.
`session_snapshot({tabId}) -> SessionSnapshot | null` is read-only and never connects.
`close_session({tabId}) -> void` signals close/cancel, waits bounded cleanup, removes session. Reject new requests while closing.

```typescript
type Activity = 'idle' | 'connecting' | 'running' | 'cancelling' | 'draining';
type Transaction = 'none' | 'active' | 'failed';
interface SessionSnapshot {
  profileId: string; engine: 'postgresql' | 'clickhouse'; activity: Activity;
  transaction: Transaction; affinity: 'clean' | 'dirty' | 'unknown';
  connected: boolean; queryId: string | null;
  transactionStartedAt: number | null; // Unix ms
  capabilities: string[]; // manualTransactions, sessionState, cancellation
}
interface QueryOutcome {
  queryId: string; status: 'completed' | 'cancelled' | 'timedOut' | 'truncated' | 'failed';
  elapsedMs: number; rowsSeen: string; message: string; session: SessionSnapshot;
}
```

## Task 1: PostgreSQL adapter

- [x] Add protocol-observer tests for fragmented ReadyForQuery I/T/E and bounded framing; verify red.
- [x] Implement verified TLS/plaintext adapter, streamed summary, deadlines/cancel/drain, no inference/reconnect.
- [x] Live tests: session SET/temp persistence; independent sessions; BEGIN/error/ROLLBACK; cancel pg_sleep then SELECT; timeout; truncation; connection failure and TLS.

## Task 2: Manager and ClickHouse adapter

- [x] Unit tests: no eager connection, one operation per tab, stale cancel rejection, close/execute races and bounds.
- [x] Implement manager/IPC, serialized credential loading, guarded cleanup and adapter integration.
- [x] HTTP fixture tests: encoded settings/header-only auth, no redirect, unique identities, separate cancellation, timeout, exception/partial body never success.
- [x] Live ClickHouse tests: lazy session state, cancellation, timeout, expired-session detection.

## Task 3: Execution UI

- [x] Add tests for tab binding, selection execution, cancel, stale completion, close cleanup and transaction guard.
- [x] Add minimal query controls and summary/status UI, preserve M0 editor state and M1.1 CRUD.
- [x] Validate browser desktop-only behavior and WebKit execution flows with mocked IPC boundary.

## Task 4: Verification and tracking

- [x] Independent code review, resolve actionable findings.
- [x] Run unit/build/Rust/WebKit, rustfmt/clippy, frontend formatting and desktop build.
- [x] Run disposable live PostgreSQL/ClickHouse tests; record limitations without calling mocks live validation.
- [x] Update README, ROADMAP and M1 tracker with delivered behavior and evidence.

## Verification receipt

`npm run check:all`: 36 frontend tests, production frontend build, 41 Rust tests and 19 WebKit scenarios passed. `bash scripts/test-connections-live.sh`: all 12 live tests passed. Formatting, Clippy with warnings denied and diff whitespace checks passed. Independent review passed after cancellation/session-reuse and UI live-engine corrections. Release macOS bundle built and a separate native startup/exit smoke succeeded. Full native UI-to-live-DB manual testing and M1.5 performance acceptance were not performed; see the M1 tracker for exact limits.

Protocol references: [PostgreSQL message flow](https://www.postgresql.org/docs/current/protocol-flow.html), [ClickHouse HTTP](https://clickhouse.com/docs/concepts/features/interfaces/http), [ClickHouse KILL](https://clickhouse.com/docs/reference/statements/kill).
