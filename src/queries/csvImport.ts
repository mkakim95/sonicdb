import { invoke } from "@tauri-apps/api/core";
import type { RelationColumn } from "../metadata/types";

export interface CsvPreview {
  status: "selected";
  path: string;
  name: string;
  fingerprint: string;
  headers: string[];
  sample: (string | null)[][];
  rows: number;
}
export interface CsvImportTarget {
  profileId: string;
  expectedTargetKey: string;
  nodeId: string;
}

export const csvImportApi = {
  prepare: () => invoke<CsvPreview | null>("prepare_csv_import"),
  import: (
    target: CsvImportTarget,
    preview: CsvPreview,
    mapping: (string | null)[],
  ) =>
    invoke<{ rowsImported: number }>("import_csv", {
      ...target,
      path: preview.path,
      expectedFingerprint: preview.fingerprint,
      mapping,
    }),
};

/** Match names once, preferring exact case, then a unique case-insensitive name. */
export function suggestColumnMapping(
  headers: string[],
  columns: RelationColumn[],
): (string | null)[] {
  const writable = columns.filter(
    (column) => !column.generated && !column.identityAlways,
  );
  const used = new Set<string>();
  return headers.map((header) => {
    const name = header.trim();
    const matches = writable.filter(
      (column) =>
        !used.has(column.name) &&
        column.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
    );
    const exact = matches.find((column) => column.name === name);
    const selected = exact ?? (matches.length === 1 ? matches[0] : null);
    if (selected) used.add(selected.name);
    return selected?.name ?? null;
  });
}

export function mappingProblem(mapping: (string | null)[]): string | null {
  const selected = mapping.filter((name): name is string => !!name);
  if (!selected.length) return "Map at least one CSV column to a table column.";
  if (new Set(selected).size !== selected.length)
    return "Each table column can be used only once.";
  return null;
}
