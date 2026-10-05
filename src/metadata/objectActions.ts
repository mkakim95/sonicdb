import type { MetadataKind } from "./types";

/**
 * Whether a node holds rows the data browser can open. A materialized view
 * reads like a view and a foreign table like a table; neither widens what the
 * editor accepts, because that is decided from the relation itself.
 */
export function isDataRelation(kind: MetadataKind): boolean {
  return relationHintKind(kind) !== null;
}

/** The table-or-view family a relation kind belongs to, for completion. */
export function relationHintKind(kind: MetadataKind): "table" | "view" | null {
  switch (kind) {
    case "table":
    case "foreignTable":
      return "table";
    case "view":
    case "materializedView":
      return "view";
    default:
      return null;
  }
}
