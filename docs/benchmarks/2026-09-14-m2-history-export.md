# M2.3 what history and JSON export cost — 2026-09-14

Reference: MacBookPro18,2, Apple M1 Max, 32 GiB RAM, macOS 15.3.2 (24D81). **Release** test binary, no database and no IPC: these measure the store and the writers themselves. [Machine-readable evidence](2026-09-14-m2-history-export.json).

Both numbers answer a question the block's design already committed to. The export one asks what the second format costs against the first. The history one asks what a user pays on every submission once their history is full, because that write happens on the way back from every query they run.

## Exporting 100,000 retained rows

Six columns — an exact `bigint` as text, a name with a quote and a non-ASCII character, a decimal, a note with a comma, a quote and an astral-plane character, a timestamp, and a two-byte binary — with every seventh note a SQL `NULL`. Five rounds.

| | bytes | stream p50 ms | stream max ms | save to disk p50 ms | save max ms |
|---|---:|---:|---:|---:|---:|
| CSV | 13,777,811 | 80.16 | 81.17 | 101.97 | 110.36 |
| JSON | 19,406,343 | 91.74 | 92.62 | 105.06 | 115.24 |

**JSON costs about 14% more time and 41% more space, and neither is a surprise.** The space is the keys: CSV names its columns once, JSON repeats all six on every one of the 100,000 rows. The time is those same keys being written and escaped. In throughput terms that is 1.25M rows/s for CSV and 1.09M rows/s for JSON, or 172 MB/s and 212 MB/s of output written.

**`save` is `stream` plus the file.** The extra 20–25 ms is the temporary file, its `fsync` and the rename — the part that makes a failed export leave the user's chosen destination untouched. It is paid once per export, not per row.

The retained result is bounded at 100,000 rows by [ADR-003](../architecture/ADR/ADR-003-result-lifecycle.md), so the table above is the *worst case* a user can reach through the interactive path: around a tenth of a second either way.

## A full query history

One profile filled to its 2,000-entry cap with realistic 190-byte statements, plus a second profile of 100 entries so every read has rows it must not return. Ten rounds. The whole file is 770 KB.

| | p50 ms | max ms |
|---|---:|---:|
| Open the store (including the 90-day sweep) | 0.25 | 0.47 |
| Append at the cap, with eviction | 1.85 | 1.92 |
| First page, one connection | 0.07 | 0.18 |
| Older page, by cursor | 0.09 | 0.10 |
| First page, all connections | 0.08 | 0.08 |
| Filtered page that matches | 0.07 | 0.08 |
| Filtered page that matches nothing | 0.95 | 1.00 |

**A submission pays about 2 ms for its history entry** — an open plus an append that also runs the eviction. It happens after the query's outcome exists, so it delays the reply rather than the query. On loopback that is *more* than a trivial statement costs: `SELECT 1` through a tunnel measured 0.69 ms in [the M2.2 reference](2026-09-14-m2-ssh.md). Against a query that returns rows, or any database across a network, it disappears; against a tight loop of trivial statements on the same machine it does not, and this is the number to revisit if that ever becomes a complaint. The cost is the commit's `fsync` rather than the eviction, whose window function runs over 2,000 indexed rows.

**Reading is free, and even the worst search is not.** A page comes back in under a tenth of a millisecond. The one measurable read is a filter that matches nothing — 0.95 ms — because that is the case where every stored statement is read, folded to lower case in Rust and scanned. That fold is deliberate: [SQLite folds only ASCII in this build](../tasks/M2.md#what-was-checked-before-the-plan-was-written-not-assumed), so a SQL-side filter would silently miss every non-ASCII match. At 1 ms for the full scan, correctness costs nothing a user can feel.

## What this does not measure

- **The application.** These are library-level timings in a release test binary: no IPC round trip, no rendering, no native Save panel. The dialog's own latency is a page of previews across IPC on top of the numbers above.
- **A real database.** Nothing here involves a server: the export reads a result already in the store, and the history writes are synthetic statements. What a recorded submission costs end to end — including the profile-store read `record` makes — is a live measurement this block has not taken.
- **A disk under pressure.** One `fsync` on an idle SSD. A busy disk moves the append and the save, not the reads.
- **Growth beyond the cap.** The bounds are what keep these numbers flat; the file cannot grow past them without the eviction that is being measured.

## Reproducing

```sh
cargo test --manifest-path src-tauri/Cargo.toml --release --lib what_each_export_format_costs -- --ignored --nocapture
cargo test --manifest-path src-tauri/Cargo.toml --release --lib what_a_full_history_costs -- --ignored --nocapture
```

Both are `#[ignore]` measurements that print one JSON line, so an ordinary suite run does not pay for them.
