import { it, expect } from "vitest";
import { templateFor } from "../src/editor/liveTemplates";
import { createSqlState } from "../src/editor/config";
import { expandTemplate } from "../src/editor/liveTemplates";
import type { EditorView } from "@codemirror/view";

it("limits write templates to supported writable engines", () => {
  expect(templateFor("upd", "clickhouse", false)).toBeNull();
  expect(templateFor("ins", "clickhouse", false)).toContain(":value");
  expect(templateFor("upd", "redshift", false)).toContain(":id");
  for (const key of ["ins", "upd", "SEL"])
    expect(templateFor(key, "postgresql", true)).toBeNull();
  expect(templateFor("sel", "postgresql", true)).toContain("SELECT");
});

it.each([
  "SELECT sel",
  "-- sel",
  "'sel",
  "a.sel",
  "/* sel",
  "sel.foo",
  "select",
  "sel_2",
  "SEL",
  "sel" + " ".repeat(100001),
])("leaves non-statement abbreviations to normal indentation (%#)", (doc) => {
  const head = doc.toLowerCase().lastIndexOf("sel") + 3;
  const state = createSqlState(doc).update({
    selection: { anchor: head },
  }).state;
  expect(expandTemplate("postgresql", false)({ state } as EditorView)).toBe(
    false,
  );
});
