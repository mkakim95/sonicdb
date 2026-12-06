import { resultApi, type ViewCell } from "./results";
import { formatCount } from "../formatCount";

export const chartTypes = {
  bar: "Bar",
  line: "Line",
  pie: "Pie",
  scatter: "Scatter",
  histogram: "Histogram",
};
export type ChartType = keyof typeof chartTypes;

export interface ChartMark {
  x: number;
  value: number;
  label?: string;
}

export interface ResultChart {
  type: ChartType;
  marks: ChartMark[];
  plottedRows: number;
  histogramRange?: [number, number];
  groupedCategories?: number;
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function text(cell: ViewCell | undefined) {
  if (!cell || cell.isNull || cell.truncated || cell.encoding !== "utf8")
    return;
  return cell.text;
}

function numeric(value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed || !decimal.test(trimmed)) return;
  const number = Number(trimmed);
  if (Number.isFinite(number)) return number;
}

function histogram(
  values: number[],
): Pick<ResultChart, "marks" | "histogramRange"> {
  if (!values.length) return { marks: [] };
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const count =
    min === max ? 1 : Math.min(30, Math.ceil(Math.sqrt(values.length)));
  const marks = Array.from({ length: count }, (_, x) => ({ x, value: 0 }));
  const range = max - min;
  for (const value of values) {
    // Halve both ends before subtracting if the full range overflows.
    const fraction = Number.isFinite(range)
      ? (value - min) / (range || 1)
      : (value / 2 - min / 2) / (max / 2 - min / 2);
    marks[Math.min(count - 1, Math.floor(fraction * count))]!.value++;
  }
  return { marks, histogramRange: [min, max] };
}

/** Accumulate marks as each window arrives without retaining the IPC cells. */
export function createResultChart(
  type: ChartType,
  rowOffset: number,
  hasX: boolean,
) {
  const groups = new Map<string, number>();
  const marks: ChartMark[] = [];
  const histogramValues: number[] = [];
  let plottedRows = 0;

  function add(row: number, yCell: ViewCell | undefined, xCell?: ViewCell) {
    const value = numeric(text(yCell));
    if (value === undefined || (type === "pie" && value <= 0)) return;
    const ordinal = rowOffset + row + 1;
    const category = text(xCell);
    if (hasX && category === undefined) return;

    if (type === "bar" || type === "pie") {
      const key = category ?? formatCount(ordinal);
      groups.set(key, (groups.get(key) ?? 0) + value);
    } else if (type === "histogram") {
      histogramValues.push(value);
    } else if (type === "scatter") {
      const x = hasX ? numeric(category) : ordinal;
      if (x === undefined) return;
      marks.push({ x, value });
    } else {
      marks.push({ x: ordinal, value, label: category });
    }
    plottedRows++;
  }

  function finish(): ResultChart {
    if (type === "histogram")
      return { type, plottedRows, ...histogram(histogramValues) };
    if (type === "bar" || type === "pie") {
      let groupedCategories = 0;
      let categories = [...groups];
      if (type === "pie" && categories.length > 12) {
        categories.sort((a, b) => b[1] - a[1]);
        const other = categories.splice(11);
        groupedCategories = other.length;
        categories.push([
          `Other (${formatCount(groupedCategories)})`,
          other.reduce((sum, [, value]) => sum + value, 0),
        ]);
      }
      for (const [label, value] of categories) {
        if (!Number.isFinite(value))
          throw new Error("A category total is too large to plot.");
        marks.push({ x: marks.length, label, value });
      }
      return { type, plottedRows, marks, groupedCategories };
    }
    return { type, plottedRows, marks };
  }

  return { add, finish };
}

export async function readResultChart(options: {
  resultId: string;
  setIndex: number;
  rowCount: number;
  rowOffset: number;
  type: ChartType;
  y: number;
  x: number | null;
  cancelled: () => boolean;
}): Promise<ResultChart | undefined> {
  const { resultId, setIndex, rowCount, rowOffset, type, x, y, cancelled } =
    options;
  const chart = createResultChart(type, rowOffset, x !== null);
  const firstColumn = Math.min(x ?? y, y);
  const adjacent = x === null || Math.abs(x - y) <= 1;
  for (let start = 0; start < rowCount; start += 200) {
    const count = Math.min(200, rowCount - start);
    const read = (column: number, width: number) =>
      resultApi.viewport(resultId, setIndex, start, count, column, width);
    const [values, categories] = adjacent
      ? [await read(firstColumn, x !== null && x !== y ? 2 : 1), null]
      : await Promise.all([read(y, 1), read(x!, 1)]);
    if (cancelled()) return;
    if (
      values.rows.length !== count ||
      (categories && categories.rows.length !== count)
    )
      throw new Error("Some retained rows are no longer available.");
    for (let row = 0; row < count; row++) {
      const selected = values.rows[row]!;
      const yCell = selected[adjacent ? y - firstColumn : 0];
      const xCell =
        x === null
          ? undefined
          : categories
            ? categories.rows[row]![0]
            : selected[x - firstColumn];
      chart.add(start + row, yCell, xCell);
    }
  }
  return chart.finish();
}
