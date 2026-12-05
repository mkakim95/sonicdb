import { invokeCommand as invoke } from "../ipc/commands";
import type { RelationColumn } from "../metadata/types";

import type { CsvSource } from "../ipc/generated/CsvSource";
import type { CsvOptions } from "../ipc/generated/CsvOptions";
import type { CsvImportProgress } from "../ipc/generated/CsvImportProgress";
import type { CsvPreview } from "../ipc/generated/CsvPreview";
import { formatCount } from "../formatCount";
import { formatByteCount } from "./analysis";

export type { CsvSource, CsvOptions, CsvImportProgress, CsvPreview };
export const defaultCsvOptions: CsvOptions = {
  delimiter: "comma",
  hasHeader: true,
  nullToken: "\\N",
};
export function csvProgressLabel(progress: CsvImportProgress, total: number) {
  switch (progress.stage) {
    case "preparing":
      return `Preparing ${formatCount(progress.rows)} of ${formatCount(total)} rows…`;
    case "connecting":
      return "Connecting to the destination…";
    case "uploading":
      return `Uploading CSV · ${formatByteCount(String(progress.bytes))} sent…`;
    case "finishing":
      return "Waiting for the database to confirm the import…";
  }
}
export interface CsvImportTarget {
  engine: "postgresql" | "clickhouse";
  profileId: string;
  destination: string;
  expectedTargetKey: string;
  nodeId: string;
}

export const csvImportApi = {
  prepare: () => invoke("prepare_csv_import"),
  preview: (sourceId: string, options: CsvOptions) =>
    invoke("preview_csv_import", { sourceId, options }),
  release: (sourceId: string) => invoke("release_csv_import", { sourceId }),
  progress: (sourceId: string, attempt: number) =>
    invoke("csv_import_progress", { sourceId, attempt }),
  cancel: (sourceId: string, attempt: number) =>
    invoke("cancel_csv_import", { sourceId, attempt }),
  import: (
    target: CsvImportTarget,
    sourceId: string,
    attempt: number,
    preview: CsvPreview,
    options: CsvOptions,
    mapping: (string | null)[],
  ) =>
    invoke("import_csv", {
      profileId: target.profileId,
      expectedTargetKey: target.expectedTargetKey,
      nodeId: target.nodeId,
      sourceId,
      attempt,
      options,
      expectedFingerprint: preview.fingerprint,
      mapping,
    }),
};

/** Reserve literal matches before trying trimmed and case-insensitive names. */
export function suggestColumnMapping(
  headers: string[],
  columns: RelationColumn[],
): (string | null)[] {
  const available = new Set(
    columns
      .filter((column) => !column.generated && !column.identityAlways)
      .map((column) => column.name),
  );
  const names = headers.map((header) => header.trim());
  const exact = headers.map((header) =>
    available.delete(header) ? header : null,
  );
  const mapping = exact.map((match, index) => {
    const name = names[index]!;
    return match ?? (available.delete(name) ? name : null);
  });
  const byLowerCase = new Map<string, string | null>();
  for (const name of available) {
    const folded = name.toLocaleLowerCase();
    byLowerCase.set(folded, byLowerCase.has(folded) ? null : name);
  }
  return mapping.map((exact, index) => {
    if (exact !== null) return exact;
    const folded = names[index].toLocaleLowerCase();
    const match = byLowerCase.get(folded) ?? null;
    byLowerCase.delete(folded);
    return match;
  });
}

export function mappingProblem(mapping: (string | null)[]): string | null {
  const selected = mapping.filter((name): name is string => !!name);
  if (!selected.length) return "Map at least one CSV column to a table column.";
  if (new Set(selected).size !== selected.length)
    return "Each table column can be used only once.";
  return null;
}
