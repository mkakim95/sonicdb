import { describe, expect, it } from "vitest";
import { createResultChart, type ChartType } from "../src/queries/resultChart";
import { chartTickLabels } from "../src/components/drawResultChart";
import type { ViewCell } from "../src/queries/results";

const cell = (text: string, truncated = false): ViewCell => ({
  text,
  truncated,
  isNull: false,
  encoding: "utf8",
});

function buildResultChart(
  type: ChartType,
  values: ViewCell[],
  categories: ViewCell[],
  offset: number,
) {
  const chart = createResultChart(type, offset, categories.length > 0);
  values.forEach((value, row) => chart.add(row, value, categories[row]));
  return chart.finish();
}

describe("result charts", () => {
  it("keeps nearby numeric axis ticks distinguishable", () => {
    expect(
      chartTickLabels([1_000_000, 1_000_000.5, 1_000_001, 1_000_001]),
    ).toEqual([
      { value: 1_000_000, label: "1000000" },
      { value: 1_000_000.5, label: "1000000.5" },
      { value: 1_000_001, label: "1000001" },
    ]);
  });
  it("sums repeated categories without interpreting shortened values", () => {
    const categories = [
      cell("East"),
      cell("East"),
      cell("West"),
      cell("East", true),
    ];
    const values = [cell("-2.5"), cell("7"), cell("400", true), cell("15")];
    expect(buildResultChart("bar", values, categories, 0)).toMatchObject({
      plottedRows: 2,
      marks: [{ label: "East", value: 4.5 }],
    });
  });

  it("includes the maximum in the last histogram bin while ignoring nonnumeric values", () => {
    const values = [cell("0"), cell("2"), cell("4"), cell("5"), cell("0xff")];
    expect(buildResultChart("histogram", values, [], 0)).toMatchObject({
      plottedRows: 4,
      marks: [{ value: 2 }, { value: 2 }],
    });
  });

  it("retains row positions and gaps when plotting a line from a page", () => {
    const values = [cell("1"), cell("NaN"), cell("3")];
    expect(buildResultChart("line", values, [], 500)).toMatchObject({
      plottedRows: 2,
      marks: [
        { x: 501, value: 1 },
        { x: 503, value: 3 },
      ],
    });
  });
});
