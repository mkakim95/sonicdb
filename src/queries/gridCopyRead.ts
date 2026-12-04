import { resultApi, type ColumnDescriptor } from "./results";
import type { GridBounds, DisplayCopyCell } from "./gridCopy";
import type { GridEdits } from "./useTableEdits";

/** Read retained values and overlay a snapshot of the visible edits for the clipboard. */
export async function readGridCopy(
  id: string,
  set: number,
  stored: number,
  columns: readonly ColumnDescriptor[],
  bounds: GridBounds,
  edits?: GridEdits | null,
): Promise<DisplayCopyCell[][]> {
  const { rowStart, rowEnd, columnStart, columnEnd } = bounds;
  const amount = (rowEnd - rowStart) * (columnEnd - columnStart);
  if (!amount) return [];
  if (amount > 10000) throw "Select at most 10,000 retained cells.";
  // Ordinary query results can use the native bounded range without any overlay.
  const retained = () =>
    resultApi.copyRange(
      id,
      set,
      rowStart,
      Math.min(rowEnd, stored),
      columnStart,
      columnEnd,
    );
  if (!edits?.count && rowEnd <= stored) return retained();
  const fields = columns.slice(columnStart, columnEnd);
  let needsRead = false;
  const overlays = Array.from({ length: rowEnd - rowStart }, (_, r) =>
    fields.map((column) => {
      const row = rowStart + r;
      const insert = row >= stored ? edits?.inserts[row - stored] : undefined;
      const edit = insert
        ? insert.values[column.name]
        : edits?.value(row, column.name);
      if (!insert && edit === undefined) {
        needsRead = true;
        return undefined;
      }
      return {
        data: edit?.text ?? (edit === undefined ? "DEFAULT" : ""),
        isNull: edit === null,
        isDefault: edit === undefined,
        encoding: "utf8" as const,
      };
    }),
  );
  const rows = needsRead && rowStart < stored ? await retained() : [];
  let bytes = 0;
  const encoder = new TextEncoder();
  return overlays.map((row, r) =>
    row.map((edit, c) => {
      const value = edit ?? rows[r]?.[c];
      if (!value) throw "A selected cell is no longer available.";
      bytes += encoder.encode(value.data).length;
      if (bytes > 1024 * 1024) throw "Exact copy is limited to 1 MiB.";
      return value;
    }),
  );
}
