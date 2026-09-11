# ADR-005: Session Model

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

PostgreSQL and ClickHouse have fundamentally different session and transaction semantics.

A single generic "connection per tab" implementation would hide important differences and create incorrect behavior.

## Decision

NimbleDB exposes a common session abstraction backed by engine-specific implementations.

```text
SessionManager
  |
  +-- PostgreSqlSession
  |
  +-- ClickHouseSession
```

## Session Creation

Opening an editor tab does not immediately create a database connection.

A database session is established lazily on first operation that requires it.

This prevents idle editor tabs from consuming production database connections.

## PostgreSQL Session

A PostgreSQL editor session pins a physical PostgreSQL connection while session-local state matters.

It supports:

- `SET`;
- temporary tables;
- transactions;
- session variables;
- notices/warnings;
- protocol-level cancellation.

PostgreSQL session state is **not** represented by one flat enum. It is split into independent axes:

```rust
struct PostgreSqlSessionState {
    activity: ActivityState,
    transaction: TransactionState,
    affinity: AffinityState,
}

enum ActivityState {
    Idle,
    Running,
    Cancelling,
    Draining,
}

enum TransactionState {
    None,
    Active,
    Failed,
}

enum AffinityState {
    Clean,
    Dirty,
    Unknown,
}
```

`TransactionState::Failed` corresponds to PostgreSQL's failed-transaction state and allows the UI to explicitly require `ROLLBACK`.

`AffinityState::Dirty` means session-local state may exist, for example:

- `SET`;
- temporary objects;
- `LISTEN`;
- other connection-local state.

`Unknown` is treated conservatively like `Dirty` for automatic disconnect/reconnect decisions.

## PostgreSQL Idle Policy

A physical connection may be disconnected automatically only if:

```text
affinity == Clean
AND
activity == Idle
AND
transaction == None
```

When a clean session reconnects, the user may be notified in the UI but no session state is implied to survive.

## Idle-in-Transaction

Manual transaction mode must visibly display transaction duration.

Example:

```text
PROD | TRANSACTION OPEN | 07:32
```

After a configurable threshold, NimbleDB shows a warning.

Automatic rollback is disabled by default.

If offered later, it must be an explicit user setting.

## PostgreSQL Cancellation

Cancellation is a separate protocol operation.

The cancellation path must be able to reach the same PostgreSQL server, including through SSH forwarding when SSH is the only route.

Cancellation is best-effort and may race with normal query completion.

## ClickHouse Session

ClickHouse does not use PostgreSQL-style physical connection affinity.

HTTP session state is implemented using an explicit `session_id` where session semantics are required.

The adapter owns:

- `session_id`;
- session timeout;
- request serialization for one logical session;
- query IDs;
- cancellation.

## ClickHouse Transactions

Manual transaction mode is disabled for ClickHouse in NimbleDB v1.

The UI must expose this through adapter capabilities rather than presenting controls that fail at runtime.

## Capability Model

ADR-005 is the canonical owner of database capabilities.

Capabilities are represented as a set rather than a duplicated bool-struct:

```rust
enum DatabaseCapability {
    ManualTransactions,
    SessionState,
    TempObjects,
    Cancellation,
    Explain,
    Notices,
    ServerResultLimits,
}
```

Example:

```text
PostgreSQL:
  ManualTransactions
  SessionState
  TempObjects
  Cancellation
  Explain
  Notices

ClickHouse:
  SessionState
  TempObjects
  Cancellation
  Explain
  ServerResultLimits
```

The exact set may grow without redefining the capability model in other ADRs.

## Consequences

### Positive

- correct PostgreSQL session behavior;
- no false equivalence between PostgreSQL and ClickHouse;
- fewer unnecessary idle connections;
- safer production behavior.

### Negative

- adapter implementations diverge more;
- reconnect logic is state-aware;
- session-state detection cannot be perfect for arbitrary SQL.
