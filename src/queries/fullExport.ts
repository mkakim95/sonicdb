import { invoke } from "@tauri-apps/api/core";

export interface FullExportProgress {
  stage: "choosing" | "connecting" | "writing" | "finishing";
  rows: number;
  bytes: number;
  cancelling: boolean;
}
export interface FullExportOutcome {
  status: "saved" | "cancelled";
  rowsExported: number;
}
/** The route and SQL that produced a retained result. */
export interface QueryExportSource {
  profileId: string;
  database: string;
  sql: string;
}

export const fullExportApi = {
  start: (
    exportId: string,
    profileId: string,
    database: string,
    sql: string,
    options: ExportOptions,
  ) =>
    invoke<FullExportOutcome>("export_query", {
      exportId,
      profileId,
      database,
      sql,
      options,
    }),
  progress: (exportId: string) =>
    invoke<FullExportProgress | null>("query_export_progress", { exportId }),
  cancel: (exportId: string) =>
    invoke<void>("cancel_query_export", { exportId }),
};

export type ExportFormat = "csv" | "xlsx" | "markdown" | "sql";
export interface ExportOptions {
  format: ExportFormat;
  target?: { namespace?: string; table: string };
}
export const exportFormatLabels: Record<ExportFormat, string> = {
  csv: "CSV",
  xlsx: "XLSX",
  markdown: "Markdown",
  sql: "SQL INSERT",
};
export function exportOptionsProblem(options: ExportOptions): string {
  if (options.format !== "sql") return "";
  if (!options.target?.table.trim()) return "Enter a target table.";
  if (
    [options.target.table, options.target.namespace ?? ""].some(
      (value) =>
        /[\u0000-\u001f\u007f]/.test(value) ||
        new TextEncoder().encode(value).length > 256,
    )
  )
    return "Use names up to 256 bytes without control characters.";
  return "";
}
