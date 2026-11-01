import { describe, expect, it } from "vitest";
import {
  addColumn,
  addIndex,
  blankDraft,
  canMoveColumn,
  columnName,
  draftFromStructure,
  isPrimaryColumn,
  removeColumn,
  removeItem,
  setPrimaryColumn,
} from "../src/designer/model";
import { designerStructure } from "./designerFixtures";

const orders = () =>
  draftFromStructure(designerStructure("postgres-orders.json"));
const column = (draft: ReturnType<typeof orders>, name: string) =>
  draft.columns.find((item) => item.original === name)!;

describe("a draft read from the server", () => {
  it("refers to columns by identity, so a rename keeps every reference", () => {
    const draft = orders();
    const status = column(draft, "Status");
    status.name = "state";
    const index = draft.indexes.find(
      (item) => item.name === "orders_created_idx",
    )!;
    expect(index.parts).toEqual([{ column: column(draft, "created_at").uid }]);
    const key = draft.keys.find((item) => item.primary)!;
    expect(key.columns.map((uid) => columnName(draft, uid))).toEqual(["id"]);
    expect(columnName(draft, status.uid)).toBe("state");
  });

  it("keeps an expression part as text and server values unchanged", () => {
    const draft = orders();
    const lower = draft.indexes.find(
      (item) => item.name === "orders_status_lower_idx",
    )!;
    expect(lower.parts).toHaveLength(1);
    expect("expression" in lower.parts[0]!).toBe(true);
    expect(column(draft, "Status").defaultExpression).toBe("'new'::text");
    expect(column(draft, "id").identity).toBe("byDefault");
  });

  it("marks an existing column dropped with the keys and indexes that use it", () => {
    const draft = orders();
    removeColumn(draft, column(draft, "note").uid);
    expect(column(draft, "note").dropped).toBe(true);
    expect(
      draft.keys.find((item) => item.name === "orders_note_unique")!.dropped,
    ).toBe(true);
    expect(
      draft.indexes.find((item) => item.name === "orders_note_pattern_idx")!
        .dropped,
    ).toBe(true);
    expect(draft.keys.find((item) => item.primary)!.dropped).toBe(false);
  });

  it("removes a new item outright instead of marking it", () => {
    const draft = orders();
    const added = addColumn(draft);
    const index = addIndex(draft);
    index.parts = [{ column: added.uid }];
    removeColumn(draft, added.uid);
    expect(draft.columns.some((item) => item.uid === added.uid)).toBe(false);
    expect(index.parts).toEqual([]);
    removeItem(draft, "indexes", index.uid);
    expect(draft.indexes.some((item) => item.uid === index.uid)).toBe(false);
  });

  it("moves only new PostgreSQL columns, and only among new ones", () => {
    const draft = orders();
    const first = addColumn(draft);
    const second = addColumn(draft);
    expect(canMoveColumn(draft, second.uid, -1)).toBe(true);
    expect(canMoveColumn(draft, first.uid, -1)).toBe(false);
    expect(canMoveColumn(draft, column(draft, "note").uid, 1)).toBe(false);
  });
});

describe("a blank draft", () => {
  it("starts PostgreSQL with an identity primary key and ClickHouse with ORDER BY id", () => {
    const pg = blankDraft("postgresql", "sonicdb", "public");
    expect(pg.columns[0]).toMatchObject({
      name: "id",
      dataType: "bigint",
      identity: "always",
      notNull: true,
    });
    expect(pg.keys[0]).toMatchObject({
      primary: true,
      columns: [pg.columns[0]!.uid],
    });
    const ch = blankDraft("clickhouse", "analytics", "analytics");
    expect(ch.columns[0]).toMatchObject({ name: "id", dataType: "UInt64" });
    expect(ch.clickhouse).toMatchObject({ engine: "MergeTree", orderBy: "id" });
    expect(ch.keys).toEqual([]);
  });

  it("edits the one primary key from a column, dropping it once empty", () => {
    const draft = blankDraft("postgresql", "sonicdb", "public");
    const id = draft.columns[0]!;
    const tenant = addColumn(draft);
    setPrimaryColumn(draft, tenant, true);
    expect(draft.keys).toHaveLength(1);
    expect(draft.keys[0]!.columns).toEqual([id.uid, tenant.uid]);
    expect(tenant.notNull).toBe(true);
    setPrimaryColumn(draft, id, false);
    setPrimaryColumn(draft, tenant, false);
    expect(draft.keys).toEqual([]);
    expect(isPrimaryColumn(draft, tenant)).toBe(false);
    setPrimaryColumn(draft, tenant, true);
    expect(draft.keys[0]).toMatchObject({
      primary: true,
      columns: [tenant.uid],
    });
  });
});
