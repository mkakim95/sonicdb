import { indexParts, indexDefinitionKey } from "./indexes";
import {
  draftFromStructure,
  removeColumn,
  type TableDraft,
  type TableStructure,
} from "./model";

const lists = [
  "columns",
  "keys",
  "foreignKeys",
  "checks",
  "indexes",
  "constraints",
] as const;
const ignored = new Set([
  "uid",
  "original",
  "dropSources",
  "manualDrop",
  "definition",
  "locked",
  "referenced",
]);
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Three-way merge: replay intent only when fresh values still match the baseline. */
export function recoverDraft(
  original: TableStructure,
  desired: TableDraft,
  fresh: TableStructure,
) {
  const baseline = draftFromStructure(original);
  const draft = draftFromStructure(fresh);
  const applied: string[] = [];
  const conflicts: string[] = [];
  if (
    !equal(original, fresh) &&
    desired.columns.some((c) => c.original !== null && c.name !== c.original)
  )
    return {
      draft,
      applied,
      conflicts: [
        "The structure changed while column renames were pending. Column identity cannot be confirmed; review the retained draft before retrying.",
      ],
    };
  const uidMap = new Map<number, number>();
  for (const col of desired.columns) {
    const found =
      draft.columns.find(
        (c) => c.original === col.original && col.original !== null,
      ) ??
      draft.columns.find(
        (c) =>
          c.name === col.name &&
          (col.original === null || col.name !== col.original),
      );
    if (found) uidMap.set(col.uid, found.uid);
    else if (!col.dropped && col.original === null)
      uidMap.set(col.uid, draft.nextUid++);
  }
  const remap = (item: object) => {
    const value = structuredClone(item) as Record<string, unknown>;
    if (Array.isArray(value.columns))
      value.columns = value.columns.map((id) => uidMap.get(id as number) ?? -1);
    if (Array.isArray(value.include))
      value.include = value.include.map((id) => uidMap.get(id as number) ?? -1);
    if (Array.isArray(value.parts))
      value.parts = value.parts.map((p) =>
        "column" in p ? { ...p, column: uidMap.get(p.column) ?? -1 } : p,
      );
    return value;
  };
  for (const list of lists) {
    const target = draft[list] as unknown as Record<string, unknown>[];
    for (const item of desired[list]) {
      const before = baseline[list].find(
        (i) => i.original === item.original && item.original !== null,
      );
      const current =
        target.find(
          (i) => i.original === item.original && item.original !== null,
        ) ??
        target.find(
          (i) =>
            i.name === item.name &&
            (item.original === null || item.name !== item.original),
        );
      if (!current) {
        if (item.dropped) {
          applied.push(
            `Removed ${list === "columns" ? "column" : "object"} "${item.original}".`,
          );
          continue;
        }
        if (
          before &&
          list !== "columns" &&
          "editable" in before &&
          before.editable &&
          Object.entries(remap(item)).some(
            ([field, value]) =>
              !ignored.has(field) &&
              !["name", "dropped"].includes(field) &&
              !equal(remap(before)[field], value),
          )
        ) {
          const pending = remap(item);
          pending.original = null;
          pending.uid = draft.nextUid++;
          target.push(pending);
          applied.push(
            `Removed the previous definition of "${item.original}". Its new definition is still pending.`,
          );
          continue;
        }
        if (before) {
          conflicts.push(
            `"${item.original}" disappeared; its remaining edits need review.`,
          );
          continue;
        }
        const added = remap(item);
        added.uid =
          list === "columns" ? uidMap.get(item.uid)! : draft.nextUid++;
        target.push(added);
        continue;
      }
      if (
        list === "indexes" &&
        !item.dropped &&
        (!before ||
          indexDefinitionKey(item as import("./model").IndexDraft) !==
            indexDefinitionKey(before as import("./model").IndexDraft)) &&
        fresh.indexes.some((i) => i.name === item.name && i.valid === false)
      ) {
        conflicts.push(
          `Index "${item.name}" is invalid after an interrupted build. Drop the invalid index or rebuild it in Console, then refresh before retrying.`,
        );
        continue;
      }
      const wanted = remap(item);
      const sameField = (field: string, a: unknown, b: unknown) =>
        field === "parts" && list === "indexes"
          ? equal(
              indexParts(a as import("./model").IndexPartDraft[]),
              indexParts(b as import("./model").IndexPartDraft[]),
            )
          : equal(a, b);
      const was = before ? remap(before) : undefined;
      if (before && current.original !== item.original) {
        conflicts.push(
          `"${item.original}" disappeared and "${item.name}" exists. Its identity cannot be confirmed; review before retrying.`,
        );
        continue;
      }
      if (
        !before &&
        Object.entries(wanted).some(
          ([field, value]) =>
            !ignored.has(field) &&
            !["materialize", "concurrently"].includes(field) &&
            !sameField(field, current[field], value),
        )
      ) {
        conflicts.push(
          `A new object named "${item.name}" has a different definition on the server; review before retrying.`,
        );
        continue;
      }
      for (const [field, value] of Object.entries(wanted)) {
        if (list === "indexes" && field === "concurrently") continue;
        if (ignored.has(field) || (was && sameField(field, was[field], value)))
          continue;
        if (sameField(field, current[field], value)) {
          if (was)
            applied.push(
              `Applied ${list === "columns" ? "column" : "object"} "${item.original}": ${field}.`,
            );
          continue;
        }
        if (was && !sameField(field, current[field], was[field])) {
          conflicts.push(
            `"${item.original ?? item.name}": ${field} changed on the server; review before retrying.`,
          );
          continue;
        }
        current[field] = value;
      }
      if (item.dropSources?.length)
        current.dropSources = item.dropSources.map(
          (id) => uidMap.get(id) ?? id,
        );
      if (item.manualDrop) current.manualDrop = true;
    }
  }
  for (const field of ["name", "comment"] as const) {
    if (desired[field] === baseline[field]) continue;
    if (draft[field] !== baseline[field] && draft[field] !== desired[field])
      conflicts.push(
        `Table ${field} changed on the server; review before retrying.`,
      );
    else draft[field] = desired[field];
  }
  for (const column of draft.columns.filter((c) => c.dropped))
    removeColumn(draft, column.uid);
  return {
    draft,
    applied: [...new Set(applied)],
    conflicts: [...new Set(conflicts)],
  };
}
