import type { CopyCell } from "./results";

export interface SelectionSummary {
  count: number;
  sum: number | null;
  average: number | null;
}

const numericType =
  /\b(int\d*|integer|bigint|smallint|numeric|decimal|real|float\d*|double|money|serial\d*|uint\d*)\b/i;

export function summarizeSelection(
  rows: CopyCell[][],
  columnTypes: string[],
): SelectionSummary {
  let count = 0;
  let sum = 0;
  let numericCount = 0;
  let unsafe = false;
  let integerOnly = true;
  rows.forEach((row) =>
    row.forEach((cell, column) => {
      count++;
      if (
        cell.isNull ||
        cell.encoding !== "utf8" ||
        !numericType.test(columnTypes[column] ?? "")
      )
        return;
      const number = Number(cell.data);
      if (!Number.isFinite(number) || !cell.data.trim()) return;
      if (/^[+-]?\d+$/.test(cell.data.trim())) {
        if (!Number.isSafeInteger(number)) unsafe = true;
      } else integerOnly = false;
      sum += number;
      numericCount++;
    }),
  );
  const reliable =
    numericCount > 0 &&
    !unsafe &&
    Number.isFinite(sum) &&
    (!integerOnly || Number.isSafeInteger(sum));
  return {
    count,
    sum: reliable ? sum : null,
    average: reliable ? sum / numericCount : null,
  };
}
