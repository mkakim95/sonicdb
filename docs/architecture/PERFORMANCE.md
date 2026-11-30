# SonicDB Performance Contract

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

These are macOS warm-start targets and are measured as such. Cold-start results, and results on any platform other than macOS, must be measured before these values become release gates; M0 covers macOS only as of 2026-09-11.

## 3. Interaction Targets

| Metric | Target |
|---|---:|
| Common UI action response | p95 < 100 ms |
| Scroll frame budget | p95 < 16.7 ms |
| First row render after first DB data | < 200 ms |
| Schema node expand from cached metadata | < 100 ms |
| Autocomplete from cached metadata | < 100 ms |

## 4. Memory Targets

Initial engineering targets, measured as **summed physical footprint** across the application process and every helper process the OS attributes to it:

| Scenario | Target |
|---|---:|
| Idle footprint after startup | < 150 MiB |
| One small result open | < 200 MiB |
| Large interactive result | bounded by configured global result-memory budget |
| ResultManager retained bytes after closing result | returns close to pre-result baseline |

### Why footprint and not RSS

These targets were originally written against summed RSS. Measurement on real hardware showed that metric does not describe the application, so it was revised on 2026-09-11 under the revision clause above. The decision and its evidence are recorded in [the macOS reference](../benchmarks/2026-09-11-macos.md).

A WebView application runs as several processes. Summing their RSS counts every page each one maps, so the shared dyld cache and the WebKit and AppKit framework text are counted once per process even though all of them map the same physical pages — pages that are already resident because the rest of the system uses them. On the macOS reference that accounting inflated the total by about 65 MiB, roughly 37%, none of which the machine actually pays for SonicDB.

Physical footprint is the per-process metric Activity Monitor reports. It counts private dirty and compressed memory and excludes shared clean pages, so summing it across the process group does not double count. It is also the closer of the two to ground truth: measured end to end, launching SonicDB costs the machine about 133 MiB and quitting reclaims about 125 MiB, against 109 MiB summed footprint and 175 MiB summed RSS.

This revision changes the metric, not the threshold. It is not a licence to ignore RSS:

- Summed RSS stays in every benchmark report as supporting evidence, and a large or growing gap between the two is a signal to investigate.
- Footprint excludes shared clean pages, so it will not catch a regression that only adds mapped file pages. Growth in the application's own binary or bundled assets has to be watched separately.
- The threshold was set against RSS and is now met with roughly 40 MiB of headroom. Tighten it once M1 shows what an idle session with live connections actually costs.

The invariant is more important than either metric:

> Result-set size must not cause proportional unbounded frontend memory growth.

## 5. Result Memory Budget

The result store defaults to 256 MiB globally, 64 MiB per query and 100,000 retained rows per query. Users can change these in **Settings → Result limits**. The store refuses a lower limit when existing results exceed it.

The result store can evict inactive results to make room for other queries. It retains results in memory and keeps the frontend viewport cache separately bounded.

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
physical footprint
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

The automated test suites (`npm run check:all`) gate deterministic counters and memory accounting where possible:

```text
ResultManager retained bytes
frontend viewport bounds
IPC bytes
metadata request count
decoded row count
open result handles
open database sessions
```

Wall-clock startup, memory, scrolling and paint latency are measured on dedicated reference machines because shared or virtualized runners are too noisy for reliable hard gates.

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
physical footprint
RSS
result RAM
active DB sessions
active queries
IPC bytes/sec
metadata requests
viewport cache hit rate
```

This panel is local-only development tooling and must not imply telemetry collection.
