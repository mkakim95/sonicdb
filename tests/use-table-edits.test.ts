import { describe, expect, it, vi } from "vitest";
import { watch } from "vue";
import {
  useTableEdits,
  type TableEditsDeps,
} from "../src/queries/useTableEdits";
import type { RelationInfo } from "../src/metadata/types";
import type { EditRow } from "../src/queries/results";

const info: RelationInfo = {
  view: false,
  columns: ["id", "name", "note"].map((name) => ({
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
const COLUMNS = ["id", "name", "note"];
const version = { tableOid: "16384", xmin: "8", ctid: "(0,1)" };

function bulkHarness(size: number) {
  const page = Array.from({ length: size }, (_, row) => [
    String(row + 1),
    `Name ${row + 1}`,
    "<huge>",
  ]);
  const h = harness(page);
  const reads: { rows: number[]; columns: number[] }[] = [];
  Object.assign(h.deps, {
    readRows: async (
      _tab: string,
      _result: string,
      _node: string,
      rows: number[],
      columns: number[],
    ) => {
      reads.push({ rows, columns });
      return rows.map((row) => ({
        row,
        cells: columns.map((column) => {
          const data = page[row]![column]!;
          if (data === "<huge>")
            throw new Error("Unused huge column was read.");
          return { data, isNull: false, encoding: "utf8" as const };
        }),
        version: { ...version, xmin: String(row + 8), ctid: `(0,${row + 1})` },
      }));
    },
  });
  return { ...h, reads };
}

describe("bulk edit preparation", () => {
  it("preserves an existing draft's original version and edits while reading another column", async () => {
    const h = bulkHarness(2);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "Pending" });
    const original = h.deps.readRows;
    h.deps.readRows = async (...args) =>
      (await original(...args)).map((item) => ({
        ...item,
        version: { ...item.version, xmin: "99" },
      }));
    expect(await h.edits.prepareRows("t", "r", [0, 1], COLUMNS, ["name"])).toBe(
      true,
    );
    expect(h.reads).toEqual([{ rows: [1], columns: [0, 1] }]);
    expect(h.edits.tabs.t!.rows[0]!.version).toEqual(version);
    expect(h.edits.tabs.t!.rows[0]!.original.name).toBe("Name 1");
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "Pending" });
  });
  it("prepares deletion of 500 rows in two bounded reads before generating guarded SQL", async () => {
    const h = bulkHarness(500);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.deleteRows(
      "t",
      "r",
      Array.from({ length: 500 }, (_, row) => row),
      COLUMNS,
    );
    expect(h.edits.count("t")).toBe(500);
    expect(h.reads.map((read) => read.rows.length)).toEqual([256, 244]);
    expect(h.reads.map((read) => read.columns)).toEqual([[0], [0]]);
    expect(h.edits.script("t")).toContain(`"id" = E'500'`);
    expect(h.edits.script("t")).toContain(`E'(0,500)'`);
  });
  it("prepares 5,000 paste destinations without reading unrelated huge values", async () => {
    const h = bulkHarness(5_000);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const rows = Array.from({ length: 5_000 }, (_, row) => row);
    expect(await h.edits.prepareRows("t", "r", rows, COLUMNS, ["name"])).toBe(
      true,
    );
    expect(h.reads).toHaveLength(20);
    expect(
      h.reads.every(
        (read) => read.rows.length <= 256 && read.columns.join() === "0,1",
      ),
    ).toBe(true);
    h.edits.set("t", 0, "name", { text: "First" });
    h.edits.set("t", 4_999, "name", { text: "Last" });
    expect(h.edits.count("t")).toBe(2);
    expect(h.edits.script("t")).toContain(`"id" = E'5000'`);
    expect(h.edits.tabs.t!.rows[4_999]!.version).toEqual({
      tableOid: "16384",
      xmin: "5007",
      ctid: "(0,5000)",
    });
  });
  it("leaves all rows unprepared when a later read fails", async () => {
    const h = bulkHarness(500);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    let read = 0;
    const deps = h.deps;
    const original = deps.readRows;
    deps.readRows = async (...args) => {
      if (++read === 2) throw new Error("Read failed.");
      return original(...args);
    };
    expect(
      await h.edits.prepareRows(
        "t",
        "r",
        Array.from({ length: 500 }, (_, row) => row),
        COLUMNS,
        ["name"],
      ),
    ).toBe(false);
    expect(h.edits.tabs.t!.rows).toEqual({});
    expect(h.edits.count("t")).toBe(0);
    expect(h.edits.tabs.t!.error).toContain("Read failed.");
  });
  it("discards preparation when the current result changes during a read", async () => {
    const h = bulkHarness(1);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    let currentResult = "r";
    h.deps.currentResult = () => currentResult;
    let finish!: (rows: EditRow[]) => void;
    h.deps.readRows = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = h.edits.prepareRows("t", "r", [0], COLUMNS, ["name"]);
    currentResult = "new-result";
    finish([
      {
        row: 0,
        cells: [
          { data: "1", isNull: false, encoding: "utf8" },
          { data: "Name 1", isNull: false, encoding: "utf8" },
        ],
        version,
      },
    ]);
    expect(await pending).toBe(false);
    expect(h.edits.tabs.t!.rows).toEqual({});
  });
  it("does not stage rows when the connection becomes read-only during preparation", async () => {
    const h = bulkHarness(1);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    let writable = true;
    h.deps.canEdit = () => writable;
    const original = h.deps.readRows;
    h.deps.readRows = async (...args) => {
      const reply = await original(...args);
      writable = false;
      return reply;
    };
    expect(await h.edits.prepareRows("t", "r", [0], COLUMNS, ["name"])).toBe(
      false,
    );
    expect(h.edits.tabs.t!.rows).toEqual({});
  });
  it("refuses a paste selection if a cached destination is deleted while another row is being read", async () => {
    const h = bulkHarness(2);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    let finish!: (rows: EditRow[]) => void;
    const original = h.deps.readRows;
    const reply = await original("t", "r", "node", [1], [0, 1]);
    h.deps.readRows = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const preparing = h.edits.prepareRows("t", "r", [0, 1], COLUMNS, ["name"]);
    await h.edits.deleteRows("t", "r", [0], COLUMNS);
    finish(reply);
    expect(await preparing).toBe(false);
    expect(h.edits.deleted("t", 0)).toBe(true);
    expect(h.edits.tabs.t!.rows[1]).toBeUndefined();
  });
  it("rechecks the current result after preparation before marking rows for deletion", async () => {
    const h = bulkHarness(1);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    h.setCurrentResult("r");
    const stop = watch(
      () => Object.keys(h.edits.tabs.t!.rows).length,
      () => {
        queueMicrotask(() => h.setCurrentResult("next-page"));
      },
      { flush: "sync" },
    );
    await h.edits.deleteRows("t", "r", [0], COLUMNS);
    stop();
    expect(h.edits.count("t")).toBe(0);
    expect(h.edits.deleted("t", 0)).toBe(false);
  });
  it.each(["missing version", "wrong row", "missing cell"])(
    "refuses a malformed %s without staging a partial selection",
    async (kind) => {
      const h = bulkHarness(2);
      await h.edits.load("t", "p", "node", `"public"."accounts"`);
      const original = h.deps.readRows;
      h.deps.readRows = async (...args) => {
        const reply = await original(...args);
        if (kind === "missing version")
          reply[1]!.version = null as unknown as EditRow["version"];
        else if (kind === "wrong row") reply[1]!.row = 0;
        else reply[1]!.cells.pop();
        return reply;
      };
      await h.edits.deleteRows("t", "r", [0, 1], COLUMNS);
      expect(h.edits.count("t")).toBe(0);
      expect(h.edits.tabs.t!.rows).toEqual({});
      expect(h.edits.tabs.t!.error).toContain("reliable");
    },
  );
  it("splits over-budget batches by rows and then columns without rejecting individually readable cells", async () => {
    const h = harness(
      Array.from({ length: 2 }, () => [
        "1",
        "a".repeat(600_000),
        "b".repeat(600_000),
      ]),
    );
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const original = h.deps.readRows;
    const reads: { rows: number[]; columns: number[] }[] = [];
    h.deps.readRows = async (...args) => {
      const rows = args[3],
        columns = args[4];
      reads.push({ rows, columns });
      const reply = await original(...args);
      if (
        reply.reduce(
          (sum, row) =>
            sum + row.cells.reduce((sum, cell) => sum + cell.data.length, 0),
          0,
        ) >
        1024 * 1024
      )
        throw "Copy is limited to 1 MiB of exact values. Export this result instead.";
      return reply;
    };
    expect(
      await h.edits.prepareRows("t", "r", [0, 1], COLUMNS, ["name", "note"]),
    ).toBe(true);
    expect(reads).toHaveLength(7);
    expect(h.edits.tabs.t!.rows[1]!.original.note).toHaveLength(600_000);
    h.edits.set("t", 1, "note", { text: "Changed" });
    expect(h.edits.count("t")).toBe(1);
  });
  it("stops after an individually unreadable cell and preserves earlier pending changes", async () => {
    const h = bulkHarness(2);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "Pending" });
    expect(await h.edits.prepareRows("t", "r", [0, 1], COLUMNS, ["note"])).toBe(
      false,
    );
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "Pending" });
    expect(h.edits.tabs.t!.rows[1]).toBeUndefined();
  });
  it("bounds wide requests by the 10,000-cell limit as well as the row limit", async () => {
    const columns = [
      "id",
      ...Array.from({ length: 40 }, (_, column) => `c${column}`),
    ];
    const h = harness(
      Array.from({ length: 300 }, (_, row) => [
        String(row + 1),
        ...Array(40).fill("value"),
      ]),
    );
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const sizes: number[] = [];
    const original = h.deps.readRows;
    h.deps.readRows = (...args) => {
      sizes.push(args[3].length);
      return original(...args);
    };
    expect(
      await h.edits.prepareRows(
        "t",
        "r",
        Array.from({ length: 300 }, (_, row) => row),
        columns,
        columns,
      ),
    ).toBe(true);
    expect(sizes).toEqual([243, 57]);
  });
});

it("preserves binary values and keys in duplicate, update, and delete SQL", async () => {
  const h = harness([["00ff", "", "00ff"]], {
    ...info,
    columns: info.columns.map((c) => ({
      ...c,
      dataType: c.name === "note" ? "text" : "bytea",
    })),
  });
  const read = h.deps.copyRange;
  h.deps.copyRange = async (...args) =>
    (await read(...args)).map((row) =>
      row.map((cell, i) => ({
        ...cell,
        encoding: args[4] + i < 2 ? "hex" : "utf8",
      })),
    );
  await h.edits.load("t", "p", "node", "example");
  await h.edits.duplicateRow("t", "r", 0, COLUMNS);
  expect(h.edits.script("t")).toContain(
    String.raw`VALUES (E'\\x00ff', E'\\x', E'00ff')`,
  );
  await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
  h.edits.set("t", 0, "name", { text: "\\xff" });
  expect(h.edits.script("t")).toContain(
    String.raw`SET "name" = E'\\xff' WHERE "id" = E'\\x00ff'`,
  );
  h.edits.revertAll("t");
  await h.edits.deleteRows("t", "r", [0], COLUMNS);
  expect(h.edits.script("t")).toContain(
    String.raw`DELETE FROM example WHERE "id" = E'\\x00ff'`,
  );
});

function harness(page: (string | null)[][], relationInfo: RelationInfo = info) {
  const ran: string[] = [];
  let status: "completed" | "failed" = "completed";
  let transaction: "none" | "active" | "failed" = "none";
  let reloads = 0;
  let conflict = false;
  let reloadFailure = false;
  let currentResult: string | null = null;
  const versionReads: string[] = [];
  const deps: TableEditsDeps = {
    relation: async () => relationInfo,
    copyRange: async (_r, _s, rowStart, rowEnd, columnStart, columnEnd) =>
      page.slice(rowStart, rowEnd).map((row) =>
        row.slice(columnStart, columnEnd).map((cell) => ({
          data: cell ?? "",
          isNull: cell === null,
          encoding: "utf8" as const,
        })),
      ),
    run: async (_id, sql) => {
      ran.push(sql);
      if (
        sql ===
        "ROLLBACK TO SAVEPOINT sonicdb_edit;\nRELEASE SAVEPOINT sonicdb_edit;\n"
      )
        status = "completed";
      return deps.session(_id).outcome ?? undefined;
    },
    session: () => ({
      transactionMode: "auto",
      outcome: {
        status,
        message:
          status === "failed"
            ? "PostgreSQL rejected the operation (SQLSTATE P0001)."
            : "Done",
        messages:
          status === "failed"
            ? [
                {
                  kind: "error",
                  text: "ERROR: The row with id = 2 matched 0 rows, so nothing was saved.",
                  sqlState: conflict ? "SDB01" : "P0001",
                },
              ]
            : [],
      } as never,
      snapshot: { transaction } as never,
    }),
    reloadPage: async () => {
      reloads++;
      if (reloadFailure) throw new Error("relation disappeared");
    },
    currentResult: () => currentResult,
    readVersion: async (tabId, resultId, nodeId, row) => {
      versionReads.push(`${tabId}:${resultId}:${nodeId}:${row}`);
      return version;
    },
    readRows: async (tabId, resultId, nodeId, rows, columns) =>
      Promise.all(
        rows.map(async (row) => ({
          row,
          cells: (
            await Promise.all(
              columns.map((column) =>
                deps.copyRange(resultId, 0, row, row + 1, column, column + 1),
              ),
            )
          ).map((cells) => cells[0]![0]!),
          version: (await deps.readVersion(tabId, resultId, nodeId, row))!,
        })),
      ),
  };
  const edits = useTableEdits(deps);
  return {
    edits,
    deps,
    ran,
    page,
    fail: () => {
      status = "failed";
    },
    failConflict: () => {
      status = "failed";
      conflict = true;
    },
    failReload: () => {
      reloadFailure = true;
    },
    inTransaction: (value: typeof transaction) => {
      transaction = value;
    },
    reloads: () => reloads,
    versionReads,
    setCurrentResult: (id: string) => {
      currentResult = id;
    },
  };
}

describe("useTableEdits", () => {
  it("undoes staged edits by row identity after changing pages", async () => {
    const rows = [
      ["1", "Ada", null],
      ["2", "Ben", null],
    ];
    const h = harness(rows);
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    await h.edits.begin("t", "first", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "Ada draft" });
    rows.reverse();
    h.setCurrentResult("second");
    await h.edits.relocate("t", "second", 2, COLUMNS);
    await h.edits.begin("t", "second", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "Ben draft" });

    await h.edits.undo("t", "second", 2, COLUMNS);
    expect(h.edits.value("t", 0, "name")).toBeUndefined();
    expect(h.edits.value("t", 1, "name")).toEqual({ text: "Ada draft" });
    await h.edits.undo("t", "second", 2, COLUMNS);
    expect(h.edits.count("t")).toBe(0);
  });

  it("undoes an entire selection revert after the result has been replaced", async () => {
    const rows = [
      ["1", "Ada", null],
      ["2", "Ben", null],
    ];
    const h = harness(rows);
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    await h.edits.prepareRows("t", "first", [0, 1], COLUMNS, ["name"]);
    h.edits.batch("t", () => {
      h.edits.set("t", 0, "name", { text: "Ada draft" });
      h.edits.set("t", 1, "name", { text: "Ben draft" });
    });
    h.edits.revertRange("t", {
      rowStart: 0,
      rowEnd: 2,
      columns: ["name"],
      storedRows: 2,
    });
    expect(h.edits.count("t")).toBe(0);

    rows.reverse();
    h.setCurrentResult("second");
    await h.edits.undo("t", "second", 2, COLUMNS);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "Ben draft" });
    expect(h.edits.value("t", 1, "name")).toEqual({ text: "Ada draft" });
    await h.edits.undo("t", "second", 2, COLUMNS);
    expect(h.edits.count("t")).toBe(0);
  });
  it("relocates an undone revert beyond the native copy request limit", async () => {
    const rows = Array.from({ length: 10_001 }, (_, key) => [
      String(key),
      `Name ${key}`,
      null,
    ]);
    const h = harness(rows);
    const copy = h.deps.copyRange;
    h.deps.copyRange = async (...args) => {
      if ((args[3] - args[2]) * (args[5] - args[4]) > 10_000)
        throw new Error("Select at most 10,000 retained cells to copy.");
      return copy(...args);
    };
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    await h.edits.begin("t", "first", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "First draft" });
    h.edits.revertCell("t", 0, "name");
    rows.reverse();
    h.setCurrentResult("second");

    await h.edits.undo("t", "second", rows.length, COLUMNS);

    expect(h.edits.value("t", 10_000, "name")).toEqual({ text: "First draft" });
    expect(h.edits.tabs.t!.elsewhere).toHaveLength(0);
  });

  it("retains a draft when Revert is attempted during a failed Apply", async () => {
    const h = harness([["2", "b", null]]);
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "B" });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.deps.run = async () => {
      await waiting;
      return h.deps.session("t").outcome ?? undefined;
    };
    h.failConflict();
    const pending = h.edits.submit("t");
    expect(h.edits.tabs.t!.submitting).toBe(true);
    h.edits.revertCell("t", 0, "name");
    h.edits.revertAll("t");
    release();
    expect(await pending).toBe(false);
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "B" });
  });
  it("refuses a staged table save after its connection becomes read-only", async () => {
    const h = harness([["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "B" });
    h.deps.canEdit = () => false;
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.ran).toEqual([]);
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.tabs.t!.error).toContain("read-only");
  });
  it("keeps the old token and draft after a conflict, including a failed refresh", async () => {
    const h = harness([["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "B" });
    h.failConflict();
    h.failReload();
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.tabs.t!.rows[0]!.version).toEqual(version);
    expect(h.edits.tabs.t!.error).toContain(
      "This row changed or is no longer available. None of this submission's changes were saved.",
    );
    expect(h.edits.tabs.t!.error).toContain("id = 2");
    expect(h.edits.tabs.t!.error).toContain("Could not refresh");
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.ran[0]).toBe(h.ran[1]);
  });
  it("keeps the submit conflict visible when matching refreshed rows fails", async () => {
    const h = harness([["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "B" });
    h.failConflict();
    expect(await h.edits.submit("t")).toBe(false);
    const previous = h.deps.copyRange;
    h.deps.copyRange = async () => {
      throw new Error("result expired");
    };
    await h.edits.relocate("t", "fresh", 1, COLUMNS);
    h.deps.copyRange = previous;
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.tabs.t!.error).toContain(
      "This row changed or is no longer available",
    );
    expect(h.edits.tabs.t!.error).toContain("Could not match pending rows");
  });
  it("keeps an outer transaction open after a conflict and savepoint recovery", async () => {
    const h = harness([["2", "b", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "B" });
    h.inTransaction("active");
    h.failConflict();
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.ran).toHaveLength(2);
    expect(h.ran[1]).toBe(
      "ROLLBACK TO SAVEPOINT sonicdb_edit;\nRELEASE SAVEPOINT sonicdb_edit;\n",
    );
    expect(h.edits.tabs.t!.error).toContain("This row changed");
  });
  it("takes the version from the stored result once and keeps it after relocation", async () => {
    const h = harness([["1", "a", null]]);
    h.setCurrentResult("r");
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "A" });
    expect(h.versionReads).toEqual(["t:r:node:0"]);
    expect(h.edits.tabs.t!.rows[0]!.version).toEqual(version);
    h.setCurrentResult("r2");
    await h.edits.relocate("t", "r2", 1, COLUMNS);
    expect(h.edits.tabs.t!.rows[0]!.version).toEqual(version);
    expect(h.versionReads).toHaveLength(1);
  });
  it("concurrent edit starts on one row preserve the first draft", async () => {
    const h = harness([["1", "a", null]]);
    const resolve: ((value: typeof version) => void)[] = [];
    h.deps.readVersion = async () => new Promise((done) => resolve.push(done));
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const first = h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    const second = h.edits.begin("t", "r", 0, COLUMNS, ["note"]);
    await new Promise<void>((done) => setImmediate(done));
    expect(resolve).toHaveLength(2);
    resolve[0]!(version);
    await first;
    h.edits.set("t", 0, "name", { text: "new" });
    resolve[1]!(version);
    await second;
    expect(h.edits.tabs.t!.rows[0]!.changes).toEqual({ name: { text: "new" } });
    expect(h.edits.tabs.t!.rows[0]!.original).toEqual({
      id: "1",
      name: "a",
      note: null,
    });
  });
  it("applies confirmed replacements in typing order before submitting", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    h.edits.replaceText("t", "r", 0, COLUMNS, "name", "first");
    h.edits.replaceText("t", "r", 0, COLUMNS, "name", "second");
    expect(await h.edits.submit("t")).toBe(true);
    expect(h.ran[0]).toContain(`SET "name" = E'second'`);
    expect(h.edits.count("t")).toBe(0);
  });
  it("reverting during a replacement read cannot recreate the edit", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", '"public"."accounts"');
    let finish!: (value: typeof version) => void;
    h.deps.readVersion = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    h.edits.replaceText("t", "r", 0, COLUMNS, "name", "first");
    const done = h.edits.tabs.t!.textQueue!.done;
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.edits.revertAll("t");
    finish(version);
    expect(await done).toBe(false);
    expect(h.edits.tabs.t!.rows).toEqual({});
    expect(h.edits.count("t")).toBe(0);
    expect(h.edits.script("t")).toBe("");
  });
  it("ignores a late version after the page or table target changes", async () => {
    const h = harness([["1", "a", null]]);
    let resolve!: (value: typeof version) => void;
    h.deps.readVersion = async () =>
      new Promise((done) => {
        resolve = done;
      });
    h.setCurrentResult("old");
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const started = h.edits.begin("t", "old", 0, COLUMNS, ["name"]);
    await new Promise<void>((done) => setImmediate(done));
    h.setCurrentResult("new");
    resolve(version);
    expect(await started).toBeNull();
    expect(h.edits.tabs.t!.rows).toEqual({});
    h.setCurrentResult("new");
    const closed = h.edits.begin("t", "new", 0, COLUMNS, ["name"]);
    await new Promise<void>((done) => setImmediate(done));
    h.edits.forget("t");
    resolve(version);
    expect(await closed).toBeNull();
    expect(h.edits.tabs.t).toBeUndefined();
  });
  it("refuses a missing version without creating a key-only draft", async () => {
    const h = harness([["1", "a", null]]);
    h.deps.readVersion = async () => null;
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    expect(await h.edits.begin("t", "r", 0, COLUMNS)).toBeNull();
    expect(h.edits.tabs.t!.rows).toEqual({});
    expect(h.edits.tabs.t!.error).toMatch(/version/i);
  });
  it("adds and removes an insert without touching the page", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const id = h.edits.addRow("t");
    h.edits.setNew("t", id, "name", { text: "new" });
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.summary("t")).toBe("1 insert");
    expect(h.edits.script("t")).toContain("INSERT INTO");
    h.edits.removeInserts("t", [id]);
    expect(h.edits.count("t")).toBe(0);
  });
  it("removes an insert selection in one reactive update while keeping surviving values editable", async () => {
    const h = harness([]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const first = h.edits.addRow("t");
    const second = h.edits.addRow("t");
    const third = h.edits.addRow("t");
    const fourth = h.edits.addRow("t");
    const orders: number[][] = [];
    const stop = watch(
      () => h.edits.inserts("t").map(({ id }) => id),
      (ids) => orders.push(ids),
      { flush: "sync" },
    );
    h.edits.removeInserts("t", [first, third, first]);
    stop();
    h.edits.setNew("t", first, "name", { text: "Removed" });
    h.edits.setNew("t", second, "name", { text: "Kept" });
    expect(orders).toEqual([[second, fourth]]);
    expect(h.edits.inserts("t")[0]!.values).toEqual({ name: { text: "Kept" } });
    expect(h.edits.script("t")).not.toContain("Removed");
    h.edits.revertAll("t");
    h.edits.setNew("t", second, "name", { text: "Retired" });
    expect(h.edits.inserts("t")).toEqual([]);
  });
  it("marks a row for deletion and restores it", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.deleteRows("t", "r", [0], COLUMNS);
    expect(h.edits.deleted("t", 0)).toBe(true);
    expect(h.edits.summary("t")).toBe("1 delete");
    expect(h.edits.script("t")).toContain(
      `DELETE FROM "public"."accounts" WHERE "id" = E'1'`,
    );
    h.edits.restoreRow("t", 0);
    expect(h.edits.count("t")).toBe(0);
  });
  it("duplicates exact values while leaving a defaulted key to the server", async () => {
    const h = harness([["1", "a", null]], {
      ...info,
      columns: info.columns.map((column) =>
        column.name === "id" ? { ...column, hasDefault: true } : column,
      ),
    });
    const read = vi.spyOn(h.deps, "readRows");
    const version = vi.spyOn(h.deps, "readVersion");
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const id = await h.edits.duplicateRow("t", "r", 0, COLUMNS);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "t",
      "r",
      "node",
      [0],
      [0, 1, 2],
    );
    // Only the mock reader's internal lookup is needed for the version.
    expect(version).toHaveBeenCalledTimes(1);
    expect(h.edits.inserts("t")).toEqual([
      { id, values: { name: { text: "a" }, note: null } },
    ]);
    expect(h.edits.script("t")).toContain(`VALUES (DEFAULT, E'a', NULL)`);
  });
  it("keeps a change only while it differs from the exact original", async () => {
    const h = harness([
      ["1", "a", null],
      ["2", "b", "x"],
    ]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    expect(h.edits.count("t")).toBe(1);
    h.edits.set("t", 1, "name", { text: "b" });
    expect(h.edits.count("t")).toBe(0);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "note", null);
    expect(h.edits.count("t")).toBe(0);
  });

  it("submits one script, clears on success and reads the page again", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    expect(await h.edits.submit("t")).toBe(true);
    expect(h.ran).toHaveLength(1);
    expect(h.ran[0]).toContain(
      `UPDATE "public"."accounts" SET "name" = E'A' WHERE "id" = E'1'`,
    );
    expect(h.edits.count("t")).toBe(0);
    expect(h.reloads()).toBe(1);
    await h.edits.undo("t", "r", 1, COLUMNS);
    expect(h.edits.count("t")).toBe(0);
  });

  it("keeps pending edits when safety preflight refuses a run with an older successful result", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    const previous = h.deps.session("t");
    h.deps.session = () => previous;
    h.deps.run = async () => undefined;
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.edits.count("t")).toBe(1);
    expect(h.ran).toEqual([]);
    expect(h.reloads()).toBe(0);
  });

  it("keeps every change and says why when the server refuses them", async () => {
    const h = harness([
      ["1", "a", null],
      ["2", "b", null],
    ]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    for (const row of [0, 1]) {
      await h.edits.begin("t", "r", row, COLUMNS);
      h.edits.set("t", row, "name", { text: `new ${row}` });
    }
    h.fail();
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.edits.count("t")).toBe(2);
    expect(h.edits.tabs.t!.error).toBe(
      "ERROR: The row with id = 2 matched 0 rows, so nothing was saved.",
    );
    expect(h.reloads()).toBe(1);
  });

  it("uses a savepoint in the user's transaction and recovers it on failure", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    h.inTransaction("active");
    h.fail();
    await h.edits.submit("t");
    expect(h.ran[0]!.startsWith("SAVEPOINT sonicdb_edit;\n")).toBe(true);
    expect(h.ran[1]).toBe(
      "ROLLBACK TO SAVEPOINT sonicdb_edit;\nRELEASE SAVEPOINT sonicdb_edit;\n",
    );
  });

  it("refuses to submit in a failed transaction without running anything", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    h.inTransaction("failed");
    expect(await h.edits.submit("t")).toBe(false);
    expect(h.ran).toEqual([]);
    expect(h.edits.tabs.t!.error).toBe(
      "This session's transaction has failed. Roll it back before submitting changes.",
    );
  });

  it("finds pending rows by key after the page comes back in another order", async () => {
    const h = harness([
      ["1", "a", null],
      ["2", "b", null],
    ]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    h.page.splice(0, 2, ["2", "b", null], ["3", "c", null]);
    await h.edits.relocate("t", "r2", 2, COLUMNS);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "B" });
    expect(h.edits.value("t", 1, "name")).toBeUndefined();
    h.page.splice(0, 2, ["3", "c", null]);
    await h.edits.relocate("t", "r3", 1, COLUMNS);
    expect(h.edits.tabs.t!.elsewhere).toHaveLength(1);
    expect(h.edits.count("t")).toBe(1);
  });

  it("bounds pending-key serialization when relocating a large page", async () => {
    const h = bulkHarness(2_000);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const pending = Array.from({ length: 200 }, (_, row) => row);
    await h.edits.prepareRows("t", "r", pending, COLUMNS, ["name"]);
    let serializations = 0;
    for (const row of pending) {
      h.edits.set("t", row, "name", { text: `Changed ${row}` });
      const key = h.edits.tabs.t!.rows[row]!.key;
      Object.defineProperty(key, "toJSON", {
        value: () => {
          serializations++;
          return [...key];
        },
      });
    }

    await h.edits.relocate("t", "new-result", h.page.length, COLUMNS);

    expect(h.edits.count("t")).toBe(pending.length);
    expect(h.edits.value("t", 199, "name")).toEqual({ text: "Changed 199" });
    // A pending key's cost must not grow with the number of returned rows.
    expect(serializations).toBeLessThanOrEqual(pending.length * 3);
  });

  it("keeps distinct composite keys for updates and deletions across pages", async () => {
    const h = harness(
      [
        ["a,b", "c", "first"],
        ["a", "b,c", "second"],
      ],
      {
        ...info,
        rowKey: { kind: "primary", name: "pk", columns: ["id", "name"] },
      },
    );
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["note"]);
    h.edits.set("t", 0, "note", { text: "Pending" });
    await h.edits.deleteRows("t", "r", [1], COLUMNS);
    h.page.splice(0, 2, ["a", "b,c", "second"]);

    await h.edits.relocate("t", "r2", 1, COLUMNS);

    expect(h.edits.deleted("t", 0)).toBe(true);
    expect(h.edits.value("t", 0, "note")).toBeUndefined();
    expect(h.edits.tabs.t!.elsewhere[0]!.key).toEqual(["a,b", "c"]);
    h.page.splice(0, 1, ["a,b", "c", "first"]);
    await h.edits.relocate("t", "r3", 1, COLUMNS);
    expect(h.edits.deleted("t", 0)).toBe(false);
    expect(h.edits.value("t", 0, "note")).toEqual({ text: "Pending" });
    expect(h.edits.tabs.t!.deletedElsewhere[0]!.key).toEqual(["a", "b,c"]);
    expect(h.edits.count("t")).toBe(2);
  });

  it("does not replace edits made while a page's key copy is pending", async () => {
    const h = harness([
      ["1", "a", null],
      ["2", "b", null],
    ]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const original = h.deps.copyRange;
    h.deps.copyRange = async (...args) => {
      if (args[0] === "slow") await blocked;
      return original(...args);
    };
    const relocating = h.edits.relocate("t", "slow", 2, COLUMNS);
    expect(h.edits.tabs.t?.relocating).toBe(true);
    expect(h.edits.value("t", 1, "name")).toBeUndefined();
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    release();
    await relocating;
    expect(h.edits.tabs.t?.relocating).toBe(false);
    expect(h.edits.count("t")).toBe(2);
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "A" });
  });

  it("does not resurrect edits reverted while a page's key copy is pending", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS);
    h.edits.set("t", 0, "name", { text: "A" });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const original = h.deps.copyRange;
    h.deps.copyRange = async (...args) => {
      if (args[0] === "slow") await blocked;
      return original(...args);
    };
    const relocating = h.edits.relocate("t", "slow", 1, COLUMNS);
    h.edits.revertAll("t");
    release();
    await relocating;
    expect(h.edits.count("t")).toBe(0);
  });

  it("ignores a key mapping for a result superseded by a newer page", async () => {
    const h = harness([
      ["1", "a", null],
      ["2", "b", null],
    ]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 1, COLUMNS);
    h.edits.set("t", 1, "name", { text: "B" });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const original = h.deps.copyRange;
    h.deps.copyRange = async (...args) => {
      if (args[0] === "slow") {
        const oldPage = original(...args);
        await blocked;
        return oldPage;
      }
      return original(...args);
    };
    const old = h.edits.relocate("t", "slow", 2, COLUMNS);
    h.page.splice(0, 2, ["2", "b", null], ["1", "a", null]);
    await h.edits.relocate("t", "newer", 2, COLUMNS);
    release();
    await old;
    expect(h.edits.value("t", 0, "name")).toEqual({ text: "B" });
    expect(h.edits.value("t", 1, "name")).toBeUndefined();
  });

  it("says a table without a key is read-only and edits nothing", async () => {
    const h = harness([["1", "a", null]], { ...info, rowKey: null });
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    expect(h.edits.tabs.t!.state).toBe("readonly");
    expect(h.edits.tabs.t!.reason).toBe(
      "No usable key uniquely identifies all selected rows, so editing is off.",
    );
    expect(await h.edits.begin("t", "r", 0, COLUMNS)).toBeNull();
    expect(h.edits.editable("t", "name")).toBe(false);
  });

  it("marks a tab read-only with a reason of its own, without reading the catalog", async () => {
    const h = harness([["1", "a", null]]);
    h.edits.readonly("t", "ClickHouse tables are read-only here.");
    expect(h.edits.tabs.t).toMatchObject({
      state: "readonly",
      reason: "ClickHouse tables are read-only here.",
    });
  });
});

/** A copyRange that answers per result, and refuses to read a cell marked huge. */
function paged(pages: Record<string, (string | null)[][]>) {
  const reads: string[] = [];
  const deps: TableEditsDeps = {
    relation: async () => info,
    copyRange: async (
      resultId,
      _s,
      rowStart,
      rowEnd,
      columnStart,
      columnEnd,
    ) => {
      reads.push(
        `${resultId}:${rowStart}-${rowEnd}:${columnStart}-${columnEnd}`,
      );
      const rows = pages[resultId]!.slice(rowStart, rowEnd).map((row) =>
        row.slice(columnStart, columnEnd),
      );
      if (rows.some((row) => row.some((cell) => cell === "<huge>")))
        throw "Copy is limited to 1 MiB of exact values. Export this result instead.";
      return rows.map((row) =>
        row.map((cell) => ({
          data: cell ?? "",
          isNull: cell === null,
          encoding: "utf8" as const,
        })),
      );
    },
    run: async () => {},
    session: () => ({ outcome: null, snapshot: null, transactionMode: "auto" }),
    reloadPage: async () => {},
    readVersion: async () => version,
    readRows: async (_tab, resultId, _node, rows, columns) =>
      Promise.all(
        rows.map(async (row) => ({
          row,
          cells: (
            await Promise.all(
              columns.map((column) =>
                deps.copyRange(resultId, 0, row, row + 1, column, column + 1),
              ),
            )
          ).map((cells) => cells[0]![0]!),
          version,
        })),
      ),
  };
  return { edits: useTableEdits(deps), reads };
}

describe("a pending row belongs to the page it was read from", () => {
  it("an abandoned edit on one page never redirects an edit on the next", async () => {
    const { edits } = paged({
      page1: [["1", "a", null]],
      page2: [["501", "z", null]],
    });
    await edits.load("t", "p", "node", `"public"."accounts"`);
    // Double-click, then Escape: nothing changed, so nothing asks on paging.
    await edits.begin("t", "page1", 0, COLUMNS, ["name"]);
    const pending = await edits.begin("t", "page2", 0, COLUMNS, ["name"]);
    expect(pending?.original.name).toBe("z");
    edits.set("t", 0, "name", { text: "changed" });
    expect(edits.script("t")).toContain(`WHERE "id" = E'501'`);
    expect(edits.script("t")).not.toContain(`WHERE "id" = E'1'`);
  });

  it("an abandoned edit is neither counted nor summarised", async () => {
    const { edits } = paged({
      page1: [
        ["1", "a", null],
        ["2", "b", null],
      ],
    });
    await edits.load("t", "p", "node", `"public"."accounts"`);
    await edits.begin("t", "page1", 0, COLUMNS, ["name"]);
    await edits.begin("t", "page1", 1, COLUMNS, ["name"]);
    edits.set("t", 1, "name", { text: "B" });
    expect(edits.summary("t")).toBe("1 update");
    edits.release("t", 0);
    expect(edits.tabs.t!.rows[0]).toBeUndefined();
  });

  it("a change made on an earlier page is found again by key, not duplicated", async () => {
    const { edits } = paged({
      page1: [
        ["1", "a", null],
        ["2", "b", null],
      ],
      page2: [
        ["2", "b", null],
        ["3", "c", null],
      ],
    });
    await edits.load("t", "p", "node", `"public"."accounts"`);
    await edits.begin("t", "page1", 1, COLUMNS, ["name"]);
    edits.set("t", 1, "name", { text: "B" });
    await edits.begin("t", "page2", 0, COLUMNS, ["note"]);
    edits.set("t", 0, "note", { text: "n" });
    const script = edits.script("t");
    expect(script.match(/UPDATE/g)).toHaveLength(1);
    expect(script).toContain(
      `SET "name" = E'B', "note" = E'n' WHERE "id" = E'2'`,
    );
  });
});

describe("reading a row for an edit", () => {
  it("reads only the key and the edited column, so a huge value elsewhere does not block it", async () => {
    const { edits, reads } = paged({ page1: [["1", "a", "<huge>"]] });
    await edits.load("t", "p", "node", `"public"."accounts"`);
    const pending = await edits.begin("t", "page1", 0, COLUMNS, ["name"]);
    expect(pending?.original).toEqual({ id: "1", name: "a" });
    expect(reads.every((read) => !read.endsWith(":2-3"))).toBe(true);
    edits.set("t", 0, "name", { text: "A" });
    expect(edits.count("t")).toBe(1);
  });

  it("says why a value cannot be read instead of failing silently", async () => {
    const { edits } = paged({ page1: [["1", "<huge>", null]] });
    await edits.load("t", "p", "node", `"public"."accounts"`);
    expect(await edits.begin("t", "page1", 0, COLUMNS, ["name"])).toBeNull();
    expect(edits.tabs.t!.error).toBe(
      "Could not read this row: Copy is limited to 1 MiB of exact values. Export this result instead.",
    );
    expect(await edits.deleteRows("t", "page1", [0], COLUMNS)).toBeUndefined();
    expect(edits.deleted("t", 0)).toBe(true);
  });

  it("refuses to begin editing a row marked for deletion", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.deleteRows("t", "r", [0], COLUMNS);
    expect(await h.edits.begin("t", "r", 0, COLUMNS, ["name"])).toBeNull();
    expect(h.edits.deleted("t", 0)).toBe(true);
  });

  it("uses a savepoint script in manual transaction mode even before the first statement", async () => {
    const h = harness([["1", "a", null]]);
    const baseSession = h.deps.session;
    h.deps.session = (id) => ({
      ...baseSession(id),
      transactionMode: "manual",
    });
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    await h.edits.begin("t", "r", 0, COLUMNS, ["name"]);
    h.edits.set("t", 0, "name", { text: "A" });
    expect(h.edits.script("t").startsWith("SAVEPOINT sonicdb_edit;\n")).toBe(
      true,
    );
  });
});
