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
  sets: {
    columns: ColumnDescriptor[];
    rowCount: number;
    rowVersions?: boolean;
  }[];
  rowsRetained: number;
  retainedBytes: number;
  limitReason: string | null;
  tableNodeId?: string | null;
}
/** Frequent result updates contain no column metadata or cell values. */
export interface ResultProgress {
  resultId: string;
  status: ResultStatus;
  rowCounts: number[];
  rowsRetained: number;
  retainedBytes: number;
  limitReason: string | null;
}
export interface RowVersion {
  tableOid: string;
  xmin: string;
  ctid: string;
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
export interface EditRow {
  row: number;
  cells: CopyCell[];
  version: RowVersion;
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
/** A cell holding the searched text, and its place among all of them. */
export interface FoundCell {
  row: number;
  column: number;
  /** One-based, in row-major order. */
  index: number;
  matches: number;
}
export const resultApi = {
  editRows: (
    tabId: string,
    resultId: string,
    nodeId: string,
    rows: number[],
    columns: number[],
  ) =>
    invoke<EditRow[]>("result_edit_rows", {
      tabId,
      resultId,
      nodeId,
      rows,
      columns,
    }),
  rowVersion: (tabId: string, resultId: string, nodeId: string, row: number) =>
    invoke<RowVersion | null>("result_row_version", {
      tabId,
      resultId,
      nodeId,
      row,
    }),
  /**
   * The next cell from `start` — a row-major cell index, one past either end
   * allowed — whose text contains `term` ignoring case, wrapping round.
   */
  find: (
    resultId: string,
    set: number,
    term: string,
    start: number,
    backward: boolean,
  ) =>
    invoke<FoundCell | null>("result_find", {
      resultId,
      set,
      term,
      start,
      backward,
    }),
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
  progress: (resultId: string) =>
    invoke<ResultProgress>("result_progress", { resultId }),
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
