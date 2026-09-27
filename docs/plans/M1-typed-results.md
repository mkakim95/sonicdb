# M1.3 — Typed bounded results

Status: Complete for macOS (backend/API), verified 2026-09-12. User authorized `start M1.3` on 2026-09-12.

Goal: Retain exact PostgreSQL and ClickHouse results in Rust under explicit memory limits, with bounded reads and cleanup.

Authority: accepted ADR-002/003/004/006 and `docs/tasks/M1.md`. Continue in the existing `codex/m1-connections` checkout established for M1.

## Constraints and decisions

- Preserve native types, exact integers/decimals/timestamps, binary values and NULL separately from display. Canonical text/binary is permitted by ADR-002; do not add Arrow solely to wrap text.
- Retain at most 100,000 rows / 64 MiB per query, with a 256 MiB global result budget. Expose validated runtime limits; UI preferences follow separately. Account decoded allocations including containers and metadata. Evict older inactive results explicitly; never silently spill to disk.
- Backend owns result handles, replacement and close cleanup. Multiple PostgreSQL result sets preserve their own columns. Do not rewrite or replay SQL to obtain type metadata.
- ClickHouse uses incremental RowBinaryWithNamesAndTypes and a bounded recursive type parser; no JSON fallback. Unsupported types and malformed/partial/late-error streams fail explicitly. Preserve M1.2 cancellation and session-reuse guarantees.
- IPC returns only result descriptors plus bounded two-dimensional viewport/exact-cell reads. M1.4 owns grid, inspector UI, copy/export and notices.

## Task 1: Backend result pipeline

- [x] Add failing tests for exact values/NULL, native metadata, bounds, eviction, replacement and cleanup.
- [x] Implement the result store and bounded reads; connect ownership to SessionManager and Tauri commands.
- [x] Implement PostgreSQL retention with native type metadata from protocol without another SQL execution.
- [x] Add parser/decoder tests for recursive types, wide integers, decimals, nullable/nested values, timestamps, fragmented input and malformed lengths/types/EOF.
- [x] Implement ClickHouse binary streaming and client-side truncation while preserving cancellation/drain safety.
- [x] Extend live adapter tests to assert actual retained exact values and session reuse after limits.

## Task 2: Integration and verification

- [x] Add frontend IPC types without retaining whole results in Vue/JavaScript; preserve summary controls.
- [x] Review backend behavior against accepted ADRs and resolve findings.
- [x] Run frontend tests/build/WebKit, Rust unit/live tests, formatting/Clippy and desktop build.
- [x] Update README/ROADMAP/M1 tracker with exact delivered behavior and verification limits.

## Review ledger

Task 1 and Task 2 share QueryOutcome and IPC descriptor names: frontend will follow verified backend definitions. All typed values remain backend-owned. No M1.4 UI dependency is introduced.

Ruling: use exact canonical text/binary storage initially where lossless native columnar mapping would require a new dependency; this is allowed by ADR-002 and avoids premature conversion. Cost: greater per-cell memory, covered by decoded-allocation limits and later benchmarks.

## Protocol references

- [PostgreSQL RowDescription fields](https://www.postgresql.org/docs/17/protocol-message-formats.html): retain type OID and modifier from the original response.
- [ClickHouse HTTP exception framing](https://github.com/ClickHouse/clickhouse-docs/blob/main/docs/integrations/interfaces/http.md): scan the response exception tag before RowBinary decode; HTTP 200 and aligned EOF alone do not establish success.

## Intermediate review evidence

- Frontend: 39 unit tests, production build and 19 WebKit tests passed. Independent frontend review found no actionable findings. New coverage includes active-result pin ordering and eviction refresh/display.
- Store/PostgreSQL review identified three P2 issues: initial bookkeeping admission, early Idle publication before descriptor capture, and short RowDescription length validation. All were fixed and scoped rereview passed. Final review also found an unframeable zero-width ClickHouse schema, fixed with a failing/passing regression and clean rereview.

## Final receipt

39 frontend tests, 57 Rust tests, 19 WebKit scenarios and 14 disposable live tests passed. Formatting, Clippy and diff checks passed. Independent reviews and scoped fixes completed with no remaining actionable findings. Final release macOS bundle built; separate editor-ready/clean-exit smoke passed. Exact storage uses text/native binary fallback rather than Arrow; M1.4 UI/export and M1.5 performance acceptance remain open. See the M1 tracker and result mapping document for retained/transient memory limits.
