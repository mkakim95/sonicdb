import { expect, it } from "vitest";
import { summarizeSelection } from "../src/queries/selectionSummary";

it("reports selected cells and sums only numeric columns", () => {
  const summary = summarizeSelection(
    [
      [
        { data: "10", isNull: false, encoding: "utf8" },
        { data: "12", isNull: false, encoding: "utf8" },
      ],
      [
        { data: "20", isNull: false, encoding: "utf8" },
        { data: "34", isNull: false, encoding: "utf8" },
      ],
    ],
    ["integer", "text"],
  );
  expect(summary).toEqual({ count: 4, sum: 30, average: 15 });
});

it("does not report a rounded sum for an unsafe integer", () => {
  expect(
    summarizeSelection(
      [[{ data: "18446744073709551615", isNull: false, encoding: "utf8" }]],
      ["UInt64"],
    ),
  ).toEqual({ count: 1, sum: null, average: null });
});

it("keeps an exact sum when an intermediate integer total leaves the safe range", () => {
  const rows = ["9007199254740991", "2", "-9007199254740991"].map((data) => [
    { data, isNull: false, encoding: "utf8" as const },
  ]);
  expect(summarizeSelection(rows, ["bigint"])).toEqual({
    count: 3,
    sum: 2,
    average: 2 / 3,
  });
});
