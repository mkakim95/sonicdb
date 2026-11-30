import { describe, expect, it } from "vitest";
import {
  exportFormatLabels,
  exportOptionsProblem,
} from "../src/queries/fullExport";
describe("full export options", () => {
  it("requires a literal SQL target table and rejects control characters", () => {
    expect(
      exportOptionsProblem({
        format: "sql",
        target: { table: "", namespace: "" },
      }),
    ).toBeTruthy();
    expect(
      exportOptionsProblem({
        format: "sql",
        target: { table: "a\0b", namespace: "" },
      }),
    ).toBeTruthy();
    expect(
      exportOptionsProblem({
        format: "sql",
        target: { table: 'a"b', namespace: "public" },
      }),
    ).toBe("");
  });
  it("does not require a SQL target for other formats", () => {
    for (const format of ["csv", "json", "markdown", "ndjson", "xlsx"] as const)
      expect(exportOptionsProblem({ format })).toBe("");
  });
  it("names the selected JSON format in the export status", () => {
    expect(exportFormatLabels).toMatchObject({
      json: "JSON",
      ndjson: "NDJSON",
    });
  });
});
