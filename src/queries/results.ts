import { invoke } from "@tauri-apps/api/core";

export type ResultStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "timedOut"
  | "failed"
  | "truncated"
  | "evicted";
export interface ResultLimits {
  maxRows: number;
  queryBytes: number;
  globalBytes: number;
}
export interface ColumnDescriptor {
  name: string;
  nativeType: string;
  nativeTypeId: number | null;
  typeModifier: number | null;
  nullable: boolean | null;
  representation: string;
}
export interface ResultDescriptor {
  resultId: string;
  status: ResultStatus;
  sets: { columns: ColumnDescriptor[]; rowCount: number }[];
  rowsRetained: number;
  retainedBytes: number;
  limitReason: string | null;
}
export interface ViewCell {
  text: string;
  isNull: boolean;
  truncated: boolean;
  encoding: "utf8" | "hex";
}
export interface ResultViewport {
  rowStart: number;
  columnStart: number;
  rows: ViewCell[][];
}
export interface ExactCellChunk {
  data: string;
  encoding: "utf8" | "hex";
  isNull: boolean;
  offset: number;
  nextOffset: number;
  totalBytes: number;
}
export interface CopyCell {
  data: string;
  isNull: boolean;
  encoding: "utf8" | "hex";
}
// Read requests are bounded and validated in Rust. No automatic full-result
// download or cache is created here; M1.4 owns the viewport cache and grid.
export interface ExportOutcome {
  status: "saved" | "cancelled";
  rowsExported: number;
  incomplete: boolean;
  resultStatus: string;
  /** JSON only: column names the document had to rename to stay readable. */
  renamedKeys: number;
}
export const resultApi = {
  exportCsv: (resultId: string, set: number) =>
    invoke<ExportOutcome>("export_result_csv", { resultId, set }),
  exportJson: (resultId: string, set: number) =>
    invoke<ExportOutcome>("export_result_json", { resultId, set }),
  copyCell: (resultId: string, set: number, row: number, column: number) =>
    invoke<ExactCellChunk>("result_copy_cell", { resultId, set, row, column }),
  copyRange: (
    resultId: string,
    set: number,
    rowStart: number,
    rowEnd: number,
    columnStart: number,
    columnEnd: number,
  ) =>
    invoke<CopyCell[][]>("result_copy_range", {
      resultId,
      set,
      rowStart,
      rowEnd,
      columnStart,
      columnEnd,
    }),
  setLimits: (limits: ResultLimits) =>
    invoke<void>("set_result_limits", { limits }),
  descriptor: (resultId: string) =>
    invoke<ResultDescriptor>("result_descriptor", { resultId }),
  viewport: (
    resultId: string,
    setIndex: number,
    rowStart: number,
    rowCount: number,
    columnStart: number,
    columnCount: number,
  ) =>
    invoke<ResultViewport>("result_viewport", {
      resultId,
      setIndex,
      rowStart,
      rowCount,
      columnStart,
      columnCount,
    }),
  cell: (
    resultId: string,
    setIndex: number,
    rowIndex: number,
    columnIndex: number,
    offset: number,
    maxBytes: number,
  ) =>
    invoke<ExactCellChunk>("result_cell", {
      resultId,
      setIndex,
      rowIndex,
      columnIndex,
      offset,
      maxBytes,
    }),
  release: (resultId: string) => invoke<void>("release_result", { resultId }),
};
