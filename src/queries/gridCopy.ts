import { quoteIdentifier } from "../metadata/tableData";
import type { Engine } from "../connections/types";
import type { CopyCell } from "./results";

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
  columnStart: number;
  columnEnd: number;
}
export type CopyFormat = "tsv" | "csv" | "json" | "insert" | "in" | "markdown";

export function selectionBounds(
  selected: GridSelection,
  rowCount: number,
  columnCount: number,
): GridBounds {
  const rows = [selected.anchor.row, selected.focus.row];
  const columns = [selected.anchor.column, selected.focus.column];
  return {
    rowStart: selected.mode === "columns" ? 0 : Math.min(...rows),
    rowEnd: selected.mode === "columns" ? rowCount : Math.max(...rows) + 1,
    columnStart: selected.mode === "rows" ? 0 : Math.min(...columns),
    columnEnd:
      selected.mode === "rows" ? columnCount : Math.max(...columns) + 1,
  };
}

function value(cell: CopyCell): string {
  return cell.encoding === "hex" ? `\\x${cell.data}` : cell.data;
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

function sqlValue(cell: CopyCell, engine: Engine): string {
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
  cells: CopyCell[][],
  engine: Engine,
  table = quoteIdentifier(engine, "table_name"),
  nativeType = "",
): string {
  if (format === "in") {
    if (headers.length !== 1 || !cells.length)
      throw new Error("Select one column to copy as an IN clause.");
    const numeric =
      /^(?:Nullable\(|LowCardinality\()*(?:u?int\d*|integer|bigint|smallint|numeric|decimal\d*|real|float\d*|double precision)\b/i.test(
        nativeType,
      );
    const values = cells.map(([cell]) =>
      numeric &&
      cell &&
      !cell.isNull &&
      cell.encoding === "utf8" &&
      /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell.data)
        ? cell.data
        : sqlValue(cell!, engine),
    );
    return `IN (${values.join(", ")})`;
  }
  if (format === "markdown") {
    const line = (fields: string[]) => `| ${fields.join(" | ")} |`;
    return [
      line(headers.map(markdownField)),
      line(headers.map(() => "---")),
      ...cells.map((row) =>
        line(
          row.map((cell) => markdownField(cell.isNull ? "NULL" : value(cell))),
        ),
      ),
    ].join("\n");
  }
  if (format === "json") {
    const keys = jsonKeys(headers);
    return JSON.stringify(
      cells.map((row) =>
        Object.fromEntries(
          row.map((cell, column) => [
            keys[column],
            cell.isNull ? null : value(cell),
          ]),
        ),
      ),
      null,
      2,
    );
  }
  if (format === "insert") {
    const names = headers
      .map((header) => quoteIdentifier(engine, header))
      .join(", ");
    return `INSERT INTO ${table} (${names}) VALUES\n${cells
      .map(
        (row) => `  (${row.map((cell) => sqlValue(cell, engine)).join(", ")})`,
      )
      .join(",\n")};`;
  }
  if (format === "csv")
    return [
      headers.map(csvField).join(","),
      ...cells.map((row) =>
        row
          .map((cell) => (cell.isNull ? "\\N" : csvField(value(cell))))
          .join(","),
      ),
    ].join("\n");
  const separator = "\t";
  const body = cells.map((row) =>
    row
      .map((cell) => (cell.isNull ? "NULL" : delimited(value(cell), separator)))
      .join(separator),
  );
  return body.join("\n");
}
