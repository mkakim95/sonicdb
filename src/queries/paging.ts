import { quoteIdentifier, type TableSource } from "../metadata/tableData";

/**
 * The page sizes the pager offers. DataGrip opens on 500 and so does this;
 * the number is written into the statement the tab shows, so a size the list
 * does not offer is still one keystroke away.
 */
export const PAGE_SIZES = [100, 500, 1000, 5000];
export const DEFAULT_PAGE_SIZE = 500;

export interface ColumnSort {
  /** The column, spelled as the result reported it. */
  column: string;
  direction: "asc" | "desc";
}

export interface PageState {
  source: TableSource;
  size: number;
  offset: number;
  /**
   * What the statement orders by, or null. Paging an unordered relation is
   * not paging: `LIMIT`/`OFFSET` may hand the same row to two pages and no
   * page to another, so a sort is what makes the pages mean anything.
   */
  sort: ColumnSort | null;
  /** Rows the page on screen returned, -1 until one has landed. */
  rows: number;
  /** The exact row count, -1 while only a lower bound is known. */
  total: number;
  /** The statement the pager last wrote into the tab. */
  sql: string;
}

export function newPage(
  source: TableSource,
  size = DEFAULT_PAGE_SIZE,
): PageState {
  const page: PageState = {
    source,
    size,
    offset: 0,
    sort: null,
    rows: -1,
    total: -1,
    sql: "",
  };
  page.sql = pageSql(page);
  return page;
}

// `OFFSET 0` is left out so the first page reads as the plain statement a user
// would write, which is also the one the tree opened before paging existed.
export function pageSql(page: PageState): string {
  const order = page.sort
    ? ` ORDER BY ${quoteIdentifier(page.source.engine, page.sort.column)} ${page.sort.direction === "asc" ? "ASC" : "DESC"}`
    : "";
  const offset = page.offset > 0 ? ` OFFSET ${page.offset}` : "";
  return `SELECT * FROM ${page.source.from}${order} LIMIT ${page.size}${offset}`;
}

/**
 * What clicking a column header does next, which is DataGrip's own cycle:
 * ascending, then descending, then no sort at all. A different column starts
 * that cycle over on itself.
 */
export function nextSort(
  current: ColumnSort | null,
  column: string,
): ColumnSort | null {
  if (current?.column !== column) return { column, direction: "asc" };
  return current.direction === "asc" ? { column, direction: "desc" } : null;
}

/**
 * Whether the pages on either side of this one can be trusted to be different
 * rows. An unordered relation is free to return a row on two pages and on
 * none, so the first page is the only one that means anything on its own.
 */
export const pagesMayShift = (page: PageState) =>
  !page.sort && (page.offset > 0 || canNext(page));

export function countSql(source: TableSource): string {
  return `SELECT count(*) FROM ${source.from}`;
}

/**
 * What the pager knows about the size of the relation. A page that came back
 * short is the end of it, so the count is exact and cost nothing; a full page
 * only proves that many rows exist, which is the `+` DataGrip prints.
 */
export function knownTotal(page: PageState): { rows: number; exact: boolean } {
  if (page.total >= 0) return { rows: page.total, exact: true };
  const seen = page.offset + Math.max(0, page.rows);
  return { rows: seen, exact: page.rows >= 0 && page.rows < page.size };
}

export function pageLabel(page: PageState): string {
  const { rows, exact } = knownTotal(page);
  const total = `${rows}${exact ? "" : "+"}`;
  return page.rows > 0
    ? `${page.offset + 1}-${page.offset + page.rows} of ${total}`
    : `0 of ${total}`;
}

/**
 * The count to remember once a page has landed. A page that came back short
 * is the end of the relation — an exact count the pager got for free, and one
 * that has to survive going back to the first page, where a full page would
 * otherwise put the `+` back.
 */
export function totalAfterPage(page: PageState, rows: number): number {
  return rows < page.size ? page.offset + rows : page.total;
}

export const canPrevious = (page: PageState) => page.offset > 0;

export function canNext(page: PageState): boolean {
  const { rows, exact } = knownTotal(page);
  // Without an exact count a full page is the only evidence of another one,
  // so a relation of exactly one page offers a next page that comes back
  // empty. That is one press, and it corrects the count for good.
  return exact ? page.offset + page.size < rows : page.rows === page.size;
}

export function lastOffset(total: number, size: number): number {
  return total <= 0 ? 0 : Math.floor((total - 1) / size) * size;
}

/** Keep an offset on a page boundary when the size changes under it. */
export function alignOffset(offset: number, size: number): number {
  return Math.floor(offset / size) * size;
}

/**
 * The row count out of a `count(*)` result, or -1 when it cannot be read as
 * one. PostgreSQL's `count` is a bigint, so a relation past 2^53 rows reports
 * no exact total rather than a wrong one.
 */
export function readCount(text: string | undefined): number {
  if (!text || !/^\d+$/.test(text)) return -1;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : -1;
}
