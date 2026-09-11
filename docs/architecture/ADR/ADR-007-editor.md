# ADR-007: SQL Editor

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

The SQL editor is a core interaction surface, but NimbleDB is not an IDE.

A heavyweight editor stack would work against the product's startup and memory goals.

## Decision

NimbleDB v1 uses CodeMirror 6.

Required capabilities:

- SQL syntax highlighting;
- search/replace;
- bracket matching;
- keyboard shortcuts;
- multiple selections;
- diagnostics markers;
- completion API;
- current-statement detection.

Monaco is not permanently rejected, but it is not the initial choice.

Any future replacement must pass the same performance budget.

## Statement Boundary Detection

SQL scripts must not be split with `split(';')`.

The initial tokenizer must correctly recognize at minimum:

```text
'string literals'
"quoted identifiers"
-- comments
/* block comments */
$$ dollar quoted body $$
$tag$ tagged dollar body $tag$
statement separators
```

The tokenizer's primary responsibility is statement boundaries and offsets, not full semantic SQL parsing.

## Error Position Mapping

Errors are mapped from database statement position to editor coordinates using an explicit coordinate mapper.

For PostgreSQL this must account for three coordinate systems:

```text
PostgreSQL Position
  -> 1-based character position

Rust strings
  -> UTF-8 byte offsets

CodeMirror / JavaScript
  -> UTF-16 code-unit offsets
```

The system must preserve statement start offsets when executing selections or one statement from a multi-statement script.

PostgreSQL `InternalPosition` / `InternalQuery` refer to server-side internal SQL and must be shown in error details rather than incorrectly highlighted in the user's editor text.

## Messages Panel

The editor owns a messages area separate from tabular results.

Example:

```text
Results | Messages
```

Messages include:

- PostgreSQL `NOTICE`;
- warnings;
- informational server messages;
- affected row counts;
- execution timing;
- non-tabular statements;
- cancellation state;
- truncation warnings.

## Multi-Statement Execution Semantics

For v1:

1. statements execute sequentially;
2. execution stops on the first error by default;
3. each statement produces a separate result/message entry;
4. DML without rows produces an affected-row message;
5. DDL produces a success/failure message;
6. the user can later opt into "continue on error" as a separate feature.

## DDL Metadata Invalidation

The tokenizer must not be treated as a full SQL resolver.

For v1, successful DDL executed through NimbleDB invalidates metadata conservatively.

Preferred behavior:

```text
DDL detected
  ->
invalidate current schema metadata
```

Precise object-level invalidation is deferred.

DDL performed by other clients is detected only through refresh/TTL mechanisms.

Therefore TTL and manual refresh are primary correctness mechanisms, not merely fallbacks.

## Result Grid Row Height

v1 uses fixed row height.

Multiline/large cell content is truncated in-grid and shown in a dedicated value inspector on demand.

Variable-height rows are outside v1 scope.

## Column Width

Initial width is derived from:

- logical/native type;
- column name;
- a bounded sample from the first loaded result window.

The grid must never scan the entire result to measure column widths.

## Consequences

### Positive

- lightweight editor stack;
- predictable grid virtualization;
- correct statement offsets;
- fast error feedback.

### Negative

- autocomplete starts simpler than mature database IDEs;
- precise DDL invalidation is deferred;
- variable-height grid content is not supported initially.
