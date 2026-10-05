# ADR-001: Core Architecture

- **Status:** Accepted
- **Date:** 2026-09-11

## Context

SonicDB is a focused desktop SQL client for PostgreSQL and ClickHouse.

The product goal is not to replicate DataGrip. The goal is to remain responsive on large databases by doing less work by default:

- no eager full-schema introspection;
- no global database indexing;
- no full result-set materialization in JavaScript;
- no background crawling of database metadata;
- no editable result grid in the initial product;
- no support for unrelated database engines.

## Decision

SonicDB will use:

```text
Frontend
  Vue 3
  TypeScript
  CodeMirror 6

Desktop runtime
  Tauri 2

Backend
  Rust

Supported databases
  PostgreSQL
  ClickHouse

Local persistence
  SQLite

Credentials
  OS keychain
```

High-level architecture:

```text
┌───────────────────────────────────────────────┐
│                  Frontend                     │
│                                               │
│ Vue 3                                         │
│ CodeMirror 6                                  │
│ Schema Explorer                               │
│ Result Grid                                   │
│ Messages Panel                                │
│                                               │
│ Holds only:                                   │
│ - UI state                                    │
│ - bounded viewport/read-ahead cache           │
│ - presentation metadata                       │
└──────────────────────┬────────────────────────┘
                       │
                   Tauri IPC
                       │
┌──────────────────────▼────────────────────────┐
│                    Rust                       │
│                                               │
│ SessionManager                                │
│ QueryManager                                  │
│ ResultManager                                 │
│ MetadataManager                               │
│ HistoryManager                                │
│ ExportManager                                 │
│                                               │
│ PostgreSQL adapter                            │
│ ClickHouse adapter                            │
│                                               │
│ Typed result storage                          │
│ Bounded typed result storage                  │
└──────────────────────┬────────────────────────┘
                       │
               PostgreSQL / ClickHouse
```

## Architecture Invariants

1. **No eager introspection.**
2. **Full query results never materialize in JavaScript.**
3. **Rust owns query results.**
4. **Frontend memory for result data is bounded.**
5. **Session semantics are adapter-specific.**
6. **Every running query must be cancellable at database-protocol level where supported.**
7. **Database, filesystem and network operations must never block the UI thread.**
8. **Metadata is lazy, cached and explicitly refreshable.**
9. **Performance is measured by repeatable benchmarks.**
10. **The result grid is read-only except where ADR-008 allows editing.**

## Adapter Boundary

PostgreSQL and ClickHouse do not share identical session or transaction semantics.

The common abstraction exposes capabilities rather than pretending both engines support the same model.

The canonical capability model is defined in [ADR-005: Session Model](ADR-005-session-model.md).

PostgreSQL and ClickHouse adapters implement engine-specific behavior behind a common command surface.

## Non-Goals

The initial architecture excludes:

- MySQL;
- Oracle;
- SQL Server;
- MongoDB;
- Redis client functionality;
- ORM tooling;
- Hibernate tooling;
- ER diagrams;
- UML;
- schema migration tooling;
- Git integration;
- plugin ecosystem;
- AI assistant;
- database-wide indexing;
- visual table designer (admitted by ADR-009 on 2026-10-05);
- stored procedure IDE;
- auto-update infrastructure;
- telemetry;
- cloud synchronization of connections;
- connection sharing between machines.

## Consequences

### Positive

- predictable memory behavior;
- responsive UI on large schemas;
- engine-specific correctness;
- ability to benchmark architectural regressions;
- smaller product scope.

### Negative

- more custom infrastructure in Rust;
- custom result lifecycle;
- custom virtualization behavior;
- autocomplete will initially be weaker than mature IDEs;
- PostgreSQL and ClickHouse require distinct session implementations.

## Product Principle

```text
Do less.
Fetch less.
Keep less.
Block nothing.
```
