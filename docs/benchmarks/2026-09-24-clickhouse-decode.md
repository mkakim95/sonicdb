# What decoding a ClickHouse result costs — 2026-09-24

Reference: MacBookPro18,2, Apple M1 Max, 32 GiB RAM, macOS 15.3.2 (24D81). **Release** test binary, no server and no IPC: this measures the RowBinary decoder alone. [Machine-readable evidence](2026-09-24-clickhouse-decode.json).

A result reaches the decoder as HTTP chunks, and the session asks ClickHouse for `buffer_size=65536`, so 64 KiB is the chunk a fast link delivers; 16 KiB stands in for a slower one. Each figure decodes 100,000 rows, nine rounds, and drops every row as it is emitted, so nothing but decoding is timed.

| 100,000 rows | Chunk | Before p50 / max ms | After p50 / max ms |
|---|---:|---:|---:|
| Narrow — `UInt64`, 32-byte `String` (the M1 fixture) | 16 KiB | 36.27 / 39.02 | 14.59 / 17.00 |
| | 64 KiB | 69.37 / 70.65 | 13.50 / 14.30 |
| Typed — `UInt64`, `Int32`, `DateTime`, `Decimal(18, 2)`, `String`, `Int8` | 16 KiB | 118.90 / 127.95 | 42.96 / 43.41 |
| | 64 KiB | 151.55 / 152.54 | 42.78 / 43.78 |

**Two costs were removed, and each explains one pattern in the "before" column.**

- **Before, a bigger chunk was slower.** After every row the decoder dropped the bytes it had read from the front of its buffer, which moves everything behind them. A 64 KiB chunk of 41-byte rows holds about 1,600 rows, so the rest of the chunk was copied about 1,600 times — quadratic in the rows a chunk holds, and worse the faster the link. Rows are now read forward from an offset and the consumed prefix is dropped once per chunk. After the change, chunk size no longer matters.
- **Before, typed rows cost three times as much as narrow ones of the same size.** Every `Int`, `Date`, `DateTime` and `Decimal` was formatted by the routine that exists for 128- and 256-bit values: digit by digit, with three allocations per value. Widths up to 64 bits now go through a native integer; 128 and 256 bits keep the exact routine.

## What the numbers mean, and what they do not

- **Decoding only.** No server, no socket, no `ResultStore`: storing a row, and everything the network does, comes on top. The [M1 native run](2026-09-12-m1-results.md) retained 100,000 ClickHouse rows in 344 ms end to end; on loopback, where the server outruns the client, the decoder is on that path, and this change removes about 55 ms of it for the narrow fixture and about 110 ms for the typed one. Over a network, the network dominates.
- **Output is unchanged.** A test compares the native path against the exact routine on the edges of every width at or below 64 bits and on 2,000 pseudo-random values per width, signed and unsigned. A second test decodes 20,000 rows fed whole, in pieces straddling the decoder's own 64 KiB split, in 4,093-byte pieces and in 7-byte pieces, and stopped mid-chunk. Each test was observed failing against a deliberately broken copy of its change: no sign extension, and a consumed prefix that was never dropped.
- **PostgreSQL is not affected.** Its rows arrive as text and take a different path.

## Reproducing

```sh
cargo test --manifest-path src-tauri/Cargo.toml --release --lib what_decoding_a_full_result_costs -- --ignored --nocapture
```

The test is `#[ignore]` and prints one JSON line, so an ordinary suite run does not pay for it. The "before" figures were taken with the same test on `eb28e3a`, before the decoder was changed.
