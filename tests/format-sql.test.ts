import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { Engine } from "../src/connections/types";
import { formatSql } from "../src/editor/format";

const apply = (state: EditorState, engine?: Engine) => {
  const outcome = formatSql(state, engine);
  if (!outcome || "error" in outcome) return outcome;
  return state.update(outcome.change).state.doc.toString();
};

describe("formatting SQL", () => {
  it("lays out the whole tab, keeping the case keywords were typed in", () => {
    const state = EditorState.create({
      doc: "select id, name from users where id = 1;\n",
    });
    expect(apply(state)).toBe(
      "select\n  id,\n  name\nfrom\n  users\nwhere\n  id = 1;\n",
    );
  });
  it("formats only the selection when there is one", () => {
    const doc = "-- keep me\nSELECT a,b FROM t;";
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("SELECT"), head: doc.length },
    });
    expect(apply(state)).toBe("-- keep me\nSELECT\n  a,\n  b\nFROM\n  t;");
  });
  it("speaks ClickHouse on a ClickHouse tab", () => {
    const state = EditorState.create({
      doc: "SELECT a FROM db.t FINAL PREWHERE x = 1",
    });
    expect(apply(state, "clickhouse")).toBe(
      "SELECT\n  a\nFROM\n  db.t FINAL\nPREWHERE\n  x = 1",
    );
  });
  it("formats a Redshift QUALIFY clause", () => {
    const state = EditorState.create({
      doc: "select id from sales qualify row_number() over (order by id) = 1",
    });
    expect(apply(state, "redshift")).toBe(
      "select\n  id\nfrom\n  sales\nqualify\n  row_number() over (\n    order by\n      id\n  ) = 1",
    );
  });
  it("changes nothing it cannot parse, and nothing already formatted", () => {
    const broken = formatSql(
      EditorState.create({ doc: "SELECT 'unterminated" }),
      "postgresql",
    );
    expect(broken).toMatchObject({
      error: expect.stringMatching(/^Could not format/),
    });
    expect(formatSql(EditorState.create({ doc: "   " }), undefined)).toBeNull();
    expect(
      formatSql(EditorState.create({ doc: "SELECT\n  1" }), "postgresql"),
    ).toBeNull();
  });
});
