import { describe, expect, it, vi } from "vitest";
import { formatGridCopy, selectionBounds } from "../src/queries/gridCopy";

import { readGridCopy } from "../src/queries/gridCopyRead";
import { resultApi } from "../src/queries/results";

const cells = [
  [
    { data: "O'Reilly\tbook", isNull: false, encoding: "utf8" as const },
    { data: "", isNull: true, encoding: "utf8" as const },
  ],
  [
    { data: "", isNull: false, encoding: "utf8" as const },
    { data: "00ff", isNull: false, encoding: "hex" as const },
  ],
];

describe("result grid copy", () => {
  it("normalizes a cell rectangle and whole row or column selections", () => {
    expect(
      selectionBounds(
        {
          anchor: { row: 4, column: 2 },
          focus: { row: 2, column: 1 },
          mode: "cells",
        },
        10,
        [0, 1, 2, 3, 4],
      ),
    ).toEqual({ rowStart: 2, rowEnd: 5, columns: [1, 2] });
    expect(
      selectionBounds(
        {
          anchor: { row: 4, column: 2 },
          focus: { row: 2, column: 1 },
          mode: "rows",
        },
        10,
        [0, 1, 2, 3, 4],
      ),
    ).toEqual({ rowStart: 2, rowEnd: 5, columns: [0, 1, 2, 3, 4] });
    expect(
      selectionBounds(
        {
          anchor: { row: 4, column: 2 },
          focus: { row: 2, column: 1 },
          mode: "columns",
        },
        10,
        [0, 1, 2, 3, 4],
      ),
    ).toEqual({ rowStart: 0, rowEnd: 10, columns: [1, 2] });
  });

  it("copies a reversed selection in visual order without reading hidden cells", async () => {
    const bounds = selectionBounds(
      {
        mode: "cells",
        anchor: { row: 0, column: 1 },
        focus: { row: 1, column: 4 },
      },
      2,
      [4, 0, 1, 3],
    );
    const read = vi
      .spyOn(resultApi, "copyRange")
      .mockImplementation(async (_id, _set, r, end, c, right) =>
        Array.from({ length: end - r }, (_, row) =>
          Array.from({ length: right - c }, (_, i) => ({
            data: `${row},${c + i}`,
            isNull: false,
            encoding: "utf8" as const,
          })),
        ),
      );
    try {
      const rows = await readGridCopy("r", 0, 2, [], bounds);
      expect(rows.map((row) => row.map((cell) => cell.data))).toEqual([
        ["0,4", "0,0", "0,1"],
        ["1,4", "1,0", "1,1"],
      ]);
      expect(read.mock.calls.map((call) => call.slice(4))).toEqual([
        [4, 5],
        [0, 2],
      ]);
    } finally {
      read.mockRestore();
    }
  });

  it("copies exact values with Excel-safe quoting, NULL and binary distinction", () => {
    expect(
      formatGridCopy(
        "tsv",
        ["name", "payload"],
        cells,
        "postgresql",
        '"books"',
      ),
    ).toBe('"O\'Reilly\tbook"\tNULL\n\t\\x00ff');
    expect(
      formatGridCopy(
        "csv",
        ["name", "payload"],
        cells,
        "postgresql",
        '"books"',
      ),
    ).toBe('"name","payload"\n"O\'Reilly\tbook",\n"","\\x00ff"');
    expect(
      formatGridCopy(
        "json",
        ["name", "payload"],
        cells,
        "postgresql",
        '"books"',
      ),
    ).toBe(
      '[\n  {\n    "name": "O\'Reilly\\tbook",\n    "payload": null\n  },\n  {\n    "name": "",\n    "payload": "\\\\x00ff"\n  }\n]',
    );
    expect(
      formatGridCopy(
        "insert",
        ["name", "payload"],
        cells,
        "postgresql",
        '"books"',
      ),
    ).toBe(
      "INSERT INTO \"books\" (\"name\", \"payload\") VALUES\n  (E'O''Reilly\\tbook', NULL),\n  (E'', decode('00ff', 'hex'));",
    );
  });
  it("keeps duplicate and empty JSON column names distinct", () => {
    const json = formatGridCopy(
      "json",
      ["id", "id", ""],
      [
        [
          { data: "1", isNull: false, encoding: "utf8" },
          { data: "2", isNull: false, encoding: "utf8" },
          { data: "3", isNull: false, encoding: "utf8" },
        ],
      ],
      "postgresql",
    );
    expect(json).toContain('"id_2": "2"');
    expect(json).toContain('"_3": "3"');
  });
  it("quotes a literal CSV null marker so it remains distinct from NULL", () => {
    expect(
      formatGridCopy(
        "csv",
        ["v"],
        [
          [{ data: "\\N", isNull: false, encoding: "utf8" }],
          [{ data: "", isNull: true, encoding: "utf8" }],
        ],
        "postgresql",
      ),
    ).toBe('"v"\n"\\N"\n');
  });
});

it("copies a single column as a SQL IN clause", () => {
  expect(
    formatGridCopy(
      "in",
      ["name"],
      cells.map((row) => [row[0]!]),
      "postgresql",
    ),
  ).toBe("IN (E'O''Reilly\\tbook', E'')");
});

it("escapes Markdown table delimiters and line breaks", () => {
  expect(
    formatGridCopy(
      "markdown",
      ["a|b"],
      [[{ data: "x\ny", encoding: "utf8", isNull: false }]],
      "postgresql",
    ),
  ).toBe("| a\\|b |\n| --- |\n| x<br>y |");
});

it("preserves exact numeric IDs in an IN clause", () => {
  expect(
    formatGridCopy(
      "in",
      ["id"],
      [[{ data: "18446744073709551615", encoding: "utf8", isNull: false }]],
      "clickhouse",
      undefined,
      "Nullable(UInt64)",
    ),
  ).toBe("IN (18446744073709551615)");
});

it("retains exact numeric and boolean literals without coercing text columns", () => {
  const row = ["18446744073709551615", "t", "0012"].map((data) => ({
    data,
    encoding: "utf8" as const,
    isNull: false,
  }));
  const types = ["UInt64", "bool", "String"];
  const names = ["id", "active", "code"];
  expect(
    formatGridCopy("json", names, [row], "postgresql", undefined, types),
  ).toContain('"id": 18446744073709551615');
  expect(
    formatGridCopy("insert", names, [row], "postgresql", undefined, types),
  ).toContain("(18446744073709551615, TRUE, E'0012')");
});
