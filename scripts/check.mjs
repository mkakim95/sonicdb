import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(file, args) {
  const result = spawnSync(file, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && file.endsWith(".cmd"),
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function generatedSnapshot() {
  const snapshot = new Map();
  function visit(directory) {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else {
        snapshot.set(
          path,
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        );
      }
    }
  }
  visit("src/ipc/generated");
  return snapshot;
}

function regenerateAndCheck(expected) {
  run(process.execPath, ["scripts/generate-ipc.mjs"]);
  const actual = generatedSnapshot();
  const changedFiles = [...new Set([...expected.keys(), ...actual.keys()])]
    .filter((path) => expected.get(path) !== actual.get(path))
    .sort();
  if (changedFiles.length) {
    console.error(
      "Regeneration changed files in src/ipc/generated. Review the generated contracts and rerun the checks:\n" +
        changedFiles.join("\n"),
    );
    process.exit(1);
  }
}

if (process.argv.slice(2).some((argument) => argument !== "--ipc")) {
  console.error("Usage: node scripts/check.mjs [--ipc]");
  process.exit(2);
}

// ts-rs exports run as Rust tests; command contracts consume those bindings.
const generatedBefore = generatedSnapshot();
run("cargo", [
  "test",
  "--manifest-path",
  "src-tauri/Cargo.toml",
  "--locked",
  "export_bindings",
]);
regenerateAndCheck(generatedBefore);
if (process.argv.includes("--ipc")) process.exit(0);

for (const [file, args] of [
  [npm, ["run", "format:check"]],
  [npm, ["run", "check"]],
  [
    "cargo",
    ["fmt", "--manifest-path", "src-tauri/Cargo.toml", "--all", "--check"],
  ],
  ["cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--locked"]],
  [
    "cargo",
    [
      "clippy",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--all-targets",
      "--locked",
      "--",
      "-D",
      "warnings",
    ],
  ],
  [npm, ["run", "test:ui"]],
  [npm, ["run", "test:csp"]],
]) {
  run(file, args);
  // The full Rust suite runs ts-rs export tests again. Normalize its output
  // and verify freshness before later checks can report a clean release.
  if (file === "cargo" && args[0] === "test")
    regenerateAndCheck(generatedBefore);
}
