import { spawn, execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir, platform, release, arch, cpus, totalmem } from "node:os";
import { summarizeRuns } from "./benchmark-summary.ts";

const count = Number(process.env.NIMBLEDB_BENCHMARK_RUNS ?? 20);
if (!Number.isInteger(count) || count < 1 || count > 100)
  throw new Error("NIMBLEDB_BENCHMARK_RUNS must be 1..100");
const executable = resolve(
  process.env.NIMBLEDB_BINARY ??
    `src-tauri/target/release/nimbledb${platform() === "win32" ? ".exe" : ""}`,
);
const destination = resolve(
  process.env.NIMBLEDB_BENCHMARK_REPORT ?? "artifacts/startup-macos.json",
);
const command = (file, args) => {
  try {
    return execFileSync(file, args, { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
};
const temporary = await mkdtemp(join(tmpdir(), "nimbledb-benchmark-"));
const runs = [];
try {
  for (let i = 0; i <= count; i++) {
    const output = join(temporary, `run-${i}.json`);
    const launchUnixMs = Date.now();
    const child = spawn(executable, [], {
      env: {
        ...process.env,
        NIMBLEDB_BENCHMARK_OUTPUT: output,
        NIMBLEDB_BENCHMARK_LAUNCHED_AT_UNIX_MS: String(launchUnixMs),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(-8000);
    });
    child.stdout.resume();
    await new Promise((resolveRun, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Run ${i} timed out after 30s: ${stderr}`));
      }, 30000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        code === 0
          ? resolveRun()
          : reject(new Error(`Run ${i} exited ${code ?? signal}: ${stderr}`));
      });
    });
    const snapshot = JSON.parse(await readFile(output, "utf8"));
    if (
      !Number.isFinite(snapshot.processSpawnToWindowShownMs) ||
      !Number.isFinite(snapshot.processSpawnToEditorReadyMs)
    ) {
      throw new Error(`Run ${i} missing process-launch milestones`);
    }
    runs.push({ ...snapshot, warmup: i === 0 });
    console.log(
      `${i === 0 ? "Warmup" : `Run ${i}/${count}`}: window ${snapshot.processSpawnToWindowShownMs.toFixed(1)} ms, editor ${snapshot.processSpawnToEditorReadyMs.toFixed(1)} ms, main RSS ${(snapshot.mainRssBytes / 1048576).toFixed(1)} MiB`,
    );
  }
  const summary = summarizeRuns(
    runs.map((run) => ({
      ...run,
      windowShownMs: run.processSpawnToWindowShownMs,
      editorReadyMs: run.processSpawnToEditorReadyMs,
    })),
    1,
  );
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
      macOS: platform() === "darwin" ? command("sw_vers", []) : null,
      webKitBundleVersion:
        platform() === "darwin"
          ? command("/usr/libexec/PlistBuddy", [
              "-c",
              "Print :CFBundleVersion",
              "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist",
            ])
          : null,
      gitCommit: command("git", ["rev-parse", "HEAD"]),
      workingTree: command("git", ["status", "--porcelain"]),
      executable,
    },
    method: {
      warmupRuns: 1,
      measuredRuns: count,
      quantiles: "Nearest rank; warmup excluded",
      idleSample:
        "Approximately 2 seconds after editor ready; see native report",
      clock:
        "Process launch: Date.now immediately before spawn, joined to native SystemTime entry and monotonic milestone deltas. Susceptible to clock adjustment. Native-only elapsed metrics are separate.",
      window:
        "Successful native show() and initial focus calls are a window-shown proxy, not measured compositor paint.",
      memory:
        "Main-process RSS plus attributable descendant WebView RSS where available. null is unavailable, never zero; shared/XPC WebKit services may be unassignable. No full-app RSS compliance claim when attribution is incomplete.",
    },
    summary,
    targets: {
      windowShownMs: {
        target: 300,
        p95WithinTarget: summary.windowShownMs.p95 < 300,
      },
      editorReadyMs: {
        target: 500,
        p95WithinTarget: summary.editorReadyMs.p95 < 500,
      },
      idleRssBytes: {
        target: 150 * 1048576,
        p95WithinTarget:
          summary.totalAttributedRssBytes === null
            ? null
            : summary.totalAttributedRssBytes.p95 < 150 * 1048576,
      },
    },
    runs,
  };
  await mkdir(resolve(destination, ".."), { recursive: true });
  await writeFile(destination, JSON.stringify(report, null, 2) + "\n");
  console.log(`Saved ${destination}`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
