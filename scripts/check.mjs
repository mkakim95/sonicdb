import { spawnSync } from "node:child_process";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
for (const [file, args] of [
  [npm, ["run", "check"]],
  [npm, ["run", "check:licenses"]],
  [
    "cargo",
    ["fmt", "--manifest-path", "src-tauri/Cargo.toml", "--all", "--check"],
  ],
  ["cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--locked"]],
  [npm, ["run", "test:ui"]],
]) {
  const result = spawnSync(file, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && file.endsWith(".cmd"),
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}
