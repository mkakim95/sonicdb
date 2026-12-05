import { describe, expect, it } from "vitest";
import { mappingProblem, suggestColumnMapping } from "../src/queries/csvImport";
import type { RelationColumn } from "../src/metadata/types";

const column = (name: string, generated = false): RelationColumn => ({
  name,
  dataType: "text",
  notNull: false,
  hasDefault: false,
  generated,
  identityAlways: false,
});

describe("CSV column mapping", () => {
  it("preserves exact matches for column names with surrounding spaces", () => {
    expect(
      suggestColumnMapping(
        [" amount ", "amount", " TOTAL "],
        [column("amount"), column(" amount "), column("total")],
      ),
    ).toEqual([" amount ", "amount", "total"]);
  });
  it("reserves exact matches before assigning case-insensitive headers", () => {
    expect(
      suggestColumnMapping(
        ["NAME", "name", "VALUE"],
        [column("name"), column("value")],
      ),
    ).toEqual([null, "name", "value"]);
    expect(
      suggestColumnMapping(["NaMe", "name"], [column("NAME"), column("name")]),
    ).toEqual(["NAME", "name"]);
  });
  it("matches names and avoids assigning a column twice", () => {
    expect(
      suggestColumnMapping(
        ["name", "NAME", "VALUE", "unknown", "computed"],
        [column("name"), column("value"), column("computed", true)],
      ),
    ).toEqual(["name", null, "value", null, null]);
  });
  it("requires one unique target column", () => {
    expect(mappingProblem([null, null])).toMatch(/at least one/);
    expect(mappingProblem(["id", "id"])).toMatch(/only once/);
    expect(mappingProblem(["id", "name"])).toBeNull();
  });
});

it("formats staged rows separately from uploaded bytes", async () => {
  const { csvProgressLabel } = await import("../src/queries/csvImport");
  expect(
    csvProgressLabel({ stage: "preparing", rows: 25, bytes: 0 }, 100),
  ).toContain("25 of 100 rows");
  expect(
    csvProgressLabel({ stage: "uploading", rows: 100, bytes: 2048 }, 100),
  ).toContain("2.0 KiB");
});

it("describes import confirmation without naming a database engine", async () => {
  const { csvProgressLabel } = await import("../src/queries/csvImport");
  expect(
    csvProgressLabel({ stage: "finishing", rows: 100, bytes: 2048 }, 100),
  ).toBe("Waiting for the database to confirm the import…");
});
