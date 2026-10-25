import type { TableDraft } from "./model";
import { orderRenames } from "./renames";

/** Rename surviving columns after removals, freeing destinations first. */
export function columnRenames(
  draft: TableDraft,
): { from: string; to: string }[] {
  const columns = draft.columns.filter(
    (column) => !column.dropped && column.original !== null,
  );
  const renamed = columns.filter((column) => column.name !== column.original);
  // Reserve both original and draft names so a temporary name cannot collide
  // with a later ADD.
  const reserved = draft.columns.flatMap((column) => [
    column.name,
    ...(column.original === null ? [] : [column.original]),
  ]);
  return orderRenames(
    renamed.map((column) => ({
      from: column.original!,
      to: column.name,
      spaces: ["columns"],
    })),
    {
      columns: columns
        .filter((column) => column.name === column.original)
        .map((column) => column.original!),
    },
    reserved,
    "A column rename conflicts with an unchanged column.",
  ).map(({ from, to }) => ({ from, to }));
}
