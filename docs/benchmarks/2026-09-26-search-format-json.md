# Formatting and retained-result search — 2026-09-26

Reference: Apple M1 Max, 32 GiB RAM, Darwin 24.3.0, Node 26.7.0. Baseline: `4177c3e5aaa3f15681d6954f2ee088fd381432be`; after: the working-tree changes implementing the three selected performance findings. These are local synthetic measurements, without a database or IPC in the Rust timing loop. [Raw measurements](2026-09-26-search-format-json.json).

## SQL formatting

The UI now invokes a lazy, reusable Worker. Cancel terminates parsing; edits, selection changes, tab changes and engine changes invalidate pending output. Formatting still uses the same parser, dialects and transaction, including selection handling and a single undo step.

Formatting is measured separately from applying the returned edit to CodeMirror. A 4 ms timer records main-thread scheduling gaps while the parser works. Each size and mode gets its own fresh WebKit page; one warmup and three measured runs use repeated complete SELECT statements. This measures responsiveness, not a guaranteed frame budget or faster parsing. A prior combined JSON/formatting run is retained in the raw evidence, including its 183 ms Worker-mode scheduling outlier.

| SQL size           | Total p50 before → Worker | Worst main-thread timer gap before → Worker |
| ------------------ | ------------------------: | ------------------------------------------: |
| 99,975 characters  |              193 → 218 ms |                                  198 → 9 ms |
| 999,975 characters |          2,263 → 2,404 ms |                              2,648 → 221 ms |

The 1 MB Worker runs had maximum scheduling gaps of 221, 9 and 9 ms respectively, while hundreds of timer callbacks continued during parsing. Thus the multi-second stall is removed, but occasional long gaps remain; this is not evidence of a strict 16 ms frame budget. Cancellation in the combined run settled within the timer's 1 ms resolution without publishing a result.

## Retained SQL results

Completed rows are shared immutably with a background scan. The result-store mutex is released before scanning values, so viewport reads and cleanup can proceed. New searches supersede old scans, and closing, replacing or evicting a result invalidates its snapshot.

One match bitset is cached for the latest result/set/generation/normalized term. Its allocation is capped at 2 MiB. Repeated navigation reads the bitset without rescanning cell values; the cache does not retain rows. Only one scan runs at a time. It can temporarily retain one retired result set of up to 64 MiB outside the store's accounting until its next cancellation checkpoint, checked every 1,024 cells. A single cell's case conversion is not interrupted midway.

The fixture is 100,000 rows × 50 columns, each cell containing `abcdefgh`, retaining approximately 62.9 MB. Release-optimized Rust module harnesses use two warmups and 20 measured calls. Times exclude result creation. Baseline scans begin near the first cell; cached navigation samples positions across the result.

| Search term                   | Before p50 | First search p50 | Cached navigation p50 |
| ----------------------------- | ---------: | ---------------: | --------------------: |
| `Ж`, absent from ASCII values |  494.56 ms |         25.03 ms |             <0.001 ms |
| `absent`, ASCII miss          |   37.63 ms |         45.45 ms |             <0.001 ms |
| `abc`, every cell matches     |   30.53 ms |         37.51 ms |              0.003 ms |

The non-ASCII improvement comes from rejecting ASCII-only cells without allocating lowercase strings. It does not imply the same speedup for predominantly Unicode values. The first ASCII search costs about 21–23% more to construct an index and check cancellation; subsequent navigation avoids that scan entirely. This tradeoff also removes the long-held global mutex.

## JSON value search

Keys and literal tokens are normalized once per document. Search yields between chunks (at most 32,768 nodes or approximately 6 ms, with time checked every 256 nodes), coalesces typing for 32 ms on large documents and cancels stale work. Match navigation reuses the visible-row list when ancestors are already expanded. The original number/key tokens, duplicate keys and ordering are preserved.

WebKit mounts the actual before/after component, excludes JSON parsing from mount timing, then searches `1`, `12`, `123`, `99999`, and `nomatch`. It checks exact match counts. The after harness waits for search completion and focus/layout updates; its elapsed time includes debounce and yields. One warmup and five measured runs per size:

| Fixture                         | Before search p50 | After search p50 | Worst timer gap before → after | Mount p50 before → after |
| ------------------------------- | ----------------: | ---------------: | -----------------------------: | -----------------------: |
| 10,000 integers                 |             11 ms |             4 ms |                     19 → 12 ms |               22 → 25 ms |
| 150,000 integers, 938,891 bytes |            110 ms |            70 ms |                    151 → 36 ms |              50 → 102 ms |

The large fixture pays an extra 52 ms on initial mount to build normalized strings, and retains those strings for the document's lifetime. Later searches avoid repeated normalization. Initial JSON parsing and full visible-row construction are still synchronous; they are not fixed by this change.

## Verification

- 599 frontend unit tests; 279 Rust tests passed, 98 explicitly ignored live/measurement tests were not run.
- All 229 WebKit UI tests passed, including exact JSON values, duplicate keys, stale searches, Worker cancellation, selection and undo.
- Frontend production build, Rust formatting, scoped Prettier and whitespace checks passed.
- The macOS application bundle built successfully. In that bundle, formatting `select a,b from t;` produced the expected layout; one Undo restored the original SQL. The temporary tab was closed and the test instance exited.
- No live database, native large-document latency or native process-memory measurement was performed.

Scratch runners and original outputs are retained locally under `artifacts/performance-audit-2026-09-26/`: `search.rs`, `search-after.rs`, `responsiveness.mjs`, and `format-isolated.mjs`. Rust was compiled with `rustc --edition=2021 -C opt-level=3` against the project's Serde artifact; the scratch copy changes only the child-module path. Browser runners used a separate Vite server on port 1431. Measurements ran sequentially after tests and compilation ended.
