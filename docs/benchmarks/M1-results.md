# M1 result acceptance method

Run deterministic frontend/cache and Rust checks plus real WebKit rendering:

```sh
npm run check:all
```

Run generated data against disposable PostgreSQL 16 and ClickHouse 26.3:

```sh
bash scripts/test-results-live.sh
```

Docker must be running. The script owns only the containers it creates, binds random loopback ports, and removes those containers on exit. It does not use saved profiles or user databases. Reports are written to `artifacts/results-live/{postgres,clickhouse}.json`; stale reports with those names are cleared before each run. The separate existing connection runner still covers TLS, authentication and macOS Keychain.

The backend tests run the actual adapters through SessionManager. Each engine repeats 100 / 100,000 / 1,000,000 candidate rows three times using generated integers and 32-byte text. Defaults retain at most 100,000 rows / 64 MiB. A separate 256-row fixture with 512 KiB cells reaches the byte cap. Viewports inspect first/middle/final retained rows without replaying SQL. Cancellation is requested only after a separate connection observes the actual query at the server; completion, server absence and subsequent reuse are checked. Release, rerun replacement and closing a populated session must restore retained accounting without stale descriptors.

Frontend stress uses the real cache and Vue grid against a synthetic Tauri boundary. It constructs only requested rectangles, never a million-row array. The 1,000-column/million-row descriptor, repeated two-axis scrolling, stale replies, rerun and close verify deterministic bounds. JSON under `test-results/` records maximum DOM cells, viewport encoded bytes and requests; cumulative transferred bytes are not retained memory. The committed CI workflow is configured to preserve these reports on successful and failed runs; it has never executed.

## Native memory reference

Use an optimized macOS bundle launched through LaunchServices. Keep the tested PID distinct from any existing user instance. Create only temporary profiles targeting owned local fixtures. Start sampling before pressing Run, retain the result briefly, then disconnect and sample again:

```sh
python3 scripts/sample-app-memory.py --self-check
python3 scripts/sample-app-memory.py --pid PID --duration 120 --interval 0.1 --output artifacts/native-results.json
```

The sampler accepts only an explicit PID; it records RSS and physical footprint for that process and every responsibility-attributed helper. Missing WebContent or inaccessible attribution yields null totals, not zero. Its sample maximum is a **sampled peak**, not a continuous allocator high-water mark. Post-release allocator/OS memory need not return instantly to baseline; ResultStore accounting and descriptor invalidation independently prove buffer release.

For manual native reference queries use `SELECT i, repeat('x', 128) AS payload FROM generate_series(1, 1000000) AS i` and `SELECT number, repeat('x', 128) AS payload FROM numbers(1000000)`. Both must show truncation at 100,000 retained rows. Also run a 100-row variant for the small-result footprint target and rerun/disconnect to inspect cleanup. Record hardware, OS/WebKit, release binary identity, sample interval and all missing measurements.

These checks do not measure JS heap directly, first-row paint, scrolling frame p95, remote-network latency or true process peak memory. They establish deterministic frontend storage limits, real database lifecycle behavior, and sampled whole-app memory on the reference machine. The CI workflow is configured locally; remote success requires a pushed run.
