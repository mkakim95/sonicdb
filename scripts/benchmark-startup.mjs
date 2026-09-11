import { spawn, execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir, platform, release, arch, cpus, totalmem } from "node:os";
import { summarizeRuns } from "./benchmark-summary.ts";

const isMac = platform() === "darwin";
const positiveCount = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 100)
    throw new Error(`${name} must be 1..100`);
  return value;
};
const count = positiveCount("NIMBLEDB_BENCHMARK_RUNS", 20);
const memoryCount = positiveCount("NIMBLEDB_BENCHMARK_MEMORY_RUNS", 5);
const executable = resolve(
  process.env.NIMBLEDB_BINARY ??
    `src-tauri/target/release/nimbledb${platform() === "win32" ? ".exe" : ""}`,
);
const destination = resolve(
  process.env.NIMBLEDB_BENCHMARK_REPORT ?? "artifacts/startup-macos.json",
);
// Timing and memory need different launches, so each phase uses its own.
//
// Timing: macOS attributes WebKit services to a process's responsibility root,
// and a directly spawned executable inherits this runner's root, which makes
// its services indistinguishable from anything else under it. The disclaiming
// launcher reproduces the root a Finder launch creates while keeping a precise
// origin; its own exec stays inside the measured interval.
//
// Memory: that spawn is still not a full LaunchServices launch, and a directly
// spawned process gets an extra AppKit ThemeWidgetControlViewService helper
// that a real launch does not — RSS no user ever pays. Memory is therefore
// sampled from `open`, the launch a user performs. Its timings carry
// LaunchServices latency and are not comparable with the timing phase; compare
// summary and memorySummary in the report to see the difference each way.
const launcher = isMac
  ? resolve("src-tauri/target/release/examples/disclaimed-launch")
  : null;
if (launcher && !existsSync(launcher)) {
  throw new Error(
    `Missing ${launcher}. Run: cargo build --manifest-path src-tauri/Cargo.toml --release --example disclaimed-launch`,
  );
}
const appBundle = isMac
  ? resolve(
      process.env.NIMBLEDB_APP_BUNDLE ??
        "src-tauri/target/release/bundle/macos/nimbledb.app",
    )
  : null;
if (appBundle && !existsSync(appBundle)) {
  throw new Error(`Missing ${appBundle}. Run: npm run build:desktop`);
}
const command = (file, args) => {
  try {
    return execFileSync(file, args, { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
};
const mib = (value) =>
  value === null || value === undefined
    ? "unavailable"
    : `${(value / 1048576).toFixed(1)} MiB`;

const temporary = await mkdtemp(join(tmpdir(), "nimbledb-benchmark-"));

/** One launch, awaited to exit, returning the sample it wrote. */
async function launch({ phase, index, label, output }) {
  const launchUnixMs = Date.now();
  const env = {
    ...process.env,
    NIMBLEDB_BENCHMARK_OUTPUT: output,
    NIMBLEDB_BENCHMARK_LAUNCHED_AT_UNIX_MS: String(launchUnixMs),
  };
  // `open -n -W` starts a fresh instance through LaunchServices and waits for
  // it; --env is the only way to reach a process it launches.
  const viaOpen = phase === "memory";
  // `open` does not relay the application's stderr, so it is redirected to a
  // file. The application announces its own pid there, which is the only way
  // to identify a LaunchServices-launched instance: it is not our child, and
  // macOS hides its environment.
  const appStderr = `${output}.stderr`;
  const child = viaOpen
    ? spawn(
        "open",
        [
          "-n",
          "-W",
          "--stderr",
          appStderr,
          "--env",
          `NIMBLEDB_BENCHMARK_OUTPUT=${output}`,
          "--env",
          `NIMBLEDB_BENCHMARK_LAUNCHED_AT_UNIX_MS=${launchUnixMs}`,
          appBundle,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
    : spawn(launcher ?? executable, launcher ? [executable] : [], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group so a timeout can reach the launched application
        // and not just the launcher.
        detached: launcher !== null,
      });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr = (stderr + data).slice(-8000);
  });
  child.stdout.resume();
  /** Everything the run reported, wherever its stderr ended up. */
  const reported = () => {
    if (!viaOpen) return stderr;
    try {
      return `${readFileSync(appStderr, "utf8")}${stderr}`.slice(-8000);
    } catch {
      return stderr;
    }
  };
  await new Promise((resolveRun, reject) => {
    const timer = setTimeout(() => {
      const output = reported();
      // End only this measurement's instance. Matching the executable path
      // would also kill instances a person has open, losing their SQL.
      const announced = /\[nimbledb-benchmark\] pid (\d+)/.exec(output);
      if (viaOpen && announced) {
        try {
          process.kill(Number(announced[1]), "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      reject(
        new Error(
          `${label} timed out after 30s${viaOpen && !announced ? " and never announced its pid, so its instance may still be running" : ""}: ${output}`,
        ),
      );
    }, 30000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      code === 0
        ? resolveRun()
        : reject(new Error(`${label} exited ${code ?? signal}: ${reported()}`));
    });
  });
  if (!existsSync(output)) {
    throw new Error(`${label} wrote no sample to ${output}: ${reported()}`);
  }
  const snapshot = JSON.parse(await readFile(output, "utf8"));
  if (
    !Number.isFinite(snapshot.processSpawnToWindowShownMs) ||
    !Number.isFinite(snapshot.processSpawnToEditorReadyMs)
  ) {
    throw new Error(`${label} missing process-launch milestones`);
  }
  console.log(
    `${label}: window ${snapshot.processSpawnToWindowShownMs.toFixed(1)} ms, editor ${snapshot.processSpawnToEditorReadyMs.toFixed(1)} ms, main RSS ${mib(snapshot.mainRssBytes)}, ${snapshot.helperProcesses?.length ?? 0} helper(s) ${mib(snapshot.helperRssBytes)}`,
  );
  return { ...snapshot, phase, warmup: index === 0 };
}

/**
 * Wait until no instance is left and the machine has settled. Starting the
 * memory phase seconds after the timing phase let a departing instance's
 * AppKit helper be attributed to the next launch, which put the very artifact
 * this phase exists to avoid back into its numbers.
 */
let warnedAboutForeignInstance = false;
async function settle() {
  let stillRunning = true;
  for (let attempt = 0; attempt < 30; attempt++) {
    const running = command("pgrep", ["-f", `${appBundle}/Contents/MacOS/`]);
    stillRunning = running !== "unavailable" && running.length > 0;
    if (!stillRunning && attempt > 0) break;
    await new Promise((done) => setTimeout(done, 1000));
  }
  // An instance that outlasts the wait is not ours to close — someone may be
  // working in it. Say so once and measure anyway; its memory is not attributed
  // to these runs, but it does share the machine.
  if (stillRunning && !warnedAboutForeignInstance) {
    warnedAboutForeignInstance = true;
    console.warn(
      "  NOTE: another NimbleDB instance is open. It is left alone, so each run waits for it and shares the machine with it. Close it for a clean reference.",
    );
  }
  await new Promise((done) => setTimeout(done, 4000));
}

async function runPhase(phase, measuredRuns, title) {
  console.log(`\n${title}`);
  const collected = [];
  for (let i = 0; i <= measuredRuns; i++) {
    // Back-to-back launches let a departing instance's AppKit helper be
    // attributed to the next one, so every memory run starts from quiet.
    if (phase === "memory") await settle();
    collected.push(
      await launch({
        phase,
        index: i,
        label: i === 0 ? "  Warmup" : `  Run ${i}/${measuredRuns}`,
        output: join(temporary, `${phase}-${i}.json`),
      }),
    );
  }
  return collected;
}

// Map explicitly: an absent field must become null (unavailable) rather than
// undefined, which would summarize as NaN.
const optional = (value) => (Number.isFinite(value) ? value : null);
const summarize = (phaseRuns) =>
  summarizeRuns(
    phaseRuns.map((run) => ({
      windowShownMs: run.processSpawnToWindowShownMs,
      editorReadyMs: run.processSpawnToEditorReadyMs,
      mainRssBytes: run.mainRssBytes,
      mainFootprintBytes: optional(run.mainFootprintBytes),
      helperRssBytes: optional(run.helperRssBytes),
      helperFootprintBytes: optional(run.helperFootprintBytes),
    })),
    1,
  );
const withinTarget = (metric, target) =>
  metric === null ? null : metric.p95 < target;

try {
  const timingRuns = await runPhase(
    "timing",
    count,
    `Timing phase — ${launcher ? "disclaimed spawn" : "direct spawn"}`,
  );
  let memoryRuns = [];
  if (isMac) {
    memoryRuns = await runPhase(
      "memory",
      memoryCount,
      "Memory phase — LaunchServices (open -n), as a user launches it",
    );
    // The helper set should be identical every run. A run that differs means
    // something outside this launch was attributed to it, so say so rather
    // than averaging it in silently.
    const helperSets = new Set(
      memoryRuns.slice(1).map((run) =>
        (run.helperProcesses ?? [])
          .map((helper) => helper.name)
          .sort()
          .join(","),
      ),
    );
    // Runs that measured different process sets cannot be summarized together,
    // and a reference recorded from them would be quietly wrong.
    if (helperSets.size > 1) {
      throw new Error(
        `Memory runs measured different helper sets, so their totals are not comparable. Retry on a quieter machine.\n    ${[...helperSets].join("\n    ")}`,
      );
    }
  }
  const summary = summarize(timingRuns);
  // On macOS the memory phase is authoritative; elsewhere the timing phase is
  // the only launch available and its memory is used instead.
  const memorySummary = memoryRuns.length ? summarize(memoryRuns) : null;
  const memoryOfRecord = memorySummary ?? summary;
  const report = {
    recordedAt: new Date().toISOString(),
    reference: {
      platform: platform(),
      osRelease: release(),
      architecture: arch(),
      cpu: cpus()[0]?.model,
      logicalCpuCount: cpus().length,
      physicalMemoryBytes: totalmem(),
      node: process.version,
      rust: command("rustc", ["--version"]),
      macOS: isMac ? command("sw_vers", []) : null,
      webKitBundleVersion: isMac
        ? command("/usr/libexec/PlistBuddy", [
            "-c",
            "Print :CFBundleVersion",
            "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist",
          ])
        : null,
      gitCommit: command("git", ["rev-parse", "HEAD"]),
      workingTree: command("git", ["status", "--porcelain"]),
      executable,
      appBundle,
    },
    method: {
      warmupRuns: 1,
      measuredRuns: count,
      measuredMemoryRuns: memoryRuns.length ? memoryCount : 0,
      quantiles: "Nearest rank; warmup excluded",
      idleSample:
        "Approximately 2 seconds after editor ready; see native report",
      clock:
        "Process launch: Date.now immediately before spawn, joined to native SystemTime entry and monotonic milestone deltas. Susceptible to clock adjustment. Native-only elapsed metrics are separate.",
      window:
        "Successful native show() and initial focus calls are a window-shown proxy, not measured compositor paint.",
      timingLaunch: isMac
        ? "Spawned through src-tauri/examples/disclaimed-launch.rs so the application is its own macOS responsibility root, as it is when launched from Finder. The launcher's exec is inside the measured interval."
        : "Spawned directly by this runner.",
      memoryLaunch: isMac
        ? "Launched with `open -n -W`, the launch a user performs, after waiting for the timing phase to fully exit. A directly spawned process gets an extra AppKit ThemeWidgetControlViewService helper that a LaunchServices launch does not, so the timing phase's memory overstates a real launch; compare summary with memorySummary. Timings from this phase include LaunchServices latency and must not be compared with the timing phase."
        : "No LaunchServices equivalent on this platform; memory comes from the timing phase.",
      memory:
        "Sampled across the main process and every process the OS attributes to this instance (macOS: the process-responsibility relationship that also groups WebKit XPC services under their application). null is unavailable, never zero, and one incomplete run makes the whole-application total unknown. The target of record is totalAttributedFootprintBytes, summed phys_footprint, which excludes shared clean pages and so does not double count memory the processes share. totalAttributedRssBytes is kept as supporting evidence: it counts those shared pages once per process, so it reads high, and a widening gap between the two is worth investigating.",
    },
    summary,
    memorySummary,
    targets: {
      windowShownMs: {
        target: 300,
        source: "timing phase",
        p95WithinTarget: summary.windowShownMs.p95 < 300,
      },
      editorReadyMs: {
        target: 500,
        source: "timing phase",
        p95WithinTarget: summary.editorReadyMs.p95 < 500,
      },
      idleFootprintBytes: {
        target: 150 * 1048576,
        source: memorySummary ? "memory phase" : "timing phase",
        metric:
          "Summed phys_footprint of the main process and every attributed helper. Target of record since 2026-09-11; see PERFORMANCE.md section 4",
        p95WithinTarget: withinTarget(
          memoryOfRecord.totalAttributedFootprintBytes,
          150 * 1048576,
        ),
      },
      idleRssBytes: {
        target: 150 * 1048576,
        source: memorySummary ? "memory phase" : "timing phase",
        metric:
          "Summed RSS of the same processes; supporting evidence, not the target of record, because it counts pages shared between them once per process",
        p95WithinTarget: withinTarget(
          memoryOfRecord.totalAttributedRssBytes,
          150 * 1048576,
        ),
      },
    },
    runs: [...timingRuns, ...memoryRuns],
  };
  await mkdir(resolve(destination, ".."), { recursive: true });
  await writeFile(destination, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nSaved ${destination}`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
