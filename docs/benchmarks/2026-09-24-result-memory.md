# What a retained row costs — 2026-09-24

Reference: MacBookPro18,2, Apple M1 Max, 32 GiB RAM, macOS 15.3.2 (24D81). **Release** builds, no server and no IPC. [Machine-readable evidence](2026-09-24-result-memory.json).

A retained cell was a 32-byte enum plus an allocation of its own. A small integer therefore cost about 48 bytes of bookkeeping to hold three, the byte budget spent itself on that bookkeeping, and the budget undercounted the heap, because it charged a string's capacity while the allocator hands out 16-byte blocks. A row is now one allocation: a `u32` per cell holding its kind and where it ends, then the cells' bytes back to back. The decoders write straight into a reusable row, so no cell allocates on its own.

## Memory, per row, under the default limits (100,000 rows, 64 MiB)

"Heap" is what macOS malloc reports in use for the store, measured by `malloc_zone_statistics` around filling it. "Accounted" is what the byte budget charges.

| Shape | Value bytes | Before: rows / accounted / heap | After: rows / accounted / heap |
|---|---:|---:|---:|
| `int` + 32-char text (the M1 fixture) | 37 | 100,000 / 122 / 133 | 100,000 / 69 / 69 |
| 12 mixed columns (ints, 20-char text, timestamps, some NULL) | 151 | 100,000 / 604 / 731 | 100,000 / 228 / 228 |
| 50 small-int columns | 145 | **37,863** / 1,772 / 2,877 | **100,000** / 368 / 368 |

- **A wide table keeps every row it is allowed.** A 50-column table of small integers used to stop at the 64 MiB byte limit after 37,863 rows while holding 145 bytes of values per row. It now keeps all 100,000 in 35 MiB.
- **The budget now charges what the heap holds.** Before, the heap ran up to 1.6× what was charged, so a result "at" 64 MiB occupied about 100 MiB. After, the two agree to within half a byte per row. Allocator rounding above the 16-byte quantum — macOS rounds allocations past about 1 KiB to 512 bytes — is still not charged, so a row just over that size can cost up to 511 bytes more than it is charged.
- Memory falls 1.9× for the narrow fixture, 3.2× for mixed columns, and 7.8× for the wide one.

## Time

| 100,000 rows, 64 KiB chunks | Before | After |
|---|---:|---:|
| ClickHouse decode only, M1 fixture (p50) | 13.50 ms | 4.36 ms |
| ClickHouse decode only, 6 typed columns (p50) | 42.78 ms | 19.78 ms |
| Decode and store, 6 typed columns | 34.2 ms | 27.8 ms |
| Release that result | 27.0 ms | 3.9 ms |
| Decode and store, 48 typed columns | 54.5 ms for 27,175 rows | 134.1 ms for 83,132 rows |
| Release that result | 50.9 ms | 7.4 ms |

"Before" is `3cff394`, which already had the [decoder fixes](2026-09-24-clickhouse-decode.md). The decode-only figures come from the in-repo measurement. Decode-and-store was timed in a scratch harness that compiled `results.rs` and `clickhouse/binary.rs` unchanged from both commits. The 48-column table now stops at the byte limit because it is holding data — about 800 bytes a row — rather than bookkeeping; per row it costs 1.6 µs against 2.0 µs before.

**A first version was slower, and was not kept.** Packing each row as it arrived, with the decoders still building a string per cell, made insertion six times slower (6 typed columns: 6.0 → 36.6 ms) while making release five times faster. The cost of freeing every cell moved from closing a result onto the query path. Writing cells straight into the stored row removed it.

## What this does not measure

- **No server.** The PostgreSQL path changed the same way — a value is copied once into its row, with no string of its own — but it has not been timed against a server here.
- **Not the application.** The native footprint of a large result, last sampled in [M1](2026-09-12-m1-results.md), has not been retaken.

## Reproducing

```sh
cargo test --manifest-path src-tauri/Cargo.toml --release --lib what_a_retained_row_costs -- --ignored --nocapture --test-threads=1
cargo test --manifest-path src-tauri/Cargo.toml --release --lib what_decoding_a_full_result_costs -- --ignored --nocapture
```

Run the first on its own: the heap counter is process-wide, and a concurrent test inflates it.
