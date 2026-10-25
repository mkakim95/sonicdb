import type {
  IndexDraft,
  IndexPartDraft,
  TableDraft,
  TableStructure,
} from "./model";

/** Compare stored semantics; build commands are intent, not index definitions. */
export function indexParts(parts: IndexPartDraft[]) {
  return parts.map((part) => ({
    ...("column" in part
      ? { column: part.column }
      : { expression: part.expression.trim() }),
    order: part.order || "ASC",
    nulls: part.nulls || (part.order === "DESC" ? "FIRST" : "LAST"),
    operatorClass: part.operatorClass?.trim() || "",
  }));
}
export function indexDefinitionKey(index: IndexDraft) {
  return JSON.stringify({
    unique: index.unique,
    method: index.method.trim().toLowerCase(),
    parts: indexParts(index.parts),
    include: index.include,
    predicate: index.predicate.trim(),
    granularity: index.granularity,
  });
}
export function suggestedIndexName(
  draft: TableDraft,
  original: TableStructure | null,
) {
  const occupied = new Set([
    draft.name,
    ...(original?.relationNames ?? []),
    ...draft.indexes.map((i) => i.name),
    ...draft.keys.map((k) => k.name),
  ]);
  let base = `${draft.name}_idx`;
  while (new TextEncoder().encode(base).length > 55)
    base = [...base].slice(0, -1).join("");
  let name = base;
  for (let n = 2; occupied.has(name); n++) name = `${base}_${n}`;
  return name;
}
