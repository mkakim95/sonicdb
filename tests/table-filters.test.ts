import { expect, it } from "vitest";
import { combine, predicate } from "../src/queries/tableFilters";
it("groups an existing disjunction", () => {
  expect(combine("WHERE a OR b;", "c", "AND")).toBe("(a OR b) AND (c)");
});
it("matches NULL separately in a selection", () => {
  const one = { data: "1", encoding: "utf8" as const, isNull: false };
  const nil = { ...one, data: "", isNull: true };
  expect(predicate("postgresql", "id", "int8", [one, nil, one], "in")).toBe(
    '("id" IN (1) OR "id" IS NULL)',
  );
});

it("protects grouped conditions from line comments", () => {
  expect(combine("", "a", "OR")).toBe("a");
  for (const suffix of ["-- comment", "# comment"])
    expect(combine("a " + suffix, "b", "OR")).toBe(
      "(a " + suffix + "\n) OR (b)",
    );
});
it("handles nullable exclusions and unavailable defaults", () => {
  const nil = { data: "", isNull: true, encoding: "utf8" as const };
  const term = (mode: "exclude" | "in" | "null" | "notNull") =>
    predicate("postgresql", "n", "text", [nil], mode);
  expect(term("exclude")).toBe('"n" IS NOT NULL');
  expect(term("in")).toBe('"n" IS NULL');
  expect(term("null")).toBe('"n" IS NULL');
  expect(term("notNull")).toBe('"n" IS NOT NULL');
  expect(() =>
    predicate("postgresql", "n", "text", [{ ...nil, isDefault: true }], "in"),
  ).toThrow();
});
it("quotes names, text and binary values for the destination", () => {
  const cell = { data: "  O'Neil ", encoding: "utf8" as const, isNull: false };
  expect(predicate("postgresql", 'a"b', "text", [cell], "exclude")).toBe(
    `"a""b" <> E'  O''Neil '`,
  );
  expect(
    predicate(
      "clickhouse",
      "a",
      "String",
      [{ ...cell, data: "a\\b" }],
      "equal",
    ),
  ).toBe("`a` = 'a\\\\b'");
  expect(
    predicate(
      "redshift",
      "blob",
      "varbyte",
      [{ ...cell, data: "ff", encoding: "hex" }],
      "equal",
    ),
  ).toBe(`"blob" = TO_VARBYTE('ff', 'hex')`);
});
