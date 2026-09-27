# ADR-006: ClickHouse Transport

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

ClickHouse is commonly accessed over HTTP and naturally supports streaming-oriented result formats.

NimbleDB requires:

- bounded memory;
- explicit `query_id`;
- cancellation;
- typed decoding;
- optional logical session support;
- large-result streaming.

## Decision

The ClickHouse adapter uses HTTP transport with a streaming-friendly binary result format.

Preferred formats include:

```text
RowBinaryWithNamesAndTypes
RowBinary
```

The adapter must not request JSON for large interactive result sets unless a specific feature requires it.


## Stream Completion and Errors

HTTP `200 OK` is not treated as proof that a ClickHouse query completed successfully.

The adapter must distinguish a complete RowBinary stream from a stream that ends with an exception, framing error or unexpected truncation.

If the decoder cannot prove normal completion, the result state is:

```text
FAILED
```

never `COMPLETED`.

This check happens before a result is finalized in `ResultManager`.

## Query Identity

Every ClickHouse query receives a unique `query_id`.

The `query_id` is stored in the QueryHandle and used for:

- cancellation;
- messages/log correlation;
- diagnostics.

## Cancellation

Cancellation is adapter-specific.

The adapter may use:

- query termination by `query_id`;
- HTTP client disconnection when supported/configured;
- a dedicated cancellation command path.

Cancellation remains best-effort.

## Logical Sessions

If a feature requires ClickHouse session state, the adapter uses an explicit:

```text
session_id
session_timeout
```

Requests within the same logical session must be serialized where required by ClickHouse session semantics.

The frontend does not assume that ClickHouse session behavior matches PostgreSQL.

## Transactions

NimbleDB v1 exposes ClickHouse as non-transactional for manual editor transactions.

Experimental transaction support is outside the initial scope.

## Server Safety Limits and Timeouts

For production safety, the adapter supports server-side execution/result guards in addition to NimbleDB's client-side result budget.

Relevant ClickHouse controls include:

```text
max_execution_time
max_result_rows
max_result_bytes
```

Server-side result limits are a secondary safety barrier. NimbleDB's client-side decoded-result threshold remains the product-level rule for `TRUNCATED`.

## Type Decoding

ClickHouse native types are preserved in `ColumnDescriptor`.

Decoding must preserve exact semantics for:

- unsigned integers;
- decimals;
- nullable values;
- arrays;
- tuples;
- maps;
- enums;
- nested types;
- high-precision timestamps.

No exact integer or decimal may be routed through JavaScript `number`.

Because `RowBinaryWithNamesAndTypes` carries recursive ClickHouse type expressions, M1 includes a small `ClickHouseTypeParser` used by the result decoder.

It must understand nested declarations such as:

```text
Map(LowCardinality(String), Nullable(DateTime64(9, 'UTC')))
```

This parser is for result decoding, not for full SQL semantics.

## Consequences

### Positive

- efficient streaming;
- explicit cancellation identity;
- typed decoding;
- correct separation from PostgreSQL session semantics.

### Negative

- HTTP-session behavior requires its own implementation;
- nested ClickHouse types require dedicated decoding and formatting logic.
