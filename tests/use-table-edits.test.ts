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
const version = { tableOid: "16384", xmin: "8", ctid: "(0,1)" };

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
    readVersion: async () => version,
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
