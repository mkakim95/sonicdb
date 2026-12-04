import { resultApi, type CopyCell, type ColumnDescriptor } from "./results";
import type { GridBounds, DisplayCopyCell } from "./gridCopy";
import type { GridEdits } from "./useTableEdits";

/** Read adjacent schema columns together, preserving visual order and the total byte limit. */
async function readRetained(
  id: string,
  set: number,
  bounds: GridBounds,
): Promise<CopyCell[][]> {
  const { rowStart, rowEnd, columns } = bounds;
  const rows: CopyCell[][] = Array.from(
    { length: rowEnd - rowStart },
    () => [],
  );
  const encoder = new TextEncoder();
  let bytes = 0;
  for (let i = 0; i < columns.length;) {
    const start = i++;
    while (i < columns.length && columns[i] === columns[i - 1]! + 1) i++;
    const chunk = await resultApi.copyRange(
      id,
      set,
      rowStart,
      rowEnd,
      columns[start]!,
      columns[i - 1]! + 1,
    );
    if (start === 0 && i === columns.length) return chunk;
    for (const [r, row] of chunk.entries()) {
      for (const cell of row) bytes += encoder.encode(cell.data).length;
      if (bytes > 1024 * 1024) throw "Exact copy is limited to 1 MiB.";
      rows[r]!.push(...row);
    }
  }
  return rows;
}

/** Read retained values and overlay a snapshot of the visible edits for the clipboard. */
export async function readGridCopy(
  id: string,
  set: number,
  stored: number,
  columns: readonly ColumnDescriptor[],
  bounds: GridBounds,
  edits?: GridEdits | null,
): Promise<DisplayCopyCell[][]> {
  const { rowStart, rowEnd } = bounds;
  const amount = (rowEnd - rowStart) * bounds.columns.length;
  if (!amount) return [];
  if (amount > 10000) throw "Select at most 10,000 retained cells.";
  // Ordinary query results can use the native bounded range without any overlay.
  const retained = () =>
    readRetained(id, set, { ...bounds, rowEnd: Math.min(rowEnd, stored) });
  if (!edits?.count && rowEnd <= stored) return retained();
  const fields = bounds.columns.map((index) => columns[index]!);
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
