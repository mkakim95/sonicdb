import { invokeCommand as invoke } from "../ipc/commands";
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
  engine: "postgresql" | "clickhouse";
  profileId: string;
  destination: string;
  expectedTargetKey: string;
  nodeId: string;
}

export const csvImportApi = {
  prepare: () => invoke("prepare_csv_import"),
  import: (
    target: CsvImportTarget,
    preview: CsvPreview,
    mapping: (string | null)[],
  ) =>
    invoke("import_csv", {
      profileId: target.profileId,
      expectedTargetKey: target.expectedTargetKey,
      nodeId: target.nodeId,
      path: preview.path,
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
