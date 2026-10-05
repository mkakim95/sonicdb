import type { TableDraft } from "./model";

/** Rename surviving columns after removals, freeing destinations first. */
export function columnRenames(
  draft: TableDraft,
): { from: string; to: string }[] {
  const columns = draft.columns.filter(
    (column) => !column.dropped && column.original !== null,
  );
  const occupied = new Set(columns.map((column) => column.original!));
  const reserved = new Set(
    draft.columns.flatMap((column) => [
      column.name,
      ...(column.original === null ? [] : [column.original]),
    ]),
  );
  const pending = columns
    .filter((column) => column.name !== column.original)
    .map((column) => ({ from: column.original!, to: column.name }));
  const result: { from: string; to: string }[] = [];
  let serial = 0;
  const rename = (from: string, to: string) => {
    result.push({ from, to });
    occupied.delete(from);
    occupied.add(to);
  };
  while (pending.length) {
    const ready = pending.findIndex((item) => !occupied.has(item.to));
    if (ready >= 0) {
      const [item] = pending.splice(ready, 1);
      rename(item!.from, item!.to);
      continue;
    }
    // A cycle (including a swap) needs one temporary name. Reserve both
    // original and draft names so it cannot collide with a later ADD.
    if (
      pending.some((item) => !pending.some((other) => other.from === item.to))
    )
      throw new Error("A column rename conflicts with an unchanged column.");
    let temporary: string;
    do {
      temporary = `__sonicdb_rename_${++serial}`;
    } while (reserved.has(temporary));
    reserved.add(temporary);
    const item = pending[0]!;
    rename(item.from, temporary);
    item.from = temporary;
  }
  return result;
}
