import { invokeCommand as invoke } from "../ipc/commands";
import type { ExportFormat } from "../ipc/generated/ExportFormat";

export type { ExportFormat } from "../ipc/generated/ExportFormat";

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
  targetKey: string | null;
  database: string | null;
  sql: string;
}

export const fullExportApi = {
  start: (
    exportId: string,
    profileId: string,
    targetKey: string,
    database: string,
    sql: string,
    options: ExportOptions,
  ) =>
    invoke("export_query", {
      exportId,
      profileId,
      targetKey,
      database,
      sql,
      options,
    }),
  progress: (exportId: string) => invoke("query_export_progress", { exportId }),
  cancel: (exportId: string) => invoke("cancel_query_export", { exportId }),
};

export interface ExportOptions {
  format: ExportFormat;
  target?: { namespace?: string; table: string };
}
export const exportFormatLabels: Record<ExportFormat, string> = {
  csv: "CSV",
  json: "JSON",
  ndjson: "NDJSON",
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
