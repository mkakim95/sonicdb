import { describe, expect, it } from "vitest";
import {
  alignOffset,
  canNext,
  canPrevious,
  countSql,
  DEFAULT_PAGE_SIZE,
  knownTotal,
  lastOffset,
  newPage,
  pageLabel,
  pageSql,
  readCount,
  totalAfterPage,
  type PageState,
} from "../src/queries/paging";
import type { TableSource } from "../src/metadata/tableData";

const orders: TableSource = {
  from: `"public"."orders"`,
  title: "public.orders",
  database: "",
};
/** A page as it stands after one landed: `rows` is what that page returned. */
const page = (over: Partial<PageState> = {}): PageState => ({
  ...newPage(orders),
  rows: 500,
  ...over,
});

describe("the statements a pager writes", () => {
  // The first page reads as the plain statement a user would write, which is
  // also the one the tree opened before paging existed.
  it("leaves OFFSET out of the first page and puts it in every other", () => {
    expect(pageSql(orders, 500, 0)).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500`,
    );
    expect(pageSql(orders, 500, 1000)).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
    );
    expect(countSql(orders)).toBe(`SELECT count(*) FROM "public"."orders"`);
  });
  it("opens on DataGrip's own page size", () => {
    expect(DEFAULT_PAGE_SIZE).toBe(500);
    expect(newPage(orders)).toEqual({
      source: orders,
      size: 500,
      offset: 0,
      rows: -1,
      total: -1,
      sql: `SELECT * FROM "public"."orders" LIMIT 500`,
    });
  });
});

describe("what the pager knows about the size of a relation", () => {
  /**
   * A full page proves only that many rows exist, which is the `+`; a short
   * one is the end of the relation, so the count is exact and cost nothing.
   */
  it("reads a full page as a lower bound and a short one as the end", () => {
    expect(knownTotal(page({ offset: 0, rows: 500 }))).toEqual({
      rows: 500,
      exact: false,
    });
    expect(knownTotal(page({ offset: 500, rows: 42 }))).toEqual({
      rows: 542,
      exact: true,
    });
    expect(knownTotal(page({ total: 8123, offset: 0, rows: 500 }))).toEqual({
      rows: 8123,
      exact: true,
    });
  });
  it("says nothing it has not seen before the first page lands", () => {
    expect(knownTotal(newPage(orders))).toEqual({ rows: 0, exact: false });
    expect(pageLabel(newPage(orders))).toBe("0 of 0+");
  });
  it("prints the range DataGrip prints", () => {
    expect(pageLabel(page({ offset: 0, rows: 500 }))).toBe("1-500 of 500+");
    expect(pageLabel(page({ offset: 500, rows: 500 }))).toBe(
      "501-1000 of 1000+",
    );
    expect(pageLabel(page({ offset: 1000, rows: 23 }))).toBe(
      "1001-1023 of 1023",
    );
    expect(pageLabel(page({ total: 8123, offset: 0, rows: 500 }))).toBe(
      "1-500 of 8123",
    );
    // Paging one past the end of a relation that is an exact page.
    expect(pageLabel(page({ offset: 500, rows: 0 }))).toBe("0 of 500");
  });
});

describe("the count a page hands the pager for free", () => {
  it("remembers the end once a short page has shown it", () => {
    expect(totalAfterPage(page({ offset: 1000, size: 500 }), 203)).toBe(1203);
    // A full page proves nothing new, so whatever was known is kept.
    expect(totalAfterPage(page({ offset: 0, size: 500 }), 500)).toBe(-1);
    expect(
      totalAfterPage(page({ offset: 0, size: 500, total: 1203 }), 500),
    ).toBe(1203);
  });
  // Going back to a full first page must not put the `+` back.
  it("keeps the range exact after paging back from the end", () => {
    const back = page({ total: 1203, offset: 0, rows: 500 });
    expect(pageLabel(back)).toBe("1-500 of 1203");
    expect(canNext(back)).toBe(true);
  });
});

describe("where the pager can go", () => {
  it("offers a previous page only off the first one", () => {
    expect(canPrevious(page({ offset: 0 }))).toBe(false);
    expect(canPrevious(page({ offset: 500 }))).toBe(true);
  });
  it("offers a next page on a full one, and never past a known end", () => {
    expect(canNext(page({ offset: 0, rows: 500 }))).toBe(true);
    expect(canNext(page({ offset: 500, rows: 42 }))).toBe(false);
    expect(canNext(page({ total: 8123, offset: 8000, rows: 123 }))).toBe(false);
    expect(canNext(page({ total: 8123, offset: 7500, rows: 500 }))).toBe(true);
  });
  it("puts the last page on a boundary, and an empty relation on the first", () => {
    expect(lastOffset(8123, 500)).toBe(8000);
    expect(lastOffset(1000, 500)).toBe(500);
    expect(lastOffset(500, 500)).toBe(0);
    expect(lastOffset(0, 500)).toBe(0);
  });
  // The row a user is looking at should not move because the page grew.
  it("keeps a resized page on a boundary", () => {
    expect(alignOffset(1500, 1000)).toBe(1000);
    expect(alignOffset(1500, 500)).toBe(1500);
    expect(alignOffset(0, 5000)).toBe(0);
  });
});

describe("reading a count off the server", () => {
  it("takes a plain count and refuses anything else", () => {
    expect(readCount("8123")).toBe(8123);
    expect(readCount("0")).toBe(0);
    expect(readCount(undefined)).toBe(-1);
    expect(readCount("")).toBe(-1);
    expect(readCount("8 123")).toBe(-1);
    expect(readCount("-1")).toBe(-1);
  });
  // PostgreSQL's count is a bigint. A relation past 2^53 rows reports no
  // exact total rather than a wrong one.
  it("refuses a count that a double would round", () => {
    expect(readCount("9007199254740993")).toBe(-1);
    expect(readCount("9007199254740991")).toBe(9007199254740991);
  });
});
