# ADR-009: A table designer that produces SQL

- **Status:** Accepted
- **Date:** 2026-10-05

## Context

ADR-001 excluded a visual table designer. Daily use against DataGrip showed the cost: SonicDB shows a table's DDL, but every change to a table is written by hand, while DataGrip edits columns, types, defaults, constraints and indexes in a dialog that previews its SQL. The roadmap's Scope Rule admits work prompted by observed friction, so this decision changes that boundary explicitly.

## Decision

SonicDB offers New Table on a PostgreSQL schema or a ClickHouse database, and Modify Table on a PostgreSQL ordinary or partitioned table that is not a partition, and on a ClickHouse MergeTree-family table. The backend reads the table's structure fresh from the catalog. The frontend diffs the edited draft against it and produces CREATE or ALTER statements. The dialog never runs SQL: it hands the script to a new console tab, optionally running it there through the ordinary Run path, so read-only enforcement, the dangerous-SQL confirmation, history, cancellation and tree invalidation are unchanged. Items the form cannot express exactly are shown by their server definition and can only be renamed or dropped. A table is never dropped and recreated, and `DROP … CASCADE` is never emitted.

## Consequences

The designer is not schema migration tooling, a schema diff or an ER editor; those stay excluded. PostgreSQL scripts run as one implicit transaction; ClickHouse scripts run statement by statement and can stop half applied, which the dialog states before running. `ALTER TABLE … DROP` of a column or partition now needs confirmation everywhere, not only in the designer.
