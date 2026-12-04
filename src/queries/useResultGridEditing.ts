import { computed, nextTick, onScopeDispose, ref, watch, type Ref } from "vue";
import type { GridBounds, GridSelection } from "./gridCopy";
import type { ColumnDescriptor, ViewCell } from "./results";
import type { CellValue } from "./tableEdits";
import type { GridEdits } from "./useTableEdits";

export function useResultGridEditing(
  props: { edits?: GridEdits | null },
  {
    host,
    columns,
    rowCount,
    newRows,
    scrollToCell,
    cell,
    selection,
    bounds,
    select,
    closeMenu,
    editInput,
    isSorting,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    newRows: Readonly<Ref<readonly GridEdits["inserts"][number][]>>;
    scrollToCell: (row: number, column: number) => void;
    cell: (row: number, column: number) => ViewCell | undefined;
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
  function changed(row: number, column: number) {
    if (row >= rowCount.value) return true;
    return props.edits?.value(row, columnName(column)) !== undefined;
  }
  function shown(row: number, column: number) {
    if (row >= rowCount.value) {
      const value =
        newRows.value[row - rowCount.value]?.values[columnName(column)];
      return value === undefined
        ? {
            text: "<default>",
            isNull: false,
            truncated: false,
            encoding: "utf8" as const,
          }
        : {
            text: value?.text ?? "",
            isNull: value === null,
            truncated: false,
            encoding: "utf8" as const,
          };
    }
    const pending = props.edits?.value(row, columnName(column));
    if (pending !== undefined)
      return {
        text: pending?.text ?? "",
        isNull: pending === null,
        truncated: false,
        encoding: "utf8" as const,
      };
    return cell(row, column);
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
    if (!edits || !edits.editable(name)) return;
    select(row, column);
    if (
      selection.value?.focus.row !== row ||
      selection.value?.focus.column !== column
    )
      return;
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
    editInput.value?.focus();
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
    const step = backward ? -1 : 1;
    for (
      let c = current.column + step;
      c >= 0 && c < columns.value.length;
      c += step
    ) {
      if (props.edits?.editable(columnName(c))) {
        void startEdit(current.row, c);
        break;
      }
    }
  }
  async function menuEdit(value: "null" | "revert") {
    const focus = selection.value?.focus;
    closeMenu(false);
    if (!focus || !props.edits || isSorting()) return;
    const name = columnName(focus.column);
    if (focus.row >= rowCount.value) {
      const insert = newRows.value[focus.row - rowCount.value];
      if (insert)
        props.edits.setNew(
          insert.id,
          name,
          value === "revert" ? undefined : null,
        );
    } else if (value === "revert") props.edits.revertCell(focus.row, name);
    else if ((await props.edits.begin(focus.row, name)) !== undefined)
      props.edits.set(focus.row, name, null);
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
    const insertId = props.edits.addRow();
    await nextTick();
    const index = newRows.value.findIndex((insert) => insert.id === insertId);
    if (index < 0) return;
    const row = rowCount.value + index;
    const column = columns.value.findIndex((item) =>
      props.edits?.editable(item.name),
    );
    const focusColumn = Math.max(0, column);
    select(row, focusColumn);
    await nextTick();
    scrollToCell(row, focusColumn);
    if (column >= 0) await startEdit(row, column);
    else host.value?.focus({ preventScroll: true });
  }
  async function duplicateSelected() {
    closeMenu(false);
    const row = selection.value?.focus.row;
    if (row !== undefined && row < rowCount.value)
      await props.edits?.duplicate(row);
  }
  async function deleteSelected() {
    closeMenu(false);
    const selectionNow = selection.value;
    if (!selectionNow || !props.edits) return;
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
    const existing = targets.filter((row) => row < rowCount.value);
    const toDelete = existing.filter((row) => !props.edits!.deleted(row));
    for (const row of existing) {
      if (props.edits.deleted(row)) props.edits.restoreRow(row);
    }
    if (toDelete.length) await props.edits.deleteRows(toDelete);
    for (const id of insertIds) props.edits.removeInsert(id);
  }

  return {
    editing,
    inspectorEditing,
    columnName,
    changed,
    shown,
    startEdit,
    cancelInspector: () => {
      if (inspectorCell.value) releaseRow(inspectorCell.value.row);
      inspectorCell.value = null;
    },
    applyInspector,
    commitEdit,
    cancelEdit,
    nextEdit,
    menuEdit,
    addNewRow,
    duplicateSelected,
    deleteSelected,
  };
}
