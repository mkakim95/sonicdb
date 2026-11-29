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
export type CopyFormat = "tsv" | "csv" | "json" | "insert";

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

export function formatGridCopy(
  format: CopyFormat,
  headers: string[],
  cells: CopyCell[][],
  engine: Engine,
  table = quoteIdentifier(engine, "table_name"),
): string {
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
