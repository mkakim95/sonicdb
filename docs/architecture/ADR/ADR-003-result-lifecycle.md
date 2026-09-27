# ADR-003: Result Lifecycle

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

A read-only SQL client can easily consume gigabytes of RAM if many open tabs retain large result sets.

NimbleDB v1 must bound memory without introducing disk-backed result persistence before it is proven necessary.

## Decision

Result lifetime and memory lifetime are separate, but **automatic spill-to-disk is deferred from v1**.

v1 keeps interactive results in Rust memory under a global budget.

```text
ResultHandle
    |
    +-- bounded Rust result buffers
    |
    +-- bounded frontend viewport cache
```

## Result States

```text
RUNNING
CANCELLING
COMPLETED
CANCELLED
FAILED
TRUNCATED
EVICTED
```

`CANCELLING -> COMPLETED` is legal because cancellation is inherently racy.

## Ownership

A result is normally owned by one editor/result tab.

Closing the owning tab releases the result.

## Memory Budget

NimbleDB uses a global result-memory budget.

When the budget is exceeded, old inactive results may be evicted using an LRU-style policy.

The UI must make eviction explicit:

```text
Result data was evicted to keep memory bounded.

[Rerun query]
```

Active/visible results should be preferred over inactive results during eviction.

## No Automatic Spill in v1

v1 does not automatically write interactive query results to temporary disk files.

This intentionally avoids adding:

- sensitive production-data persistence;
- temp-file permissions and cleanup;
- disk quotas;
- crash-recovery complexity.

Disk-backed results may be introduced later under a separate security and lifecycle decision if real usage justifies them.

## Frontend Cache

The frontend holds only a bounded two-dimensional viewport/read-ahead window.

Scrolling inside the cache does not require IPC.

Approaching the edge prefetches another bounded block.

## Copy Semantics

Large copy operations are `ResultManager` operations.

The frontend sends a selection descriptor:

```text
copy_selection(
  result_id,
  row_range,
  column_range,
  format
)
```

Small selections may use frontend data only when all selected cells contain complete values.

If any selected cell has `truncated = true`, copy must use `ResultManager`.

## Consequences

### Positive

- predictable v1 memory use;
- no production result data silently written to temp storage;
- large copy operations bypass JavaScript;
- less lifecycle complexity in the first usable version.

### Negative

- an old inactive result can be evicted;
- very large interactive results are truncated instead of persisted;
- disk-backed result exploration remains a future feature.
