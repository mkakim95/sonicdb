import { it, expect } from "vitest";
import { cpus, platform, release } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { useTableEdits } from "../../src/queries/useTableEdits";
import type { RelationInfo } from "../../src/metadata/types";
import type { PendingRow } from "../../src/queries/tableEdits";

const info: RelationInfo = {
  view: false,
  columns: ["id", "name"].map((name) => ({
    name,
    dataType: "text",
    notNull: name === "id",
    hasDefault: false,
    generated: false,
    identityAlways: false,
  })),
  rowKey: { kind: "primary", name: "pk", columns: ["id"] },
  keys: [],
  foreignKeys: [],
  referencedBy: [],
  indexes: [],
};

async function measure(rows: number, pending: number): Promise<number> {
  const copied = Array.from({ length: rows }, (_, row) => [
    { data: String(row + 1), isNull: false, encoding: "utf8" as const },
  ]);
  const edits = useTableEdits({
    relation: async () => info,
    copyRange: async () => copied,
    run: async () => undefined,
    session: () => ({ outcome: null, snapshot: null, transactionMode: "auto" }),
    reloadPage: async () => {},
    readVersion: async () => null,
    readRows: async () => [],
  });
  await edits.load("t", "p", "node", '"public"."test"');
  const tab = edits.tabs.t!;
  tab.resultId = "old";
  tab.rows = Object.fromEntries(
    Array.from({ length: pending }, (_, row): [number, PendingRow] => [
      row,
      {
        key: [String(row + 1)],
        original: { id: String(row + 1), name: "old" },
        changes: { name: { text: "new" } },
        version: { tableOid: "1", xmin: "1", ctid: `(0,${row + 1})` },
      },
    ]),
  );
  const start = performance.now();
  await edits.relocate("t", "new", rows, ["id", "name"]);
  const elapsed = performance.now() - start;
  expect(edits.count("t")).toBe(pending);
  return elapsed;
}

it("measures pending edit relocation with immediate mocked IPC", async () => {
  await measure(100, 10);
  const cases = [];
  for (const [rows, pending] of [
    [500, 100],
    [500, 500],
    [5_000, 100],
    [5_000, 500],
  ] as const) {
    const samples = [];
    for (let run = 0; run < 10; run++)
      samples.push(await measure(rows, pending));
    samples.sort((a, b) => a - b);
    cases.push({ rows, pending, p50Ms: samples[4], p95Ms: samples[9] });
  }
  const report = {
    measuredAt: new Date().toISOString(),
    environment: {
      cpu: cpus()[0]?.model,
      os: `${platform()} ${release()}`,
      node: process.version,
    },
    scope:
      "Actual Vue edit store, immediate mocked IPC, no database or rendering; setup excluded",
    cases,
  };
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(
    "artifacts/table-relocation-bench.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.table(cases);
});
