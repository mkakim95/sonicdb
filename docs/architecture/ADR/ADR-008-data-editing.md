# ADR-008: PostgreSQL data editing and relation keys

- **Status:** Accepted
- **Date:** 2026-09-25

## Context

Real use against DataGrip exposed two gaps: a table opened from the tree could not be edited, and its keys and foreign keys were not visible or navigable. ADR-001 had made the initial result grid read-only and the roadmap deferred editing and DESIGN L4. The Scope Rule admits work prompted by actual use, so this decision changes those boundaries explicitly.

## Decision

PostgreSQL tables opened through **Open Data** may be edited when they have a primary key, or a valid, non-partial, expression-free unique index whose key columns are all `NOT NULL`. Views and hand-written query results stay read-only. Generated columns and `GENERATED ALWAYS AS IDENTITY` columns cannot be edited. ClickHouse grids stay read-only.

Cell and row changes remain pending in the tab until Submit. Exact original key values are read from Rust's retained result with `result_copy_range`; they are never converted to JavaScript numbers. The frontend constructs escaped PostgreSQL literals and submits one PL/pgSQL `DO` block through that tab's existing `execute_query` session. Every changed row must affect exactly one row, or the block fails atomically. An active user transaction uses a savepoint and recovery; a failed transaction refuses submission. The page is read again after the attempt. The tree shows non-empty **keys**, **foreign keys**, and **indexes** groups before columns; group entries and `metadata_relation` read the live PostgreSQL catalog.

## Consequences

The result grid still retains no full result in JavaScript. Only pending changes and exact key strings cross into the edit model; the invariant that full query results never materialize in JavaScript remains. This path relies on PostgreSQL's `plpgsql` extension and on the tab's query timeout, cancellation, history and Messages behavior. The metadata cache stores the table listing but reads each key group uncached so an `ALTER` becomes visible on expansion.
