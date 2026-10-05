import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const directories: string[] = [];
const serverTest =
  "queries::postgres::live_tests::live_postgres_plain_select_updates_only_its_original_row";
const keychainTests = [
  "connections::credentials::tests::live_a_reference_with_no_entry_reports_a_missing_password",
  "connections::credentials::tests::live_keychain_roundtrip",
  "connections::credentials::development_tests::live_a_keychain_entry_is_recovered_into_the_development_file_and_outlives_it_there",
];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function run(
  script: string,
  args: string[],
  overrides: Record<string, string> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "sonicdb-live-runner-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  const log = join(directory, "calls.jsonl");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "cargo"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const filter = args[args.indexOf("--locked") + 1];
const skip = args.includes("--skip") ? args[args.indexOf("--skip") + 1] : "";
const selected = JSON.parse(process.env.TEST_NAMES).filter(name => name.includes(filter) && (!skip || !name.includes(skip)));
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ args, selected }) + "\\n");
if (args.includes("--list")) {
  if (process.env.LIST_STATUS) process.exit(Number(process.env.LIST_STATUS));
  if (!process.env.EMPTY_SELECTION) for (const name of selected) console.log(name + ": test");
} else {
  if (!args.includes("--ignored")) process.exit(31);
  console.log("Ran " + selected.length + " ignored tests");
  process.exit(Number(process.env.TEST_STATUS || 0));
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "uname"),
    `#!${process.execPath}\nconsole.log(process.env.TEST_OS || "Darwin");\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "docker"),
    `#!${process.execPath}\nprocess.exit(99);\n`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", [resolve(script), ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CALL_LOG: log,
      TEST_NAMES: JSON.stringify([
        serverTest,
        ...keychainTests,
        "history::store::tests::measurement",
      ]),
      ...overrides,
    },
  });
  const calls: { args: string[]; selected: string[] }[] = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  return { ...result, calls };
}

describe("ignored live test runners", () => {
  it("runs ignored server tests while excluding real credential stores", () => {
    const result = run("scripts/run-live-tests.sh", ["server", "live_"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.calls[1]?.selected).toEqual([serverTest]);
    expect(result.calls[1]?.args).toContain("--ignored");
    expect(result.calls[1]?.args).toContain("--test-threads=1");
    expect(result.calls[1]?.args).not.toContain("--list");
  });

  it("selects the database object workflows by name, without a credential store", () => {
    const objects = [
      "metadata::objects::live_tests::live_objects_postgres_lists_every_approved_kind_and_distinguishes_overloads",
      "metadata::objects::live_tests::clickhouse_live::live_objects_clickhouse_every_create_starter_runs",
    ];
    const result = run(
      "scripts/run-live-tests.sh",
      ["server", "live_objects_"],
      {
        TEST_NAMES: JSON.stringify([...objects, serverTest, ...keychainTests]),
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls[1]?.selected).toEqual(objects);
    expect(result.calls[1]?.args).toContain("connections::credentials::");
  });

  it("preserves the full local live selection", () => {
    const result = run("scripts/run-live-tests.sh", ["all", "live_"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls[1]?.selected).toEqual([serverTest, ...keychainTests]);
  });

  it("rejects an empty ignored test selection", () => {
    const result = run("scripts/run-live-tests.sh", [
      "server",
      "misspelled_filter",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No ignored tests matched");
    expect(result.calls).toHaveLength(1);
  });

  it("propagates ignored test failures", () => {
    const result = run("scripts/run-live-tests.sh", ["server", "live_"], {
      TEST_STATUS: "27",
    });
    expect(result.status).toBe(27);
  });

  it("does not run tests when listing fails", () => {
    const result = run("scripts/run-live-tests.sh", ["server", "live_"], {
      LIST_STATUS: "42",
    });
    expect(result.status).toBe(42);
    expect(result.calls).toHaveLength(1);
  });

  it("runs Keychain tests separately without starting Docker", () => {
    const result = run("scripts/test-keychain-live.sh", []);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls[1]?.selected).toEqual(keychainTests);
  });

  it("routes the explicit Keychain mode before provisioning containers", () => {
    const result = run("scripts/test-connections-live.sh", ["--keychain"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls[1]?.selected).toEqual(keychainTests);
  });

  it("rejects Keychain execution outside macOS", () => {
    const result = run("scripts/test-keychain-live.sh", [], {
      TEST_OS: "Linux",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires macOS");
    expect(result.calls).toHaveLength(0);
  });
});
