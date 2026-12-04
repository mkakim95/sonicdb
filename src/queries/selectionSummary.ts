import type { CopyCell } from "./results";
import { numericType } from "./gridCopy";

export interface SelectionSummary {
  count: number;
  sum: number | null;
  average: number | null;
}

export function numericSummaryType(type: string) {
  return (
    numericType(type) ||
    /^(?:money|serial\d*|smallserial|bigserial|double)$/i.test(type)
  );
}

export function summarizeSelection(
  rows: CopyCell[][],
  columnTypes: string[],
): SelectionSummary {
  let count = 0;
  let integerSum = 0n;
  let fractionalSum = 0;
  let numericCount = 0;
  let unsafe = false;
  const numeric = columnTypes.map(numericSummaryType);
  rows.forEach((row) =>
    row.forEach((cell, column) => {
      count++;
      if (cell.isNull || cell.encoding !== "utf8" || !numeric[column]) return;
      const text = cell.data.trim();
      const number = Number(text);
      if (!text || !Number.isFinite(number)) return;
      if (/^[+-]?\d+$/.test(text)) {
        if (Number.isSafeInteger(number)) integerSum += BigInt(number);
        else unsafe = true;
      } else fractionalSum += number;
      numericCount++;
    }),
  );
  const integerTotal = Number(integerSum);
  const sum = integerTotal + fractionalSum;
  const reliable =
    numericCount > 0 &&
    !unsafe &&
    Number.isFinite(sum) &&
    Number.isSafeInteger(integerTotal);
  return {
    count,
    sum: reliable ? sum : null,
    average: reliable ? sum / numericCount : null,
  };
}
