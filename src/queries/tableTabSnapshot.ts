import type { Engine } from "../connections/types";
import type { ConsoleBinding } from "../editor/workspace";
import {
  parseRelationId,
  quoteIdentifier,
  type TableSource,
} from "../metadata/tableData";
import { PAGE_SIZES, pageSql, type PageState } from "./paging";

export interface TableTabSnapshot {
  engine: Engine;
  nodeId: string;
  sql: string;
  size: number;
  offset: number;
  filter: string;
  order: string;
}

export function tableSnapshot(page: PageState): TableTabSnapshot {
  return {
    engine: page.source.engine,
    nodeId: page.source.nodeId,
    sql: page.sql,
    size: page.size,
    offset: page.offset,
    filter: page.filter,
    order: page.order,
  };
}

/** Restore only statements that the table browser can reconstruct exactly. */
export function restoreTablePage(
  raw: unknown,
  doc: string,
  binding?: ConsoleBinding,
): PageState | null {
  if (!raw || typeof raw !== "object" || !binding) return null;
  const value = raw as Record<string, unknown>;
  if (
    (value.engine !== "postgresql" &&
      value.engine !== "clickhouse" &&
      value.engine !== "redshift") ||
    typeof value.nodeId !== "string" ||
    value.nodeId.length > 1024 ||
    value.nodeId.includes("\0") ||
    typeof value.sql !== "string" ||
    typeof value.filter !== "string" ||
    typeof value.order !== "string" ||
    !PAGE_SIZES.includes(value.size as number) ||
    !Number.isSafeInteger(value.offset) ||
    (value.offset as number) < 0 ||
    value.sql !== doc
  )
    return null;
  const ref = parseRelationId(value.nodeId);
  if (
    !ref ||
    (value.engine !== "clickhouse") !== (ref.database !== null) ||
    (value.engine !== "clickhouse" &&
      binding.database &&
      binding.database !== ref.database) ||
    (value.engine === "clickhouse" && !!binding.database)
  )
    return null;
  const engine = value.engine;
  const source: TableSource = {
    nodeId: value.nodeId,
    from: `${quoteIdentifier(engine, ref.namespace)}.${quoteIdentifier(engine, ref.relation)}`,
    engine,
    title: `${ref.namespace}.${ref.relation}`,
    database: binding.database,
  };
  const page: PageState = {
    source,
    size: value.size as number,
    offset: value.offset as number,
    filter: value.filter,
    order: value.order,
    sql: value.sql,
    rows: -1,
    total: -1,
    complete: false,
  };
  return pageSql(page) === doc ? page : null;
}
