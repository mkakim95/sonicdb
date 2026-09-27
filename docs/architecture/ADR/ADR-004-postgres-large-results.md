# ADR-004: PostgreSQL Large Result Strategy

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

`tokio-postgres` can consume query rows incrementally, but a naive streaming strategy creates a product-level tradeoff:

### Drain everything

```text
PostgreSQL
   ->
RowStream
   ->
RAM / disk until completion
```

Pros:

- connection becomes reusable when the query ends.

Cons:

- accidental `SELECT *` can transfer tens of gigabytes.

### Keep backpressure indefinitely

Pros:

- no unbounded local transfer.

Cons:

- the physical PostgreSQL session remains occupied while the user keeps the result open.

For the initial version, NimbleDB must not pretend that arbitrary results can be paused and resumed for free.

## Decision

NimbleDB v1 uses bounded automatic fetch.

The query is consumed until one of the configured safety thresholds is reached.

Example initial defaults:

```text
max automatic rows: 100,000
max automatic result bytes: 64 MiB
```

Exact values are configurable and may change after benchmarks.

`max automatic result bytes` means the bytes retained by `ResultManager` **after decoding** into its internal result buffers. It does not mean network bytes, JSON size or rendered text size.

The byte limit is checked after each completed decode batch, not after every row. Therefore the real retained size may temporarily exceed the configured threshold by at most roughly one decode batch.

When the threshold is reached:

1. enough rows are retained to display the current result;
2. the running query is cancelled;
3. the result becomes `TRUNCATED`;
4. the UI clearly states that the result is incomplete.

Example UI:

```text
100,000 rows fetched
64 MiB local result limit reached

Result truncated.

[Rerun with larger limit]
[Export / fetch all to file]
```

## No Fake Fetch-More

The initial version does **not** provide a generic `Fetch more` button after the underlying query has been cancelled.

Re-running the query is semantically different because data may have changed.

NimbleDB must not present rerun as continuation.

## Fetch All to File

A dedicated operation may execute the query for streaming export without attempting to keep the full result in the interactive result grid.

Example:

```text
Run interactive query
  -> bounded result

Export full query
  -> database stream
  -> Rust exporter
  -> file
```

## Future Portal Mode

True resumable interactive paging may later use PostgreSQL portals / extended query protocol.

Conceptually:

```text
BEGIN
BIND portal
EXECUTE portal max_rows=N
PortalSuspended
...
EXECUTE portal max_rows=N
```

This is not required for v1.

Portal support requires explicit handling of:

- transaction lifetime;
- connection pinning;
- portal cleanup;
- idle-in-transaction risk;
- cancellation;
- interaction with manual transaction mode.

## Cancellation

Cancellation uses PostgreSQL's query cancellation mechanism and is treated as best-effort.

Cancellation does not make the PostgreSQL session immediately reusable.

After sending `CancelRequest`, the connection remains unavailable until the protocol stream reaches `ReadyForQuery`.

Session activity therefore includes a draining phase:

```text
RUNNING -> CANCELLING -> DRAINING -> IDLE
RUNNING -> CANCELLING -> DRAINING -> FAILED_TRANSACTION
RUNNING -> CANCELLING -> COMPLETED
RUNNING -> FAILED
```

The next statement must not run on that session before `ReadyForQuery`.

## Consequences

### Positive

- accidental huge queries do not automatically consume unbounded disk/network;
- behavior is simple and explicit;
- v1 avoids hidden portal/transaction complexity.

### Negative

- truncated results cannot be resumed exactly;
- users must rerun with a larger limit or use export;
- some advanced workflows will require future portal support.
