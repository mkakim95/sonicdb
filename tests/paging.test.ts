import { describe, expect, it } from "vitest";
import {
  alignOffset,
  canNext,
  canPrevious,
  clauseText,
  countSql,
  DEFAULT_PAGE_SIZE,
  knownTotal,
  lastOffset,
  newPage,
  nextSort,
  orderSort,
  orderText,
  pageLabel,
  pagesMayShift,
  pageSql,
  rowKeyOrder,
  readCount,
  totalAfterPage,
  type PageState,
} from "../src/queries/paging";
import type { TableSource } from "../src/metadata/tableData";
import { relationId } from "../src/metadata/tree";

const orders: TableSource = {
  nodeId: relationId(null, "public", "orders"),
  from: `"public"."orders"`,
  engine: "postgresql",
  title: "public.orders",
  database: "",
};
/** A page as it stands after one landed: `rows` is what that page returned. */
const page = (over: Partial<PageState> = {}): PageState => ({
  ...newPage(orders),
  rows: 500,
  complete: true,
  ...over,
});

describe("the statements a pager writes", () => {
  // The first page reads as the plain statement a user would write, which is
  // also the one the tree opened before paging existed.
  it("leaves OFFSET out of the first page and puts it in every other", () => {
    expect(pageSql(page({ offset: 0 }))).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500`,
    );
    expect(pageSql(page({ offset: 1000 }))).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
    );
    expect(countSql(page())).toBe(`SELECT count(*) FROM "public"."orders"`);
  });
  it("opens on DataGrip's own page size", () => {
    expect(DEFAULT_PAGE_SIZE).toBe(500);
    expect(newPage(orders)).toEqual({
      source: orders,
      size: 500,
      offset: 0,
      filter: "",
      order: "",
      rows: -1,
      complete: false,
      total: -1,
      sql: `SELECT * FROM "public"."orders" LIMIT 500`,
    });
  });
  // The column is quoted for its own engine, because a header may be named
  // anything the server accepts, `order` and `Name` included.
  it("orders by the clicked column, quoted for its engine", () => {
    expect(orderText(orders, { column: "created at", direction: "asc" })).toBe(
      `"created at" ASC`,
    );
    expect(pageSql(page({ order: `"created at" ASC` }))).toBe(
      `SELECT * FROM "public"."orders" ORDER BY "created at" ASC LIMIT 500`,
    );
    expect(pageSql(page({ offset: 500, order: `"id" DESC` }))).toBe(
      `SELECT * FROM "public"."orders" ORDER BY "id" DESC LIMIT 500 OFFSET 500`,
    );
    const clickhouse = {
      ...orders,
      from: "`logs`.`access`",
      engine: "clickhouse",
    } as const;
    expect(orderText(clickhouse, { column: "ts", direction: "asc" })).toBe(
      "`ts` ASC",
    );
    expect(
      pageSql({ ...page({ order: "`ts` ASC" }), source: clickhouse }),
    ).toBe("SELECT * FROM `logs`.`access` ORDER BY `ts` ASC LIMIT 500");
    expect(orderText(orders, null)).toBe("");
  });
  // The filter is the user's own SQL, written where they can read it, and the
  // count is about the rows it selects rather than about the whole relation.
  it("filters the page and the count with the same clause", () => {
    const filtered = page({ filter: "status = 'paid' and total > 10" });
    expect(pageSql(filtered)).toBe(
      `SELECT * FROM "public"."orders" WHERE status = 'paid' and total > 10 LIMIT 500`,
    );
    expect(countSql(filtered)).toBe(
      `SELECT count(*) FROM "public"."orders" WHERE status = 'paid' and total > 10`,
    );
    expect(
      pageSql(page({ filter: "id > 3", order: `"id" ASC`, offset: 500 })),
    ).toBe(
      `SELECT * FROM "public"."orders" WHERE id > 3 ORDER BY "id" ASC LIMIT 500 OFFSET 500`,
    );
  });
  // A count does not care how the rows are ordered.
  it("leaves the order out of the count", () => {
    expect(countSql(page({ order: `"id" DESC` }))).toBe(
      `SELECT count(*) FROM "public"."orders"`,
    );
  });
});

describe("what a clause box hands the pager", () => {
  it("drops the keyword its own label says, and a trailing semicolon", () => {
    expect(clauseText("where", "  id = 1  ")).toBe("id = 1");
    expect(clauseText("where", "WHERE id = 1")).toBe("id = 1");
    expect(clauseText("where", "where  id = 1;")).toBe("id = 1");
    expect(clauseText("order", "ORDER BY id desc")).toBe("id desc");
    expect(clauseText("order", "order   by id, ts;  ")).toBe("id, ts");
    // Only the keyword the box stands for, and only at the front.
    expect(clauseText("where", "id = 1 order by ts")).toBe(
      "id = 1 order by ts",
    );
    expect(clauseText("order", "where_column")).toBe("where_column");
    expect(clauseText("where", "note = 'a;b'")).toBe("note = 'a;b'");
    expect(clauseText("where", "")).toBe("");
  });
  /**
   * An arrow on a header is a claim about the whole order. It is drawn only
   * where the clause is one plain column, so a hand-written order of two is
   * in effect and shown in the box while no header pretends to own it.
   */
  it("reads a header's arrow back out of the order, and only when it is one column", () => {
    expect(orderSort(`"created at" ASC`)).toEqual({
      column: "created at",
      direction: "asc",
    });
    expect(orderSort(`"id" DESC`)).toEqual({ column: "id", direction: "desc" });
    expect(orderSort("`ts` asc")).toEqual({ column: "ts", direction: "asc" });
    expect(orderSort("id")).toEqual({ column: "id", direction: "asc" });
    expect(orderSort("")).toBeNull();
    expect(orderSort("id, ts")).toBeNull();
    expect(orderSort("lower(name) asc")).toBeNull();
    expect(orderSort("id asc nulls last")).toBeNull();
    // A quote doubled inside a name is that name, not two.
    expect(orderSort(`"say ""hi""" DESC`)).toEqual({
      column: 'say "hi"',
      direction: "desc",
    });
  });
  // The cycle a header click walks, applied to what the box already holds.
  it("cycles the sort of the column the order already names", () => {
    const first = orderText(orders, nextSort(orderSort(""), "id"));
    expect(first).toBe(`"id" ASC`);
    const second = orderText(orders, nextSort(orderSort(first), "id"));
    expect(second).toBe(`"id" DESC`);
    expect(orderText(orders, nextSort(orderSort(second), "id"))).toBe("");
    expect(orderText(orders, nextSort(orderSort(second), "name"))).toBe(
      `"name" ASC`,
    );
  });
});

describe("what a header click does", () => {
  it("cycles ascending, descending, off, and starts over on another column", () => {
    const first = nextSort(null, "id");
    expect(first).toEqual({ column: "id", direction: "asc" });
    const second = nextSort(first, "id");
    expect(second).toEqual({ column: "id", direction: "desc" });
    expect(nextSort(second, "id")).toBeNull();
    expect(nextSort(second, "name")).toEqual({
      column: "name",
      direction: "asc",
    });
  });
  /**
   * `LIMIT`/`OFFSET` over an unordered relation may hand the same row to two
   * pages and no page to another, so the warning is said exactly where it can
   * bite: with one page there is no other page for a row to move to.
   */
  it("warns about shifting pages only where another page exists", () => {
    expect(pagesMayShift(page({ offset: 0, rows: 42 }))).toBe(false);
    expect(pagesMayShift(page({ offset: 0, rows: 500 }))).toBe(true);
    expect(pagesMayShift(page({ offset: 500, rows: 3 }))).toBe(true);
    expect(
      pagesMayShift(page({ offset: 500, rows: 3, order: `"id" ASC` })),
    ).toBe(true);
    // Arbitrary ordering does not prove uniqueness.
    expect(
      pagesMayShift(page({ offset: 500, rows: 3, order: "id, ts desc" })),
    ).toBe(true);
    expect(
      pagesMayShift(page({ order: "status", verifiedOrder: "status" })),
    ).toBe(false);
    expect(
      pagesMayShift(page({ order: "status DESC", verifiedOrder: "status" })),
    ).toBe(true);
  });
  it("appends exact quoted row keys to the chosen order", () => {
    expect(rowKeyOrder(orders, "status DESC", ["tenant", 'odd"id'])).toBe(
      'status DESC, "tenant" ASC, "odd""id" ASC',
    );
    expect(rowKeyOrder(orders, "", ["id"])).toBe('"id" ASC');
  });
});

describe("what the pager knows about the size of a relation", () => {
  it("keeps partial pages inexact without discarding a separately known count", () => {
    const partial = page({ offset: 500, rows: 17, complete: false });
    expect(pageLabel(partial)).toBe("501-517 of 517+");
    expect(canNext(partial)).toBe(true);
    expect(pageLabel({ ...partial, total: 1203 })).toBe("501-517 of 1 203");
    expect(pageLabel({ ...partial, rows: 0 })).toBe("0 of 500+");
    expect(canNext({ ...partial, rows: 0 })).toBe(true);
  });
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
      "501-1 000 of 1 000+",
    );
    expect(pageLabel(page({ offset: 1000, rows: 23 }))).toBe(
      "1 001-1 023 of 1 023",
    );
    expect(pageLabel(page({ total: 8123, offset: 0, rows: 500 }))).toBe(
      "1-500 of 8 123",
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
    expect(pageLabel(back)).toBe("1-500 of 1 203");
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
