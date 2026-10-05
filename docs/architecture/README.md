# SonicDB Documentation

## Architecture Decision Records

- [ADR-001 Core Architecture](ADR/ADR-001-core-architecture.md)
- [ADR-002 Result Type System](ADR/ADR-002-result-type-system.md)
- [ADR-003 Result Lifecycle](ADR/ADR-003-result-lifecycle.md)
- [ADR-004 PostgreSQL Large Results](ADR/ADR-004-postgres-large-results.md)
- [ADR-005 Session Model](ADR/ADR-005-session-model.md)
- [ADR-006 ClickHouse Transport](ADR/ADR-006-clickhouse-transport.md)
- [ADR-007 SQL Editor](ADR/ADR-007-editor.md)
- [ADR-008 Data Editing](ADR/ADR-008-data-editing.md)
- [ADR-009 Table Designer](ADR/ADR-009-table-designer.md)

## Living Documents

- [DESIGN.md](DESIGN.md)
- [PERFORMANCE.md](PERFORMANCE.md)
- [ROADMAP.md](../../ROADMAP.md)


## v2-minimal note

This revision intentionally changes only correctness-critical architecture points:

- one canonical capability model;
- two-dimensional result viewport;
- lossless type fallbacks;
- PostgreSQL `DRAINING` / failed-transaction handling;
- ClickHouse incomplete-stream failure detection;
- TLS/timeouts;
- deterministic performance gates;
- automatic spill-to-disk deferred from v1.

Advanced features remain deferred to keep the project small.
