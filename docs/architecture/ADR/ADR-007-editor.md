# ADR-007: SQL Editor

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

The SQL editor is a core interaction surface, but SonicDB is not an IDE.

A heavyweight editor stack would work against the product's startup and memory goals.

## Decision

SonicDB v1 uses CodeMirror 6.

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

## Completion

Amended 2026-09-25.

Completion stays inside CodeMirror 6 and its compact popup. There is no language server, no remote or AI suggestion, and no settings screen. It never executes the user's SQL or any EXPLAIN or PREPARE of it, and it reads nothing but the catalog.

- **Dialect per engine.** PostgreSQL uses lang-sql's `PostgreSQL` dialect. ClickHouse has its own, defined with `SQLDialect.define`:
  - identifiers quoted with `"` or `` ` ``, case preserved;
  - backslash escapes and `$tag$` heredocs;
  - comments: `--`, `/* */` and `#`.

  lang-sql reads every `#` as a comment, which is wider than ClickHouse's `# `/`#!`. It is accepted because a bare `#` is invalid ClickHouse outside a literal, and the narrower reading lets the `'` in `# it's` swallow the rest of a script. The dialect sits in the editor's language compartment, keyed by engine and catalog loader. Switching it is an effects-only transaction: no text change, no undo step, selection and scroll kept.
- **Local words** — keywords, types and functions — come from small lists kept in `src/editor/sqlBuiltins.ts`. They never wait on the catalog, and they are not claimed to be any server version's complete list.
- **Statement analysis** (`src/editor/completionContext.ts`) is local and bounded.
  - It has its own dialect-aware lexer and splits statements at every `;` outside comments, literals and quoted names, as Run does.
  - It works on unfinished SQL and tokenizes only the active statement.
  - It finds the query block, the clause, the qualifier chain and the scope: FROM/JOIN items, DML targets, subquery shadowing, PostgreSQL-only correlated visibility, CTE visibility per level, and CTE/derived projections.
  - Beyond 100,000 UTF-16 units in the statement or 32 nested blocks it gives up and says so.
  - Where the SQL does not say, the mode is `none`: no catalog names, rather than a guessed table's columns.
- **Insertion** replaces only the name being typed, in UTF-16 positions. It quotes by engine rules (`quoteIdentifier`), plus a reserved-word list, and finishes a quote the user opened.
- **Catalog** (`src/metadata/completionCatalog.ts`) reads through the metadata connection only, never the tab's SQL session.
  - **Keys:** answers are keyed by engine, profile, route (`targetKey`) and the effective database. The search path decides resolution, not the cache key.
  - **Reads:** one schema's relations or one relation's columns at a time, on demand.
  - **Bounds:** 15-minute TTL, served stale while re-read; LRU of 100 databases and 500 column listings; at most 16 relations' columns per attempt; two reads in flight per profile; a 2-second deadline per attempt.
  - **Invalidation:** bumps a per-profile generation, so a late answer lands nowhere, and gives the editor a new loader.
  - **Stale lists:** a list is dropped if the editor has moved to another configuration, or if the statement changed outside the typed name while it was read.
- **Session context** comes from the server after each statement, never from the text.
  - PostgreSQL re-reads `current_schemas(false)` on the tab's own connection while idle or after a user query. During an active transaction, SET/RESET, SHOW, savepoints and transaction-control commands defer that read so completion cannot acquire a snapshot before the user chooses the isolation level. Path or role changes invalidate the previous path; only qualified names are completed until the next user query confirms it.
  - ClickHouse reads `currentDatabase()` back after a statement that may contain `USE`, and reports it as the snapshot's `currentDatabase`. This is kept apart from where history says the statement ran.
  - While that database is unknown, unqualified names are not resolved.

Not covered, by decision:

- temporary tables and uncommitted DDL of the tab's own session, which the metadata connection cannot see;
- external DDL before Refresh or TTL;
- `SET ROLE` and parser settings;
- type inference, JOIN construction, `*` expansion into the text, argument hints and server-specific function discovery.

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

For v1, successful DDL executed through SonicDB invalidates metadata conservatively.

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

- completion covers a bounded SQL subset and says when it is partial; it is not a full analyser like a mature database IDE's;
- precise DDL invalidation is deferred;
- variable-height grid content is not supported initially.
