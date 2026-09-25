# SQL completion latency — 2026-09-25

Reference: MacBookPro18,2, Apple M1 Max (10 cores), 32 GiB RAM, macOS 15.3 (Darwin 24.3.0), Node v26.7.0. [Machine-readable evidence](2026-09-25-completion.json).

## What was measured

The editor's two completion sources, run the way CodeMirror runs them, on the SQL below. Each figure is one completion attempt: statement analysis, the catalog source's reads and its option list. It does not include CodeMirror's own filtering and sorting, painting the popup, or the IPC round trip to the backend.

- **Catalog:** one PostgreSQL database, 5 schemas × 300 tables × 30 columns, `search_path` = `public`.
- **Statement:** a 430-character query with a CTE over `o.*` and a join, a subquery, two more joins and a string holding `; FROM x`.
- **Documents:** that statement alone, and the same statement in the middle of a 200 KB script (1,800 other statements) and of a 1 MB script (9,000 other statements).
- **Cache:**
  - **Warm:** the catalog already holds the listings.
  - **Cold:** a fresh catalog on every attempt, backed by a fake server that answers at once. Cold figures are therefore this code's own cost. On a real server each read also costs its listing time, measured in [2026-09-14-m2-metadata.md](2026-09-14-m2-metadata.md): about 2–3 ms for schema names and 5–12 ms for a table or column listing, p50, against localhost containers.

Runs per row: 200 attempts, or 60 for the 1 MB script, after one untimed attempt.

## Results

| Document | Scenario | Cache | Catalog reads | p50 ms | p95 ms | max ms |
|---|---|---|---:|---:|---:|---:|
| statement | local keywords (`WHERE co\|`) | — | 0 | 0.00 | 0.01 | 0.04 |
| statement | alias columns (`t3.\|`) | warm | 0 | 0.11 | 0.19 | 0.30 |
| statement | alias columns (`t3.\|`) | cold | 3 | 0.07 | 0.16 | 4.87 |
| statement | unqualified, 3 relations + CTE (`SELECT \|`) | warm | 0 | 0.09 | 0.14 | 0.38 |
| statement | unqualified, 3 relations + CTE (`SELECT \|`) | cold | 5 | 0.10 | 0.12 | 0.41 |
| statement | CTE with `alias.*` (`r.\|`) | warm | 0 | 0.05 | 0.05 | 0.32 |
| statement | CTE with `alias.*` (`r.\|`) | cold | 3 | 0.06 | 0.08 | 0.21 |
| statement | relations after FROM (`JOIN \|`) | warm | 0 | 0.11 | 0.13 | 0.44 |
| statement | relations after FROM (`JOIN \|`) | cold | 2 | 0.11 | 0.14 | 0.32 |
| script, 200 KB | local keywords | — | 0 | 0.00 | 0.00 | 0.01 |
| script, 200 KB | alias columns | warm / cold | 0 / 3 | 4.24 / 4.28 | 4.49 / 4.66 | 5.53 / 5.42 |
| script, 200 KB | unqualified, 3 relations + CTE | warm / cold | 0 / 5 | 4.29 / 4.29 | 4.47 / 4.57 | 4.82 / 4.75 |
| script, 200 KB | relations after FROM | warm / cold | 0 / 2 | 4.31 / 4.31 | 4.59 / 4.62 | 4.99 / 4.78 |
| script, 1 MB | local keywords | — | 0 | 0.00 | 0.00 | 0.00 |
| script, 1 MB | alias columns | warm / cold | 0 / 3 | 20.95 / 20.98 | 21.33 / 21.87 | 21.57 / 22.31 |
| script, 1 MB | unqualified, 3 relations + CTE | warm / cold | 0 / 5 | 21.05 / 21.04 | 21.52 / 21.31 | 34.70 / 21.71 |
| script, 1 MB | relations after FROM | warm / cold | 0 / 2 | 21.16 / 21.05 | 21.68 / 21.34 | 22.76 / 22.02 |

The CTE row is omitted for the scripts here; it follows the same pattern and is in the JSON.

## What the numbers mean, and what they do not

- **Every local and warm-cache figure is far inside the 100 ms guide for p95.** The guide is a reference on this machine, not a guaranteed SLA. Nothing in CI asserts a wall-clock time.
- **The script's size is the only thing that grows the cost, and it grows linearly.** Five times the text costs five times the time. Finding the statement boundaries scans the whole document, and reading the document into a string does too; only the active statement is tokenized. `tests/completion-large-script.test.ts` asserts that part by counting tokens, and that the catalog is read once however often completion is asked.
- **Local keywords never wait for the catalog**, and the catalog source never waits on a keystroke for more than its 2-second deadline.
- **A cold attempt's real cost is its reads.** Alias completion makes 3 reads: schema names, the path schema's tables, and one column listing. The unqualified case with three relations makes 5. At most two run at once per profile.
- **These are Node timings of the same modules the app loads, not WebKit timings.** Node's JIT and WebKit's differ; treat the figures as the order of magnitude.

## Reproducing

```sh
NIMBLEDB_COMPLETION_REPORT="$PWD/artifacts/completion-bench.json" npm run bench:completion
```

The measurement is `tests/bench/completion.measure.ts`, run through `vitest.measure.config.ts` so it is never part of `npm run test`. Promote a reviewed report into this directory with the hardware line kept.
