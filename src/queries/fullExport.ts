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

export const fullExportApi = {
  start: (exportId: string, profileId: string, database: string, sql: string) =>
    invoke<FullExportOutcome>("export_query_csv", {
      exportId,
      profileId,
      database,
      sql,
    }),
  progress: (exportId: string) =>
    invoke<FullExportProgress | null>("query_export_progress", { exportId }),
  cancel: (exportId: string) =>
    invoke<void>("cancel_query_export", { exportId }),
};
