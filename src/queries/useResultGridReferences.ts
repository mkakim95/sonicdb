import type { Ref } from "vue";
import type { GridPosition } from "./gridCopy";
import { referencedRow, type RowTarget } from "./references";
import {
  resultApi,
  type ColumnDescriptor,
  type ResultDescriptor,
} from "./results";
import type { GridEdits } from "./useTableEdits";

export function useResultGridReferences(
  props: {
    result: ResultDescriptor;
    setIndex: number;
    edits?: GridEdits | null;
  },
  {
    columns,
    rowCount,
    columnName,
    openRow,
  }: {
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    columnName: (column: number) => string;
    openRow: (target: RowTarget) => void;
  },
) {
  /**
   * The exact values of the named cells of one row, read cell by cell: a copy
   * is bounded at 1 MiB, and a large value in a column navigation does not
   * use must not make a foreign key unreachable.
   */
  async function exactRow(
    row: number,
    names: string[],
  ): Promise<Record<string, string | null>> {
    const wanted = [...new Set(names)]
      .map(
        (name) =>
          [name, columns.value.findIndex((c) => c.name === name)] as const,
      )
      .filter(([, index]) => index >= 0);
    const read = await Promise.all(
      wanted.map(async ([name, index]) => {
        const copied = (
          await resultApi.copyRange(
            props.result.resultId,
            props.setIndex,
            row,
            row + 1,
            index,
            index + 1,
          )
        )[0]?.[0];
        return [name, !copied || copied.isNull ? null : copied.data] as const;
      }),
    );
    return Object.fromEntries(read);
  }
  function foreignKey(column: number) {
    return props.edits?.info?.foreignKeys.find((item) =>
      item.columns.includes(columnName(column)),
    );
  }
  async function goToReference(focus?: GridPosition) {
    if (
      !focus ||
      !props.edits?.info ||
      !foreignKey(focus.column) ||
      focus.row >= rowCount.value
    )
      return;
    try {
      const target = referencedRow(
        props.edits.info,
        columnName(focus.column),
        await exactRow(focus.row, foreignKey(focus.column)!.columns),
      );
      if (target) openRow(target);
    } catch {
      /* Exact value unavailable; leave the tab as it is. */
    }
  }

  return { exactRow, foreignKey, goToReference };
}
