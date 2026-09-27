import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  editability,
  literal,
  RECOVER_SAVEPOINT,
  updateScript,
  wrapInSavepoint,
  batchScript,
  type EditableTable,
  type PendingRow,
  type RowVersion,
} from "../src/queries/tableEdits";
import type { RelationInfo } from "../src/metadata/types";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/edits/${name}`, import.meta.url), "utf8");

const column = (
  name: string,
  extra: Partial<RelationInfo["columns"][0]> = {},
) => ({
  name,
  dataType: "text",
  notNull: false,
  hasDefault: false,
  generated: false,
  identityAlways: false,
  ...extra,
});
const accounts: RelationInfo = {
  view: false,
  columns: [
    column("id", { dataType: "bigint", notNull: true }),
    column("name"),
    column("note"),
    column("doubled", { generated: true, hasDefault: true }),
    column("serial", { identityAlways: true, hasDefault: true }),
  ],
  rowKey: { kind: "primary", name: "accounts_pkey", columns: ["id"] },
  keys: [],
  foreignKeys: [],
  referencedBy: [],
  indexes: [],
};
const FROM = `"edit_live"."accounts"`;
const version: RowVersion = {
  tableOid: "16384",
  xmin: "123456",
  ctid: "(0,7)",
};

describe("editability", () => {
  it("allows the columns a user may write and keys the row by its primary key", () => {
    const result = editability(FROM, accounts);
    expect(result.editable).toBe(true);
    if (!result.editable) return;
    expect(result.table.key).toEqual(["id"]);
    expect([...result.table.editable]).toEqual(["id", "name", "note"]);
  });
  it("says why a table without a row key or a view cannot be edited", () => {
    expect(editability(FROM, { ...accounts, rowKey: null })).toEqual({
      editable: false,
      reason:
        "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.",
    });
    expect(editability(FROM, { ...accounts, view: true })).toEqual({
      editable: false,
      reason: "Views are read-only here.",
    });
  });
});

describe("literal", () => {
  it("escapes quotes and backslashes and keeps everything else", () => {
    expect(literal({ text: `O'Brien \\ 😀\nline two` })).toBe(
      `E'O''Brien \\\\ 😀\nline two'`,
    );
    expect(literal({ text: "" })).toBe(`E''`);
    expect(literal(null)).toBe("NULL");
  });
});

describe("updateScript", () => {
  const table = (editability(FROM, accounts) as { table: EditableTable }).table;
  const rows: PendingRow[] = [
    {
      key: ["9007199254740993"],
      original: { id: "9007199254740993", name: "x", note: "y" },
      changes: { name: { text: `O'Brien \\ 😀\nline two` }, note: null },
      version,
    },
    {
      key: ["2"],
      original: { id: "2", name: "b", note: null },
      changes: { name: { text: "" } },
      version,
    },
  ];
  it("matches the original key and all three row version fields", () => {
    const script = updateScript(table, [
      {
        key: ["9007199254740993"],
        original: {},
        version,
        changes: { id: { text: "9007199254740994" } },
      },
    ]);
    expect(script).toContain(
      "SET \"id\" = E'9007199254740994' WHERE \"id\" = E'9007199254740993'",
    );
    expect(script).toContain(
      "AND tableoid = E'16384'::oid AND xmin = E'123456'::xid AND ctid = E'(0,7)'::tid",
    );
    expect(script).toContain("ERRCODE = 'SDB01'");
  });
  it("rejects missing or malformed versions before emitting DML", () => {
    expect(() =>
      updateScript(table, [
        { key: ["1"], original: {}, changes: { name: { text: "X" } } } as never,
      ]),
    ).toThrow(/version/i);
    expect(() =>
      updateScript(table, [
        {
          key: ["1"],
          original: {},
          version: { ...version, ctid: "(0,7); DROP TABLE x" },
          changes: { name: { text: "X" } },
        },
      ]),
    ).toThrow(/version/i);
  });
  it("writes one checked UPDATE per row inside one DO block", () => {
    expect(updateScript(table, rows)).toBe(fixture("update.sql"));
  });
  it("wraps the block in a savepoint inside the user's transaction", () => {
    expect(wrapInSavepoint(updateScript(table, rows))).toBe(
      fixture("update-savepoint.sql"),
    );
    expect(RECOVER_SAVEPOINT).toBe(fixture("recover-savepoint.sql"));
  });
  it("never lets a value close the block's dollar quote", () => {
    const script = updateScript(table, [
      {
        key: ["1"],
        original: {},
        version,
        changes: { name: { text: "$sonicdb$" } },
      },
    ]);
    expect(script.startsWith("DO $sonicdb1$\n")).toBe(true);
    expect(script.endsWith("\n$sonicdb1$;\n")).toBe(true);
  });
  it("leaves out a row with no changes and refuses a column it may not write", () => {
    expect(
      updateScript(table, [{ key: ["1"], original: {}, version, changes: {} }]),
    ).toBe("");
    expect(() =>
      updateScript(table, [
        {
          key: ["1"],
          original: {},
          version,
          changes: { doubled: { text: "4" } },
        },
      ]),
    ).toThrow("doubled cannot be edited.");
  });
  it("deletes before updates and inserts, with defaults for omitted cells", () => {
    const script = batchScript(table, {
      deletes: [{ key: ["2"], original: { id: "2" }, version, changes: {} }],
      updates: [
        {
          key: ["1"],
          original: { id: "1" },
          version,
          changes: { name: { text: "A" } },
        },
      ],
      inserts: [{ id: 7, values: { id: { text: "3" }, name: { text: "c" } } }],
    });
    expect(script).toBe(fixture("rows.sql"));
    expect(script.indexOf("DELETE FROM")).toBeLessThan(
      script.indexOf("UPDATE"),
    );
    expect(script.indexOf("UPDATE")).toBeLessThan(
      script.indexOf("INSERT INTO"),
    );
    expect(script).toContain(
      `INSERT INTO "edit_live"."accounts" ("id", "name", "note") VALUES (E'3', E'c', DEFAULT)`,
    );
    expect(script).not.toContain('"doubled"');
    expect(script).not.toContain('"serial"');
  });
  it("drops an update to a deleted row and can insert defaults only", () => {
    const row = {
      key: ["2"],
      original: { id: "2" },
      version,
      changes: { name: { text: "X" } },
    };
    const script = batchScript(table, {
      deletes: [row],
      updates: [row],
      inserts: [{ id: 8, values: {} }],
    });
    expect(script).not.toContain("UPDATE");
    expect(script).toContain(
      `INSERT INTO "edit_live"."accounts" DEFAULT VALUES`,
    );
  });
});
