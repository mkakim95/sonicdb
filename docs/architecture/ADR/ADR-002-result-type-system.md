# ADR-002: Result Type System

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

PostgreSQL and ClickHouse expose data types that cannot be safely represented as JavaScript primitives.

Examples:

### PostgreSQL

- `bigint`;
- `numeric` / `decimal`;
- arrays;
- `jsonb`;
- `uuid`;
- ranges;
- multiranges;
- composite values;
- `bytea`;
- timestamps with time zone;
- extension-defined types.

### ClickHouse

- `Int64`;
- `UInt64`;
- `Int128` / `UInt128`;
- `Int256` / `UInt256`;
- `Decimal`;
- `Nullable`;
- `LowCardinality`;
- `Array`;
- `Tuple`;
- `Map`;
- `Nested`;
- `DateTime64`;
- `Enum`.

A query result must preserve exact values in the Rust backend without silently coercing them to JavaScript `number`.

## Decision

NimbleDB separates:

1. **native database type**
2. **physical internal representation**
3. **display representation**

Conceptually:

```rust
struct ColumnDescriptor {
    name: String,
    native_type: String,
    native_type_id: NativeTypeId,
    logical_type: LogicalType,
    nullable: bool,
}
```

`native_type` preserves the original database declaration, for example:

```text
numeric(38,10)
tstzrange
LowCardinality(String)
Nullable(DateTime64(9))
```

## Internal Representation

Apache Arrow is the preferred internal columnar representation **only when the mapping is lossless**.

Implementation status: M1 delivered only the exact canonical text/binary path below. Arrow storage is unimplemented, because no type delivered in M1 needed it to stay lossless. This records what exists; it does not reverse the decision. See [the M1 mappings](../M1-result-mappings.md).

Typical mappings:

```text
PostgreSQL bigint                 -> Arrow Int64
ClickHouse UInt64                 -> Arrow UInt64
constrained finite Decimal        -> Arrow Decimal128/Decimal256 when precision fits
Array                              -> Arrow List
Tuple/composite                    -> Arrow Struct when representable
Nullable                           -> Arrow validity bitmap
bytea                              -> Arrow Binary
uuid                               -> fixed-size binary or canonical text representation
```

Arrow is a **physical representation**, not the source of truth for database semantics.

The original native type is always retained.

If a value cannot be represented losslessly in Arrow, NimbleDB falls back to an exact canonical text or binary representation rather than coercing the value.

Important fallbacks include:

```text
PostgreSQL unconstrained numeric
PostgreSQL numeric NaN / Infinity / -Infinity
PostgreSQL timestamps outside the chosen Arrow timestamp range
PostgreSQL timestamp infinity / -infinity
ClickHouse Int256 / UInt256 when no exact Arrow representation is available
engine-specific or extension-defined types
```

For `timestamptz`, the stored value and display timezone are separate concerns. By default NimbleDB renders using the PostgreSQL session `TimeZone`; UTC/local/custom display modes may be added as settings.

## Unsupported / Engine-Specific Types

If a database type cannot be represented semantically without loss, NimbleDB must preserve it as one of:

- binary;
- UTF-8 canonical text;
- structured engine-specific representation.

It must never silently convert exact values through floating-point `number`.

## JavaScript Boundary

The result grid does not require JavaScript to own exact numeric primitives.

For viewport transport, Rust may send display-ready values plus lightweight metadata.

Example conceptual cell batch:

```text
values
null bitmap
truncated bitmap
column descriptors
```

Exact values remain in the Rust-side result store.

This avoids problems with:

- JavaScript `number` precision;
- `UInt64`;
- `Decimal`;
- `DateTime64(9)`;
- nested types.

## NULL Semantics

`NULL` must be distinct from:

- empty string;
- numeric zero;
- empty array;
- empty object.

The wire format must carry nullability separately from rendered text.

The grid must visually distinguish `NULL`.

## Display Formatting

Display formatting is a presentation concern.

Examples:

```text
UInt64      -> 18446744073709551615
Decimal     -> 123456789012345.123456
DateTime64  -> 2026-09-11 00:01:02.123456789
Array       -> [1, 2, 3]
Map         -> {"a":1,"b":2}
```

Formatting must not mutate the stored value.

## Copy and Export

Copying large selections and exporting data must use the Rust-side typed result store.

Frontend-rendered strings are not the authoritative export source.

If any selected viewport cell is truncated for display, copy must use the Rust-side exact value rather than the truncated frontend string.

## Consequences

### Positive

- exact numeric values are preserved;
- JavaScript precision limitations do not leak into the data model;
- Arrow enables efficient in-memory batches;
- Arrow-based spill/export paths remain possible;
- DB-specific types remain inspectable.

### Negative

- mapping logic is database-specific;
- some extension/custom types may degrade to binary or text;
- display formatting becomes an explicit subsystem.

## Follow-up

Detailed native-to-logical mappings belong in implementation documentation rather than this ADR.
