# NimbleDB Performance Contract

This document defines measurable engineering targets. Values may be revised when real hardware benchmarks show that an initial target is unrealistic.

## 1. Reference Principle

"Fast" is not accepted as a qualitative requirement.

Every core performance claim must have:

- a benchmark;
- a reproducible dataset;
- a reference machine;
- a tracked historical result.

## 2. Startup Targets

Initial targets:

| Metric | Target |
|---|---:|
| Native window visible, warm start | < 300 ms |
| Editor accepts input, warm start | < 500 ms |
| Empty workspace usable, warm start | < 500 ms |

Cold Windows/WebView2 results must be measured before these values become release gates.

## 3. Interaction Targets

| Metric | Target |
|---|---:|
| Common UI action response | p95 < 100 ms |
| Scroll frame budget | p95 < 16.7 ms |
| First row render after first DB data | < 200 ms |
| Schema node expand from cached metadata | < 100 ms |
| Autocomplete from cached metadata | < 100 ms |

## 4. Memory Targets

Initial engineering targets:

| Scenario | Target |
|---|---:|
| Idle RSS after startup | < 150 MiB |
| One small result open | < 200 MiB |
| Large interactive result | bounded by configured global result-memory budget |
| ResultManager retained bytes after closing result | returns close to pre-result baseline |

The exact absolute idle RSS target may vary by OS/WebView implementation.

The invariant is more important:

> Result-set size must not cause proportional unbounded frontend memory growth.

## 5. Result Memory Budget

Default global result-memory budget proposal:

```text
256 MiB
```

This value is provisional.

When exceeded, inactive result handles may be evicted in v1.

Frontend viewport cache remains separately bounded.

Automatic spill-to-disk is deferred.

## 6. Interactive Fetch Safety

Initial proposal:

```text
max automatic rows: 100,000
max automatic result bytes: 64 MiB
```

Whichever threshold is hit first truncates the interactive query result and triggers cancellation.

`max automatic result bytes` is measured from decoded result buffers retained by `ResultManager` and is checked after each completed decode batch.

These values must be configurable.

## 7. Benchmark Scenarios

### Schema scale

- 10 schemas;
- 10,000 tables;
- 50,000 tables;
- 500-column table;
- 1,000-column table.

### Result scale

- 100 rows;
- 100,000 rows;
- 1,000,000 rows;
- 10,000,000 rows for export-only tests.

### SQL editor

- 1 KiB SQL;
- 100 KiB SQL;
- 1 MiB SQL.

### Network

- localhost;
- 20 ms RTT;
- 100 ms RTT;
- 300 ms RTT;
- SSH tunnel.

## 8. Metrics

Track at minimum:

```text
startup time
editor ready time
RSS
Rust heap if available
frontend heap
schema expand latency
metadata query count
autocomplete latency
query first-byte latency
first-row paint
rows/sec decoded
result viewport latency
scroll FPS
export throughput
cleanup time
cancel request -> ReadyForQuery latency
IPC viewport transfer bytes and latency
```

## 9. Performance Regression Policy

CI gates deterministic counters and memory accounting where possible:

```text
ResultManager retained bytes
frontend viewport bounds
IPC bytes
metadata request count
decoded row count
open result handles
open database sessions
```

Wall-clock startup, RSS, scrolling and paint latency are measured on dedicated reference machines because shared CI runners are too noisy for reliable hard gates.

Each reference benchmark records:

- hardware;
- OS;
- runtime/WebView version;
- dataset;
- p50/p95 where applicable.

A feature cannot claim compliance with architecture Rule 9 until the affected path has a repeatable benchmark.

## 10. Development Performance Panel

Development builds may display:

```text
RSS
result RAM
active DB sessions
active queries
IPC bytes/sec
metadata requests
viewport cache hit rate
```

This panel is local-only development tooling and must not imply telemetry collection.
