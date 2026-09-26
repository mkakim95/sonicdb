import { describe, expect, it } from "vitest";
import { parseSpreadsheetPaste } from "../src/queries/spreadsheetPaste";

describe("spreadsheet range paste", () => {
  it("reads an Excel rectangle with a trailing row break", () => {
    expect(parseSpreadsheetPaste("a\tb\r\nc\td\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });
  it("keeps quoted tabs, newlines, quotes and empty cells", () => {
    expect(
      parseSpreadsheetPaste('"a\tb"\t"two\nlines"\t\r\n"x""y"\t0\t'),
    ).toEqual([
      ["a\tb", "two\nlines", ""],
      ['x"y', "0", ""],
    ]);
  });
  it("rejects a ragged range before a cell is changed", () => {
    expect(() => parseSpreadsheetPaste("a\tb\nc")).toThrow(/different numbers/);
  });
});
