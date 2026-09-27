import { expect, it } from "vitest";
import { formatColumns, formatCount, formatRows } from "../src/formatCount";

it("groups large backend row counts without numeric conversion", () => {
  expect(formatCount("18446744073709551615")).toBe(
    "18 446 744 073 709 551 615",
  );
  expect(formatRows(1)).toBe("1 row");
  expect(formatRows(100000)).toBe("100 000 rows");
  expect(formatColumns(1)).toBe("1 column");
});
