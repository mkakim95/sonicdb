import { computed, nextTick, onScopeDispose, ref, watch, type Ref } from "vue";
import type { GridBounds, GridPosition, GridSelection } from "./gridCopy";
import type { ColumnDescriptor } from "./results";
import type { CellValue } from "./tableEdits";
import type { GridEdits } from "./useTableEdits";

export function useResultGridEditing(
  props: { edits?: GridEdits | null },
  {
    host,
    columns,
    columnOrder,
    rowCount,
    newRows,
    scrollToCell,
    selection,
    bounds,
    select,
    closeMenu,
    editInput,
    isSorting,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    columnOrder: Readonly<Ref<readonly number[]>>;
    rowCount: Readonly<Ref<number>>;
    newRows: Readonly<Ref<readonly GridEdits["inserts"][number][]>>;
    scrollToCell: (row: number, column: number) => void;
    selection: Readonly<Ref<GridSelection | null>>;
    bounds: Readonly<Ref<GridBounds | null>>;
    select: (row: number, column: number) => void;
    closeMenu: (restoreFocus: boolean) => void;
    editInput: Readonly<Ref<HTMLInputElement | null>>;
    isSorting: () => boolean;
  },
) {
  const editing = ref<{
    row: number;
    column: number;
    text: string;
    modified: boolean;
    replacement: boolean;
  } | null>(null);
  let opening = 0;
  onScopeDispose(() => {
    opening++;
  });
  /**
   * The one cell the inspector edits: a multi-line or long value opened for
   * editing. Selecting any other cell only inspects it, so Apply can never
   * land on a cell nobody asked to edit.
   */
  const inspectorCell = ref<{ row: number; column: number } | null>(null);
  const inspectorEditing = computed(
    () =>
      !!inspectorCell.value &&
      selection.value?.focus.row === inspectorCell.value.row &&
      selection.value?.focus.column === inspectorCell.value.column,
  );

  watch(inspectorEditing, (editing) => {
    if (editing || !inspectorCell.value) return;
    releaseRow(inspectorCell.value.row);
    inspectorCell.value = null;
  });

  function columnName(column: number) {
    return columns.value[column]?.name ?? "";
  }
  async function startEdit(
    row: number,
    column: number,
    typed?: string,
    forceInspector = false,
  ) {
    if (isSorting()) return;
    const edits = props.edits;
    const name = columnName(column);
    if (
      !edits ||
      !edits.editable(name) ||
      row >= rowCount.value + newRows.value.length
    )
      return;
    select(row, column);
    if (
      selection.value?.focus.row !== row ||
      selection.value?.focus.column !== column
    )
      return;
    scrollToCell(row, column);
    const token = ++opening;
    let text = typed ?? "";
    const existing = row < rowCount.value;
    if (typed === undefined) {
      if (existing) {
        const selected = selection.value;
        const original = await edits.begin(row, name);
        if (original === undefined || opening !== token) return;
        if (selection.value !== selected) {
          edits.release(row);
          return;
        }
        const pending = edits.value(row, name);
        text = pending === undefined ? (original ?? "") : (pending?.text ?? "");
        if (forceInspector || text.includes("\n") || text.length > 1000) {
          inspectorCell.value = { row, column };
          return;
        }
      } else {
        text = newRows.value[row - rowCount.value]?.values[name]?.text ?? "";
        if (forceInspector) {
          inspectorCell.value = { row, column };
          return;
        }
      }
    }
    inspectorCell.value = null;
    // Typing replaces the value. Open the native input immediately and read
    // the exact original and row version when the replacement is confirmed.
    editing.value = {
      row,
      column,
      text,
      modified: typed !== undefined,
      replacement: existing && typed !== undefined,
    };
    await nextTick();
    editInput.value?.focus({ preventScroll: true });
    if (typed === undefined) editInput.value?.select();
  }
  function applyInspector(value: CellValue) {
    const target = inspectorCell.value;
    if (!target) return;
    const insert = newRows.value[target.row - rowCount.value];
    if (insert)
      props.edits?.setNew(insert.id, columnName(target.column), value);
    else props.edits?.set(target.row, columnName(target.column), value);
    inspectorCell.value = null;
  }
  function commitEdit() {
    const current = editing.value;
    if (!current) return;
    if (current.replacement) {
      props.edits?.replaceText(
        current.row,
        columnName(current.column),
        current.text,
      );
    } else if (!current.modified) releaseRow(current.row);
    else if (current.row >= rowCount.value) {
      const insert = newRows.value[current.row - rowCount.value];
      if (insert)
        props.edits?.setNew(insert.id, columnName(current.column), {
          text: current.text,
        });
    } else
      props.edits?.set(current.row, columnName(current.column), {
        text: current.text,
      });
    editing.value = null;
    host.value?.focus({ preventScroll: true });
  }
  /** A row opened for editing and left unchanged is not a pending row. */
  function releaseRow(row: number) {
    if (row < rowCount.value) props.edits?.release(row);
  }
  function cancelEdit() {
    if (editing.value && !editing.value.replacement)
      releaseRow(editing.value.row);
    editing.value = null;
    host.value?.focus({ preventScroll: true });
  }
  function nextEdit(backward: boolean) {
    const current = editing.value;
    if (!current) return;
    commitEdit();
    const order = columnOrder.value;
    const step = backward ? -1 : 1;
    for (
      let index = order.indexOf(current.column) + step;
      index >= 0 && index < order.length;
      index += step
    ) {
      const c = order[index]!;
      if (props.edits?.editable(columnName(c))) {
        void startEdit(current.row, c);
        break;
      }
    }
  }
  async function setNull() {
    const focus = selection.value?.focus;
    const edits = props.edits;
    closeMenu(false);
    if (!focus || !edits || isSorting()) return;
    const name = columnName(focus.column);
    if (focus.row >= rowCount.value) {
      const insert = newRows.value[focus.row - rowCount.value];
      if (insert) edits.setNew(insert.id, name, null);
    } else {
      const token = ++opening;
      if (
        (await edits.begin(focus.row, name)) !== undefined &&
        opening === token
      )
        edits.set(focus.row, name, null);
    }
    host.value?.focus({ preventScroll: true });
  }
  function revertTarget(
    target: "cell" | "row" | "selection",
    position?: GridPosition,
  ) {
    const selected = selection.value;
    if (!selected) return null;
    const storedRows = rowCount.value;
    if (target === "selection") {
      const range = bounds.value;
      if (!range) return null;
      if (
        range.rowEnd - range.rowStart === 1 &&
        (selected.mode === "rows" ||
          (selected.mode === "cells" && range.columns.length <= 1))
      )
        return null;
      return {
        ...range,
        columns:
          selected.mode === "rows" ? null : range.columns.map(columnName),
        storedRows,
      };
    }
    const { row, column } = position ?? selected.focus;
    return {
      rowStart: row,
      rowEnd: row + 1,
      columns: target === "row" ? null : [columnName(column)],
      storedRows,
    };
  }
  function canRevert(
    target: "cell" | "row" | "selection",
    position?: GridPosition,
  ) {
    const range = revertTarget(target, position);
    return !!range && !!props.edits?.hasRevert(range);
  }
  function revert(
    target: "cell" | "row" | "selection",
    position?: GridPosition,
  ) {
    const range = revertTarget(target, position);
    closeMenu(false);
    if (range && !isSorting()) props.edits?.revertRange(range);
    host.value?.focus({ preventScroll: true });
  }
  async function addNewRow() {
    closeMenu(false);
    if (
      props.edits?.state !== "editable" ||
      props.edits.submitting ||
      isSorting()
    )
      return;
    const appended = newRows.value.length;
    const insertId = props.edits.addRow();
    await nextTick();
    const index =
      newRows.value[appended]?.id === insertId
        ? appended
        : newRows.value.findIndex((insert) => insert.id === insertId);
    if (index < 0) return;
    const row = rowCount.value + index;
    const column = columnOrder.value.find((c) =>
      props.edits?.editable(columnName(c)),
    );
    if (column !== undefined) await startEdit(row, column);
    else {
      const fallback = columnOrder.value[0] ?? 0;
      select(row, fallback);
      scrollToCell(row, fallback);
      host.value?.focus({ preventScroll: true });
    }
  }
  async function duplicateSelected() {
    closeMenu(false);
    const row = selection.value?.focus.row;
    if (row !== undefined && row < rowCount.value)
      await props.edits?.duplicate(row);
  }
  async function deleteSelected() {
    closeMenu(false);
    host.value?.focus({ preventScroll: true });
    const selectionNow = selection.value;
    const edits = props.edits;
    if (!selectionNow || !edits) return;
    const boundsNow = bounds.value;
    const targets =
      selectionNow.mode === "rows" && boundsNow
        ? Array.from(
            { length: boundsNow.rowEnd - boundsNow.rowStart },
            (_, i) => boundsNow.rowStart + i,
          )
        : [selectionNow.focus.row];
    const insertIds = targets
      .filter((row) => row >= rowCount.value)
      .map((row) => newRows.value[row - rowCount.value]?.id)
      .filter((id): id is number => id !== undefined);
    await edits.toggleRows(
      targets.filter((row) => row < rowCount.value),
      insertIds,
    );
  }

  return {
    editing,
    inspectorEditing,
    columnName,
    startEdit,
    cancelInspector: () => {
      if (inspectorCell.value) releaseRow(inspectorCell.value.row);
      inspectorCell.value = null;
    },
    applyInspector,
    commitEdit,
    cancelEdit,
    nextEdit,
    setNull,
    canRevert,
    revert,
    addNewRow,
    duplicateSelected,
    deleteSelected,
  };
}
