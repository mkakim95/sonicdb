import type { Engine } from "../connections/types";
import { quoteIdentifier } from "../metadata/tableData";
import type { CompletionRequestContext } from "./completionContext";

/**
 * Words that cannot stand as a bare name in either engine's grammar. A name
 * spelled like one is quoted on insertion, so accepting a column called
 * `order` cannot turn a query into a different one.
 */
const RESERVED = new Set(
  `all analyse analyze and any array as asc asymmetric both case cast check
  collate column constraint create current_catalog current_date current_role
  current_schema
  current_time current_timestamp current_user default deferrable desc distinct
  do else end except false fetch for foreign from grant group having in
  initially intersect into lateral leading limit localtime localtimestamp not
  null offset on only or order placing primary references returning select
  session_user some symmetric table then to trailing true union unique user
  using variadic when where window with join left right full inner outer cross
  natural prewhere final sample settings format qualify global`.split(/\s+/),
);

/**
 * Whether `name` must be quoted to mean itself: PostgreSQL folds an unquoted
 * name to lowercase, so anything but a lowercase word is quoted; ClickHouse
 * keeps case and needs quotes only for what is not a plain word.
 */
export function needsQuoting(engine: Engine, name: string): boolean {
  const plain =
    engine === "clickhouse"
      ? /^[A-Za-z_][A-Za-z0-9_]*$/
      : /^[a-z_][a-z0-9_$]*$/;
  return !plain.test(name) || RESERVED.has(name.toLowerCase());
}

/** A name as SQL for its engine: bare when that is the same name. */
export function identifierSql(engine: Engine, name: string): string {
  return needsQuoting(engine, name) ? quoteIdentifier(engine, name) : name;
}

/**
 * The text of `name` inside a quote the user already opened. PostgreSQL
 * doubles its quote; ClickHouse escapes with a backslash in either quote.
 */
function insideQuote(engine: Engine, quote: string, name: string): string {
  if (engine === "clickhouse")
    return name
      .replace(/\\/g, "\\\\")
      .replace(new RegExp(quote === "`" ? "`" : '"', "g"), `\\${quote}`);
  return name.replace(/"/g, '""');
}

/**
 * What accepting `name` inserts over the context's replacement range. Inside
 * a started quote it finishes that quote — once, since the range already
 * covers a closing quote that was there; otherwise it is the name as SQL,
 * after `qualifier` when one is given.
 */
export function applyIdentifier(
  context: Pick<CompletionRequestContext, "engine" | "quote">,
  name: string,
  qualifier?: string,
): string {
  const { engine, quote } = context;
  if (quote) return insideQuote(engine, quote, name) + quote;
  const sql = identifierSql(engine, name);
  return qualifier === undefined
    ? sql
    : `${identifierSql(engine, qualifier)}.${sql}`;
}
