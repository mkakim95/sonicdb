import { describe, expect, it, vi } from "vitest";
import type { ConnectionProfile } from "../src/connections/types";
import {
  STALE_ROUTE,
  STALE_TABLE,
  useTableDesigner,
  type DesignerApi,
} from "../src/designer/useTableDesigner";
import { designerStructure } from "./designerFixtures";

const profile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "sonicdb",
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  ssh: null,
  readOnly: false,
} as unknown as ConnectionProfile;
const modify = {
  kind: "modify" as const,
  database: "sonicdb",
  namespace: "designer_fixture",
  name: "orders",
  nodeId: "t\u001fsonicdb\u001fdesigner_fixture\u001forders",
};
const api = (over: Partial<DesignerApi> = {}): DesignerApi => ({
  tableStructure: vi.fn(async () => designerStructure("postgres-orders.json")),
  columnTypes: vi.fn(async () => ["integer", "text"]),
  listing: vi.fn(async () => []),
  ...over,
});
const guard = (...current: [ConnectionProfile?]) => ({
  profile: () => (current.length ? current[0] : profile),
});

describe("the table designer", () => {
  it("starts Add column with one empty column and prepares only its addition", async () => {
    const reads = api();
    const designer = useTableDesigner(
      reads,
      profile,
      { ...modify, kind: "addColumn" },
      guard(),
    );
    await designer.load();
    const column = designer.draft.value.columns.at(-1)!;
    expect(column.original).toBeNull();
    expect(column.name).toBe("");
    expect(designer.changed.value).toBe(false);
    expect(designer.canApply.value).toBe(false);
    column.name = "priority";
    column.dataType = "integer";
    column.notNull = true;
    column.defaultExpression = "0";
    expect(await designer.prepare(false)).toEqual({
      sql: 'ALTER TABLE "designer_fixture"."orders" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;\n',
      title: "Add column to orders",
      database: "sonicdb",
      run: false,
    });
    expect(reads.tableStructure).toHaveBeenCalledTimes(2);
    await designer.load();
    expect(
      designer.draft.value.columns.filter((item) => item.original === null),
    ).toHaveLength(1);
    expect(designer.draft.value.columns.at(-1)?.name).toBe("");
    expect(designer.changed.value).toBe(false);
  });

  it("opens an unchanged table with nothing to apply", async () => {
    const designer = useTableDesigner(api(), profile, modify, guard());
    await designer.load();
    expect(designer.status.value).toBe("ready");
    expect(designer.script.value?.statements).toEqual([]);
    expect(designer.canApply.value).toBe(false);
    expect(designer.changed.value).toBe(false);
    expect(designer.typeNames.value).toEqual(["integer", "text"]);
  });

  it("hands off the script once the table is still what it read", async () => {
    const reads = api();
    const designer = useTableDesigner(reads, profile, modify, guard());
    await designer.load();
    designer.draft.value.comment = "Changed";
    expect(designer.changed.value).toBe(true);
    const handoff = await designer.prepare(true);
    expect(handoff).toEqual({
      sql: `COMMENT ON TABLE "designer_fixture"."orders" IS E'Changed';\n`,
      title: "Modify table orders",
      database: "sonicdb",
      run: true,
    });
    expect(reads.tableStructure).toHaveBeenCalledTimes(2);
  });

  it("refuses when the table changed on the server", async () => {
    const original = designerStructure("postgres-orders.json");
    const changed = { ...original, comment: "Someone else" };
    const reads = api({
      tableStructure: vi
        .fn()
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce(changed),
    });
    const designer = useTableDesigner(reads, profile, modify, guard());
    await designer.load();
    designer.draft.value.comment = "Mine";
    expect(await designer.prepare(true)).toBeNull();
    expect(designer.applyError.value).toBe(STALE_TABLE);
    expect(designer.stale.value).toBe(true);
    expect(designer.canApply.value).toBe(false);
  });

  it("refuses when the profile's route changed or it was deleted", async () => {
    for (const current of [
      { ...profile, host: "elsewhere.test" } as ConnectionProfile,
      undefined,
    ]) {
      const designer = useTableDesigner(api(), profile, modify, guard(current));
      await designer.load();
      designer.draft.value.comment = "Mine";
      expect(await designer.prepare(false)).toBeNull();
      expect(designer.applyError.value).toBe(STALE_ROUTE);
    }
  });

  it("creates from a blank draft without reading a table", async () => {
    const reads = api();
    const designer = useTableDesigner(
      reads,
      profile,
      { kind: "create", database: "sonicdb", namespace: "public" },
      guard(),
    );
    await designer.load();
    expect(reads.tableStructure).not.toHaveBeenCalled();
    expect(designer.problems.value.map((problem) => problem.field)).toEqual([
      "name",
    ]);
    designer.draft.value.name = "t";
    expect((await designer.prepare(false))?.title).toBe("Create table t");
  });

  it("reports a failed read and keeps the server's suggestions optional", async () => {
    const designer = useTableDesigner(
      api({
        tableStructure: async () => Promise.reject("gone"),
        columnTypes: async () => Promise.reject("no"),
      }),
      profile,
      modify,
      guard(),
    );
    await designer.load();
    expect(designer.status.value).toBe("failed");
    expect(designer.loadError.value).toBe("Could not read orders: gone");
    expect(designer.typeNames.value.length).toBeGreaterThan(0);
  });
});

it("refuses to edit a column that disappeared before the dialog loaded", async () => {
  const designer = useTableDesigner(
    api(),
    profile,
    { ...modify, kind: "editColumn", column: "removed_column" },
    guard(),
  );
  await designer.load();
  expect(designer.status.value).toBe("failed");
  expect(designer.loadError.value).toContain("column no longer exists");
  expect(designer.canApply.value).toBe(false);
});
