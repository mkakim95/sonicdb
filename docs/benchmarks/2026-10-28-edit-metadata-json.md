# Edit relocation, metadata reads and JSON preparation — 2026-10-28

Reference: Apple M1 Max, Darwin 24.3.0, Node 26.7.0 and Playwright WebKit. Baseline: `6d48769985189554c7ee18a938668d7b695b0227`; after: the local changes implementing the three selected performance findings. These measurements are synthetic and exclude a live database and packaged native application. [Recorded measurements](2026-10-28-edit-metadata-json.json).

## Pending edits

Relocation indexes pending updates and deletions by serialized composite key once, then performs one lookup per returned row. The original first-match behavior, original row versions, absent-page drafts and stale-result checks are preserved.

The same scratch Node runner measured the actual Vue store before and after, with immediate mocked key-copy responses. Setup is excluded. Three calls per case:

| Returned rows | Pending edits |             Before |      After |
| ------------: | ------------: | -----------------: | ---------: |
|           500 |           100 |       32.6–35.1 ms | 0.7–1.9 ms |
|           500 |           500 |       97.4–99.9 ms | 3.0–3.2 ms |
|         5,000 |           100 |     355.6–366.5 ms | 1.6–1.8 ms |
|         5,000 |           500 | 1,730.2–1,898.9 ms | 3.2–4.7 ms |

The maintained benchmark uses the same input shapes, one small warmup, ten measured calls and nearest-rank percentiles. The largest case measured 4.20 ms p50 / 4.94 ms p95. Timing is diagnostic, not a CI threshold. A deterministic regression test bounds pending-key serialization independently of returned row count; the original implementation serialized 200 pending keys 380,500 times while relocating 2,000 rows.

Reproduce:

```sh
npx vitest run --config vitest.measure.config.ts tests/bench/table-relocation.measure.ts
```

The report is written to `artifacts/table-relocation-bench.json`.

## PostgreSQL metadata

After resolving a relation, the designer pipelines eight independent catalog reads; ordinary relation metadata pipelines four. Full object search pipelines six or seven groups on the same existing client. Each group is bounded by the remaining hit capacity plus one; merging retains group order, the final hit cap and partial errors. Search can temporarily hold up to seven such bounded group responses.

PostgreSQL still executes statements on the connection in order. The improvement removes avoidable network waits; no live RTT speedup was measured. Fresh reads, SQL, version compatibility and the server's 15-second statement timeout are preserved. The client uses a 15-second inactivity budget, reset by each completed reply, so time spent queued behind successful statements does not consume an individual statement's deadline. A silent batch times out and retains any results already received. Version/table validation remains sequential.

Deterministic tests verify concurrent submission, ordered results, partial errors, hit limits, cancellation and inactivity deadlines. The serialized-reply regression spans longer than one inactivity budget while every reply arrives within the budget after its predecessor.

## JSON value inspection

Sources above 65,536 UTF-16 units are parsed and indexed in a lazy worker. Only the flat index returns, in batches of 2,048 nodes. Replacement and unmount terminate pending work, and partial batches never become visible. Editing postpones preview preparation until JSON is requested. Small values stay inline to avoid worker startup.

The tree computes sparse expanded-subtree sizes and retrieves at most 400 rows for the current page. Locating a page retains its ancestor path and walks successors, avoiding a root traversal for every row. A 50,000-level nesting regression bounds indexed-node access for a distant page; a separate wide-root regression bounds access for 100,000 children. Exact number tokens, duplicate keys, source ordering, folding and search remain covered.

The browser harness mounts the actual inspector with 150,000 integers / 938,891 bytes. A requested 5 ms interval records main-thread scheduling gaps from before mount until the first 400 JSON rows are visible. The recorded cold run took 864 ms overall, including worker startup, parsing, index transfer, rendering and Playwright observation latency. Its largest interval gap was 33 ms. Running the same lexical parser and index builder synchronously in that browser took 111 ms, excluding rendering and IPC. These are different measurement boundaries; the goal is responsiveness, not faster total parsing. WebKit commonly clamps these interval callbacks near 8 ms, and this is not evidence of a strict 16 ms frame budget.

Reproduce the browser measurement:

```sh
npm run test:ui -- tests/ui/json-preparation.spec.ts --grep 'measures actual' --reporter=json
```

The report attaches `json-preparation-timings` with every sampled gap. The recorded gaps are also in the linked measurement file. Large scalar strings and a wide root's child-ID array still require individual structured clones. Native memory and native frame timings have not been measured.

## Verification

- 1,004 frontend unit tests, test type checks and the production build passed.
- 601 Rust tests passed; 157 live or environment-specific tests remained ignored. Rust formatting and Clippy passed.
- The 364 browser scenarios passed across the full run and two clean reruns after concurrent suites collided in their trace-output directory. A further 18 JSON/inspector scenarios passed after the final deep-page change.
- Both production security-policy checks passed, exercising the formatter and JSON workers.
- An independent deterministic comparison of 1,000 mixed JSON trees matched the original visible-row traversal, paged slices and node positions.
- No live database writes, release publication or native package performance measurement was performed.
