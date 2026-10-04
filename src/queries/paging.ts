import { quoteIdentifier, type TableSource } from "../metadata/tableData";
import { formatCount } from "../formatCount";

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
   * What the statement filters by, spelled as the user typed it and without
   * the `WHERE` its own label supplies. Empty is the whole relation.
   */
  filter: string;
  /**
   * What the statement orders by, without its keyword, or empty. Paging an
   * unordered relation is not paging: `LIMIT`/`OFFSET` may hand the same row
   * to two pages and no page to another, so an order is what makes the pages
   * mean anything. A header click writes here as well, so the box over the
   * grid and the arrows in it can never disagree about what is in effect.
   */
  order: string;
  /** Exact order whose row-key suffix was explicitly read from metadata. */
  verifiedOrder?: string;
  /** Rows the page on screen returned, -1 until one has landed. */
  rows: number;
  /** Only a fully read page can establish the end of the relation. */
  complete: boolean;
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
    filter: "",
    order: "",
    rows: -1,
    complete: false,
    total: -1,
    sql: "",
  };
  page.sql = pageSql(page);
  return page;
}

// `OFFSET 0` is left out so the first page reads as the plain statement a user
// would write, which is also the one the tree opened before paging existed.
export function pageSql(page: PageState): string {
  const where = page.filter ? ` WHERE ${page.filter}` : "";
  const order = page.order ? ` ORDER BY ${page.order}` : "";
  const offset = page.offset > 0 ? ` OFFSET ${page.offset}` : "";
  return `SELECT * FROM ${page.source.from}${where}${order} LIMIT ${page.size}${offset}`;
}

/**
 * What a clause box hands the pager: trimmed, without the keyword its own
 * label already says, and without a trailing `;`, so pasting `WHERE id = 1`
 * cannot write `WHERE WHERE id = 1` and a clause cannot end the statement it
 * belongs to. Everything else is the user's own SQL, kept exactly as typed —
 * it goes into the tab's text, where they can read what will run.
 */
export function clauseText(kind: "where" | "order", typed: string): string {
  return typed
    .trim()
    .replace(/;+\s*$/, "")
    .replace(kind === "where" ? /^where\b\s*/i : /^order\s+by\b\s*/i, "")
    .trim();
}

/** One column, optionally quoted, optionally with a direction — the whole of
 *  what a header click can write and the whole of what it can read back. */
const ONE_COLUMN =
  /^(?:"((?:[^"]|"")+)"|`((?:[^`\\]|\\.)+)`|([A-Za-z_][\w$]*))(?:\s+(asc|desc))?$/i;

/**
 * The sort a header can draw an arrow for, read back out of the order text.
 * An order of two columns or of an expression is in effect and shown in the
 * box, but no header claims it, because no single arrow would be true.
 */
export function orderSort(order: string): ColumnSort | null {
  const match = ONE_COLUMN.exec(order.trim());
  if (!match) return null;
  const [, quoted, escaped, bare, direction] = match;
  const column =
    quoted !== undefined
      ? quoted.replace(/""/g, '"')
      : escaped !== undefined
        ? escaped.replace(/\\(.)/g, "$1")
        : bare!;
  return { column, direction: /desc/i.test(direction ?? "") ? "desc" : "asc" };
}

/** How the pager spells a sort it was asked for, quoted for its own engine:
 *  a header may be named anything the server accepts, `order` included. */
export function orderText(
  source: TableSource,
  sort: ColumnSort | null,
): string {
  return sort
    ? `${quoteIdentifier(source.engine, sort.column)} ${sort.direction === "asc" ? "ASC" : "DESC"}`
    : "";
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
 * none. A nonunique order still leaves ties; only the explicitly discovered
 * row-key suffix establishes a unique order, not a snapshot of changing data.
 */
export const pagesMayShift = (page: PageState) =>
  (!page.order || page.order !== page.verifiedOrder) &&
  (page.offset > 0 || canNext(page));

/** Keep the chosen order and add every key column as a visible tie-breaker. */
export function rowKeyOrder(
  source: TableSource,
  order: string,
  columns: string[],
): string {
  return [
    order,
    ...columns.map((column) => `${quoteIdentifier(source.engine, column)} ASC`),
  ]
    .filter(Boolean)
    .join(", ");
}

/** The count counts what the page is paging through, filter included: a total
 *  that ignored the `WHERE` would be a number about another relation. */
export function countSql(page: PageState): string {
  return `SELECT count(*) FROM ${page.source.from}${page.filter ? ` WHERE ${page.filter}` : ""}`;
}

/**
 * What the pager knows about the size of the relation. A page that came back
 * short is the end of it, so the count is exact and cost nothing; a full page
 * only proves that many rows exist, which is the `+` DataGrip prints.
 */
export function knownTotal(page: PageState): { rows: number; exact: boolean } {
  if (page.total >= 0) return { rows: page.total, exact: true };
  const seen = page.offset + Math.max(0, page.rows);
  return {
    rows: seen,
    exact: page.complete && page.rows >= 0 && page.rows < page.size,
  };
}

export function pageLabel(page: PageState): string {
  const { rows, exact } = knownTotal(page);
  const total = `${formatCount(rows)}${exact ? "" : "+"}`;
  return page.rows > 0
    ? `${formatCount(page.offset + 1)}-${formatCount(page.offset + page.rows)} of ${total}`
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
  // A full or interrupted page cannot establish the end. Keep Next available
  // until a complete short page or an explicit count actually establishes it.
  return exact ? page.offset + page.size < rows : page.rows >= 0;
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
