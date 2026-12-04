import { quoteIdentifier } from "../metadata/tableData";
import type { Engine } from "../connections/types";
import { copyCellText, type CopyCell } from "./results";

export interface GridPosition {
  row: number;
  column: number;
}
export interface GridSelection {
  anchor: GridPosition;
  focus: GridPosition;
  mode: "cells" | "rows" | "columns";
}
export interface GridBounds {
  rowStart: number;
  rowEnd: number;
  /** Schema indexes in left-to-right display order. */
  columns: readonly number[];
}
export type CopyFormat = "tsv" | "csv" | "json" | "insert" | "in" | "markdown";

export function selectionBounds(
  selected: GridSelection,
  rowCount: number,
  order: readonly number[],
): GridBounds {
  const rows = [selected.anchor.row, selected.focus.row];
  const focus = order.indexOf(selected.focus.column);
  const anchor = order.indexOf(selected.anchor.column);
  const left = anchor < 0 ? focus : Math.min(anchor, focus);
  const right = Math.max(anchor, focus);
  return {
    rowStart: selected.mode === "columns" ? 0 : Math.min(...rows),
    rowEnd: selected.mode === "columns" ? rowCount : Math.max(...rows) + 1,
    columns:
      selected.mode === "rows"
        ? order
        : focus < 0
          ? []
          : order.slice(left, right + 1),
  };
}

function delimited(field: string, separator: string): string {
  return field.includes(separator) || /[\r\n"]/.test(field)
    ? `"${field.replace(/"/g, '""')}"`
    : field;
}
function csvField(field: string): string {
  return `"${field.replace(/"/g, '""')}"`;
}

function jsonKeys(headers: string[]): string[] {
  const originals = new Set(headers.filter(Boolean));
  const used = new Set<string>();
  return headers.map((header, index) => {
    let key = header;
    if (!key || used.has(key)) {
      key = `${header}_${index + 1}`;
      while (used.has(key) || originals.has(key)) key += "_";
    }
    used.add(key);
    return key;
  });
}

export type DisplayCopyCell = CopyCell & { isDefault?: boolean };
export function numericType(type: string) {
  return /^(?:Nullable\(|LowCardinality\()*(?:u?int\d*|integer|bigint|smallint|numeric|decimal\d*|real|float\d*|double precision)(?:\(\d+(?:,\s*\d+)?\))?\)*$/i.test(
    type,
  );
}
function scalar(cell: CopyCell, type: string) {
  if (cell.isNull || cell.encoding !== "utf8") return;
  if (
    numericType(type) &&
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cell.data)
  )
    return cell.data;
  if (/^(?:Nullable\(|LowCardinality\()*(?:bool|boolean)\)*$/i.test(type)) {
    if (/^(?:true|t|1)$/i.test(cell.data)) return "true";
    if (/^(?:false|f|0)$/i.test(cell.data)) return "false";
  }
}
export function sqlValue(
  cell: DisplayCopyCell,
  engine: Engine,
  type = "",
): string {
  if (cell.isDefault) return "DEFAULT";
  const literal = scalar(cell, type);
  if (literal !== undefined)
    return literal === "true" || literal === "false"
      ? literal.toUpperCase()
      : literal;
  if (cell.isNull) return "NULL";
  if (cell.encoding === "hex") {
    if (engine === "redshift") return `TO_VARBYTE('${cell.data}', 'hex')`;
    return engine === "postgresql"
      ? `decode('${cell.data}', 'hex')`
      : `unhex('${cell.data}')`;
  }
  const escaped = cell.data
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "''")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `${engine === "postgresql" ? "E" : ""}'${escaped}'`;
}

function markdownField(field: string): string {
  return field
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\|`*_~\[\]]/g, "\\$&")
    .replace(/\r\n|\r|\n/g, "<br>");
}

export function formatGridCopy(
  format: CopyFormat,
  headers: string[],
  cells: DisplayCopyCell[][],
  engine: Engine,
  table = quoteIdentifier(engine, "table_name"),
  nativeType: string | readonly string[] = "",
): string {
  const types = typeof nativeType === "string" ? [nativeType] : nativeType;
  if (format === "in") {
    if (headers.length !== 1 || !cells.length)
      throw new Error("Select one column to copy as an IN clause.");
    if (cells.some(([cell]) => cell?.isDefault))
      throw new Error(
        "Default values are not available until the new rows are applied.",
      );
    return `IN (${cells.map(([cell]) => sqlValue(cell!, engine, types[0])).join(", ")})`;
  }
  if (format === "markdown") {
    const line = (fields: string[]) => `| ${fields.join(" | ")} |`;
    return [
      line(headers.map(markdownField)),
      line(headers.map(() => "---")),
      ...cells.map((row) =>
        line(
          row.map((cell) =>
            markdownField(cell.isNull ? "NULL" : copyCellText(cell)),
          ),
        ),
      ),
    ].join("\n");
  }
  if (format === "json") {
    const keys = jsonKeys(headers);
    // Emit validated number tokens directly to preserve large integers and decimals.
    return (
      "[\n" +
      cells
        .map((row) => {
          const fields = row.flatMap((cell, index) =>
            cell.isDefault
              ? []
              : [
                  `    ${JSON.stringify(keys[index])}: ${cell.isNull ? "null" : (scalar(cell, types[index] ?? "") ?? JSON.stringify(copyCellText(cell)))}`,
                ],
          );
          return fields.length
            ? "  {\n" + fields.join(",\n") + "\n  }"
            : "  {}";
        })
        .join(",\n") +
      "\n]"
    );
  }
  if (format === "insert") {
    const names = headers
      .map((header) => quoteIdentifier(engine, header))
      .join(", ");
    return `INSERT INTO ${table} (${names}) VALUES\n${cells
      .map(
        (row) =>
          `  (${row.map((cell, i) => sqlValue(cell, engine, types[i])).join(", ")})`,
      )
      .join(",\n")};`;
  }
  if (format === "csv")
    return [
      headers.map(csvField).join(","),
      ...cells.map((row) =>
        row
          .map((cell) =>
            cell.isNull || cell.isDefault ? "" : csvField(copyCellText(cell)),
          )
          .join(","),
      ),
    ].join("\n");
  const separator = "\t";
  const body = cells.map((row) =>
    row
      .map((cell) =>
        cell.isNull ? "NULL" : delimited(copyCellText(cell), separator),
      )
      .join(separator),
  );
  return body.join("\n");
}
