# M0 benchmark method

## Repeat a reference run

Build the optimized desktop bundle, close other NimbleDB instances, then run:

```sh
npm run build:desktop
npm run bench:startup
```

`build:desktop` also builds `disclaimed-launch`, the small launcher the runner needs on macOS. It is an example target, not a `bin`, because the Tauri bundler copies every `bin` of the package into the shipped `.app`.

The runner starts the release executable once to warm it up, then 20 measured times, sequentially. Each instance writes a sample approximately two seconds after editor readiness and exits. The default report is `artifacts/startup-macos.json`; this directory is ignored by Git. Promote reviewed reference results into this directory with hardware and OS information retained.

The runner measures timing and memory in **two phases**, because no single launch serves both.

- **Timing phase** (1 warmup + `NIMBLEDB_BENCHMARK_RUNS`, default 20) goes through `src-tauri/examples/disclaimed-launch.rs`, which sets the spawn attribute that makes the application its own *responsibility* root — the relationship LaunchServices creates for a Finder launch. Without it the application inherits the runner's root, its WebKit services become unattributable, and startup measures slower than a real launch. The launcher's own exec is inside the measured interval.
- **Memory phase** (1 warmup + `NIMBLEDB_BENCHMARK_MEMORY_RUNS`, default 5, macOS only) launches the bundled `.app` with `open -n -W`, which is what a user does. That spawn attribute alone is not a full LaunchServices launch: a directly spawned process also gets an AppKit `ThemeWidgetControlViewService` helper that a real launch never has, so timing-phase memory overstates a real launch. Timings from this phase include LaunchServices latency and must not be compared with the timing phase.

The runner waits for the timing phase to fully exit before the memory phase starts. Without that wait a departing instance's helper was attributed to the next launch, putting the artifact back into the numbers. The runner also warns if the memory runs do not all see the same helper set.

The report keeps both: `summary` is the timing phase, `memorySummary` is the memory phase, and every target records which phase it came from. On platforms without LaunchServices there is no memory phase and memory falls back to the timing phase.

Environment options:

- `NIMBLEDB_BINARY`: full path to an alternative executable.
- `NIMBLEDB_BENCHMARK_RUNS`: measured timing launches (default 20; 1–100).
- `NIMBLEDB_BENCHMARK_MEMORY_RUNS`: measured memory launches (default 5; 1–100).
- `NIMBLEDB_APP_BUNDLE`: path to the `.app` the memory phase launches.
- `NIMBLEDB_BENCHMARK_REPORT`: destination JSON report.

The harness creates its own temporary per-run output paths and sets `NIMBLEDB_BENCHMARK_OUTPUT` plus `NIMBLEDB_BENCHMARK_LAUNCHED_AT_UNIX_MS` for the child. An absolute output path explicitly enables release diagnostics and automatic benchmark exit. Do not set it for ordinary interactive use. SQL text and credentials are never included in reports.

## Meaning of measurements

- **Process launch → window shown**: wall-clock timestamp immediately before spawning the executable, joined to the native entry timestamp and monotonic show milestone. `show()` and initial focus returning are the native visibility proxy; it does not prove compositor presentation.
- **Process launch → editor ready**: same origin, ending after the actual editor is created, close guards registered and two animation frames passed. Readiness is not a simulated keystroke latency measurement.
- **Native-only milestones**: monotonic intervals starting at the first native main statement; reported separately so process-loader overhead is not hidden.
- **Main RSS**: operating-system resident-memory measurement of the main process, taken after the idle delay.
- **Helper memory**: WebKit services live outside the main process. On macOS the runner attributes every process the kernel holds this instance responsible for and samples each one; `helperProcesses` lists them by name so a report can be audited. If the lookup is unavailable, or if no WebContent process is attributed, helper memory is null, not zero, and the whole-application total is **unverified**.
- **RSS versus footprint**: `totalAttributedRssBytes` sums per-process RSS, which counts memory shared between those processes — mostly the dyld shared cache — once for each process, so it is an upper bound. `totalAttributedFootprintBytes` sums `phys_footprint`, the per-process metric Activity Monitor reports, which excludes shared clean memory and includes compressed pages. On the current macOS reference the two differ by roughly 45 MiB.
- **p50/p95**: nearest-rank percentiles of measured runs, excluding the warmup.

Wall-clock coordination can be affected by system clock corrections. Reference runs should use an idle machine with stable power/thermal conditions. The JSON captures hardware, OS, available runtime versions, source commit and working-tree status.

## Targets and reporting

Compare p95 against initial targets in [PERFORMANCE.md](../architecture/PERFORMANCE.md): window <300ms, editor <500ms, idle app RSS <150MiB. The report evaluates the memory target twice, as `idleRssBytes` and `idleFootprintBytes`, because which metric the target means is still undecided; report both rather than the one that passes. Record deviations; shared-runner timings and RSS do not fail CI. Deterministic functional checks and summary validation may fail CI.

The browser suite inserts SQL of 1KiB, 100KiB and 1MiB via paste, switches tabs and checks that the DOM remains virtualized. It verifies behavior, not the native 100ms interaction budget. Native manual checks and their limitations are recorded in [M0.md](../tasks/M0.md).

Windows startup/RSS and native interaction validation remain outstanding. macOS evidence is not a substitute: WebView2 splits work across its own helper processes, which need a separate attribution mechanism before a whole-application total can be reported there.
