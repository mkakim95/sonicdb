import { describe, expect, it } from "vitest";
import {
  useTableEdits,
  type TableEditsDeps,
} from "../src/queries/useTableEdits";
import type { RelationInfo } from "../src/metadata/types";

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

function harness(page: (string | null)[][], relationInfo: RelationInfo = info) {
  const ran: string[] = [];
  let status: "completed" | "failed" = "completed";
  let transaction: "none" | "active" | "failed" = "none";
  let reloads = 0;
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
    },
    session: () => ({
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
                },
              ]
            : [],
      } as never,
      snapshot: { transaction } as never,
    }),
    reloadPage: async () => {
      reloads++;
    },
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
    inTransaction: (value: typeof transaction) => {
      transaction = value;
    },
    reloads: () => reloads,
  };
}

describe("useTableEdits", () => {
  it("adds and removes an insert without touching the page", async () => {
    const h = harness([["1", "a", null]]);
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const id = h.edits.addRow("t");
    h.edits.setNew("t", id, "name", { text: "new" });
    expect(h.edits.count("t")).toBe(1);
    expect(h.edits.summary("t")).toBe("1 insert");
    expect(h.edits.script("t")).toContain("INSERT INTO");
    h.edits.removeInsert("t", id);
    expect(h.edits.count("t")).toBe(0);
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
    await h.edits.load("t", "p", "node", `"public"."accounts"`);
    const id = await h.edits.duplicateRow("t", "r", 0, COLUMNS);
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
      "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.",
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
    session: () => ({ outcome: null, snapshot: null }),
    reloadPage: async () => {},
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
});
