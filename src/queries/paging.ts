import type { TableSource } from "../metadata/tableData";

/**
 * The page sizes the pager offers. DataGrip opens on 500 and so does this;
 * the number is written into the statement the tab shows, so a size the list
 * does not offer is still one keystroke away.
 */
export const PAGE_SIZES = [100, 500, 1000, 5000];
export const DEFAULT_PAGE_SIZE = 500;

export interface PageState {
  source: TableSource;
  size: number;
  offset: number;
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
  return {
    source,
    size,
    offset: 0,
    rows: -1,
    total: -1,
    sql: pageSql(source, size, 0),
  };
}

// `OFFSET 0` is left out so the first page reads as the plain statement a user
// would write, which is also the one the tree opened before paging existed.
export function pageSql(
  source: TableSource,
  size: number,
  offset: number,
): string {
  return `SELECT * FROM ${source.from} LIMIT ${size}${offset > 0 ? ` OFFSET ${offset}` : ""}`;
}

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
