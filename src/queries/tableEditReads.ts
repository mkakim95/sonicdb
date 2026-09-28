import { errorText } from "../connections/errors";
import type { EditRow } from "./results";
import { validRowVersion } from "./tableEdits";

/** Split requests that exceed the byte budget, retaining the per-cell limit. */
export async function readEditRows(
  read: (rows: number[], columns: number[]) => Promise<EditRow[]>,
  rows: number[],
  columns: number[],
  current: () => boolean,
): Promise<EditRow[]> {
  if (!current())
    throw new Error("This result is no longer editable. Reload the table.");
  let reply: EditRow[];
  try {
    reply = await read(rows, columns);
  } catch (error) {
    if (
      !current() ||
      !errorText(error).startsWith("Copy is limited to 1 MiB of exact values.")
    )
      throw error;
    if (rows.length > 1) {
      const half = Math.ceil(rows.length / 2);
      const first = await readEditRows(
        read,
        rows.slice(0, half),
        columns,
        current,
      );
      return [
        ...first,
        ...(await readEditRows(read, rows.slice(half), columns, current)),
      ];
    }
    if (columns.length <= 1) throw error;
    const half = Math.ceil(columns.length / 2);
    const first = (
      await readEditRows(read, rows, columns.slice(0, half), current)
    )[0]!;
    const second = (
      await readEditRows(read, rows, columns.slice(half), current)
    )[0]!;
    if (JSON.stringify(first.version) !== JSON.stringify(second.version))
      throw new Error(
        "This row's version changed while preparing edits. Reload the table.",
      );
    return [{ ...first, cells: [...first.cells, ...second.cells] }];
  }
  if (!current())
    throw new Error("This result is no longer editable. Reload the table.");
  if (
    !Array.isArray(reply) ||
    reply.length !== rows.length ||
    reply.some(
      (item, index) =>
        item?.row !== rows[index] ||
        !Array.isArray(item.cells) ||
        item.cells.length !== columns.length ||
        !validRowVersion(item.version) ||
        item.cells.some(
          (value) =>
            !value ||
            typeof value.data !== "string" ||
            typeof value.isNull !== "boolean" ||
            !["utf8", "hex"].includes(value.encoding),
        ),
    )
  )
    throw new Error(
      "The requested rows have no reliable exact values or versions. Reload the page before editing.",
    );
  return reply;
}
