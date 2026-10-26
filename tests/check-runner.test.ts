import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("scripts/check.mjs");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "sonicdb-check-runner-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  mkdirSync(join(directory, "scripts"));
  mkdirSync(join(directory, "src/ipc/generated"), { recursive: true });
  writeFileSync(join(directory, "src/ipc/generated/rust.ts"), "current Rust\n");
  writeFileSync(
    join(directory, "src/ipc/generated/commands.ts"),
    "current commands\n",
  );
  writeFileSync(
    join(bin, "cargo"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(["cargo", ...args]) + "\\n");
if (args.includes("export_bindings")) {
  if (process.env.FAIL_EXPORT) process.exit(17);
  fs.writeFileSync("rust-ready", "ready");
  if (process.env.STALE_RUST) fs.writeFileSync("src/ipc/generated/rust.ts", "new Rust\\n");
}
if (args[0] === "test" && !args.includes("export_bindings")) {
  if (process.env.FULL_TEST_WHITESPACE) fs.writeFileSync("src/ipc/generated/rust.ts", "current Rust \\t\\n");
  if (process.env.FULL_TEST_DRIFT) fs.writeFileSync("src/ipc/generated/rust.ts", "changed Rust contract\\n");
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(directory, "scripts/generate-ipc.mjs"),
    `import fs from "node:fs";
fs.appendFileSync("calls.jsonl", JSON.stringify(["generator"]) + "\\n");
if (!fs.existsSync("rust-ready")) process.exit(19);
fs.writeFileSync("commands-ready", "ready");
if (process.env.STALE_COMMANDS) fs.writeFileSync("src/ipc/generated/commands.ts", "new commands\\n");
if (process.env.NEW_BINDING) fs.writeFileSync("src/ipc/generated/new.ts", "new binding\\n");
if (process.env.REMOVED_BINDING) fs.unlinkSync("src/ipc/generated/commands.ts");
for (const name of fs.readdirSync("src/ipc/generated")) {
  const path = "src/ipc/generated/" + name;
  fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/[ \\t]+(?=\\r?$)/gm, ""));
}
`,
  );
  writeFileSync(
    join(bin, "npm"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(["npm", ...args]) + "\\n");
if (args[1] === "check" && (!fs.existsSync("rust-ready") || !fs.existsSync("commands-ready"))) process.exit(23);
`,
    { mode: 0o755 },
  );
  return {
    directory,
    run(args: string[] = [], overrides: Record<string, string> = {}) {
      const result = spawnSync(process.execPath, [script, ...args], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ...overrides,
        },
      });
      const calls = readFileSync(join(directory, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      return { ...result, calls };
    },
  };
}

describe("local verification runner", () => {
  it("regenerates Rust bindings and command contracts before frontend checks", () => {
    const result = fixture().run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.slice(0, 2)).toEqual([
      [
        "cargo",
        "test",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        "--locked",
        "export_bindings",
      ],
      ["generator"],
    ]);
    expect(result.calls).toContainEqual(["npm", "run", "check"]);
  });

  it.each(["STALE_RUST", "STALE_COMMANDS", "NEW_BINDING", "REMOVED_BINDING"])(
    "rejects generated drift from %s before frontend checks",
    (variable) => {
      const result = fixture().run([], { [variable]: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("src/ipc/generated");
      expect(result.calls).not.toContainEqual(["npm", "run", "check"]);
    },
  );

  it("accepts intentional working-tree edits that regeneration preserves", () => {
    const test = fixture();
    writeFileSync(
      join(test.directory, "src/ipc/generated/rust.ts"),
      "intentionally updated Rust contract\n",
    );
    writeFileSync(
      join(test.directory, "src/ipc/generated/new-contract.ts"),
      "intentionally added contract\n",
    );
    const result = test.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContainEqual(["npm", "run", "check"]);
  });

  it("propagates generation failures without running frontend checks", () => {
    const result = fixture().run([], { FAIL_EXPORT: "1" });
    expect(result.status).toBe(17);
    expect(result.calls).not.toContainEqual(["generator"]);
    expect(result.calls).not.toContainEqual(["npm", "run", "check"]);
  });

  it("allows CI to run the same generation and drift gate on its own", () => {
    const result = fixture().run(["--ipc"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.calls[1]).toEqual(["generator"]);
  });

  it("normalizes trailing whitespace regenerated by the full Rust test suite", () => {
    const test = fixture();
    const result = test.run([], { FULL_TEST_WHITESPACE: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(
      readFileSync(join(test.directory, "src/ipc/generated/rust.ts"), "utf8"),
    ).toBe("current Rust\n");
    const rustTests = result.calls.findIndex(
      (call) =>
        call[0] === "cargo" &&
        call[1] === "test" &&
        !call.includes("export_bindings"),
    );
    expect(result.calls[rustTests + 1]).toEqual(["generator"]);
  });

  it("rejects substantive generated changes from full Rust tests before UI checks", () => {
    const result = fixture().run([], { FULL_TEST_DRIFT: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/ipc/generated/rust.ts");
    expect(result.calls).not.toContainEqual(["npm", "run", "test:ui"]);
  });
});
