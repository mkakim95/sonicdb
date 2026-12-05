import { readGridCopy } from "./gridCopyRead";
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type Ref,
} from "vue";
import type { Engine } from "../connections/types";
import { writeClipboardText } from "../platform/clipboard";
import {
  formatGridCopy,
  selectionBounds,
  type DisplayCopyCell,
  type CopyFormat,
  type GridSelection,
} from "./gridCopy";
import { copyErrorText } from "./resultError";
import { type ColumnDescriptor, type ResultDescriptor } from "./results";
import { parseSpreadsheetPaste } from "./spreadsheetPaste";
import type { GridEdits } from "./useTableEdits";

export function useResultGridSelection(
  props: {
    result: ResultDescriptor;
    setIndex: number;
    engine: Engine;
    tableName?: string;
    edits?: GridEdits | null;
  },
  {
    host,
    columns,
    columnOrder,
    rowCount,
    newRows,
    displayCount,
    isSorting,
    isEditing,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columnOrder: Readonly<Ref<readonly number[]>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    newRows: Readonly<Ref<readonly GridEdits["inserts"][number][]>>;
    displayCount: Readonly<Ref<number>>;
    isSorting: () => boolean;
    isEditing: () => boolean;
  },
) {
  const selection = shallowRef<GridSelection | null>(null);
  const copying = ref(false);
  const clipboardNotice = ref<{ text: string; error: boolean } | null>(null);
  const pasting = ref(false);
  let clipboardRevision = 0;

  let dragging = false;
  const bounds = computed(() =>
    selection.value
      ? selectionBounds(selection.value, displayCount.value, columnOrder.value)
      : null,
  );

  function clearClipboardNotice() {
    clipboardNotice.value = null;
    return ++clipboardRevision;
  }
  function showClipboardNotice(revision: number, text: string, error = false) {
    if (revision === clipboardRevision) clipboardNotice.value = { text, error };
  }
  watch(selection, clearClipboardNotice, { flush: "sync" });

  function reset() {
    selection.value = null;
    clearClipboardNotice();
  }

  const selectedColumns = computed(() => new Set(bounds.value?.columns));
  function selected(row: number, column: number) {
    const b = bounds.value;
    return (
      !!b &&
      row >= b.rowStart &&
      row < b.rowEnd &&
      selectedColumns.value.has(column)
    );
  }
  function select(
    row: number,
    column: number,
    extend = false,
    mode: GridSelection["mode"] = "cells",
  ) {
    const anchor =
      extend && selection.value && selection.value.mode === mode
        ? selection.value.anchor
        : { row, column };
    selection.value = { anchor, focus: { row, column }, mode };
  }
  function selectCell(
    row: number,
    column: number,
    event: MouseEvent | PointerEvent,
  ) {
    select(row, column, event.shiftKey);
  }
  function startDrag(row: number, column: number, event: PointerEvent) {
    if (event.button !== 0) return;
    dragging = true;
    selectCell(row, column, event);
  }
  function continueDrag(row: number, column: number, event: PointerEvent) {
    if (dragging && event.buttons === 1 && selection.value)
      selection.value = {
        anchor: selection.value.anchor,
        focus: { row, column },
        mode: "cells",
      };
  }
  function stopDrag() {
    dragging = false;
  }
  onMounted(() => document.addEventListener("pointerup", stopDrag));
  onBeforeUnmount(() => document.removeEventListener("pointerup", stopDrag));

  async function copy(format: CopyFormat) {
    const b = bounds.value;
    if (!b || copying.value || isSorting()) return;
    copying.value = true;
    const revision = clearClipboardNotice();
    const descriptors = b.columns.map((index) => columns.value[index]!);
    const headers = descriptors.map((column) => column.name);
    let exact: Promise<DisplayCopyCell[][]> | undefined;
    try {
      exact = readGridCopy(
        props.result.resultId,
        props.setIndex,
        rowCount.value,
        columns.value,
        b,
        props.edits,
      );
      const content = exact.then((rows) =>
        formatGridCopy(
          format,
          headers,
          rows,
          props.engine,
          props.tableName,
          descriptors.map((c) => c.nativeType),
        ),
      );
      await writeClipboardText(content);
      const labels: Partial<Record<CopyFormat, string>> = {
        tsv: "Cells",
        in: "IN clause",
        markdown: "Markdown",
      };
      const label = labels[format] ?? format.toUpperCase();
      showClipboardNotice(revision, `${label} copied.`);
    } catch (error) {
      // WebKit turns a rejected ClipboardItem promise into a generic abort.
      // Prefer the actual range-read error, such as the size limit, when one
      // caused that abort.
      if (exact) {
        try {
          await exact;
        } catch (readError) {
          error = readError;
        }
      }
      showClipboardNotice(revision, copyErrorText(error, "selection"), true);
    } finally {
      copying.value = false;
    }
  }

  async function pasteRange(event: ClipboardEvent) {
    if (
      isSorting() ||
      isEditing() ||
      !(event.target instanceof Node) ||
      !host.value?.contains(event.target) ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement
    )
      return;
    if (props.edits?.state !== "editable" || selection.value?.mode !== "cells")
      return;
    const content = event.clipboardData?.getData("text/plain");
    if (!content) return;
    event.preventDefault();
    if (pasting.value) return;
    const revision = clearClipboardNotice();
    pasting.value = true;
    const edits = props.edits;
    const resultId = props.result.resultId;
    const start = bounds.value;
    const preparedRows: number[] = [];
    let applied = false;
    try {
      if (!start) throw new Error("Select the first destination cell.");
      const rows = parseSpreadsheetPaste(content);
      if (!rows.length) return;
      const width = rows[0]!.length;
      if (rows.length * width > 10_000)
        throw new Error(
          "This range is too large for a grid paste. Import it as CSV instead.",
        );
      const order = columnOrder.value;
      const left = order.indexOf(start.columns[0]!);
      if (left < 0 || left + width > order.length)
        throw new Error(
          "The pasted range extends beyond the visible table columns.",
        );
      const destinations = order.slice(left, left + width);
      const names = destinations.map((index) => columns.value[index]!.name);
      const readonly = names.find((name) => !edits.editable(name));
      if (readonly) throw new Error(`Column ${readonly} cannot be edited.`);
      const end = start.rowStart + rows.length;
      if (start.rowStart < rowCount.value && end > rowCount.value)
        throw new Error(
          "The pasted range extends beyond loaded rows. Add a new row before pasting new records.",
        );
      // Read every original and version before changing a cell. A failed read
      // cannot leave a half-pasted rectangle in the pending changes.
      const targets: number[] = [];
      for (
        let row = start.rowStart;
        row < Math.min(end, rowCount.value);
        row++
      ) {
        if (edits.deleted(row))
          throw new Error(`Row ${row + 1} is marked for deletion.`);
        targets.push(row);
      }
      const problem = await edits.prepareRows(targets, names);
      if (problem) throw new Error(problem);
      preparedRows.push(...targets);
      if (
        props.result.resultId !== resultId ||
        props.edits?.state !== "editable"
      )
        return;
      if (columnOrder.value !== order)
        throw new Error(
          "The column layout changed. Select the destination and paste again.",
        );
      if (start.rowStart >= rowCount.value) {
        while (rowCount.value + newRows.value.length < end) edits.addRow();
      }
      rows.forEach((values, rowIndex) => {
        const row = start.rowStart + rowIndex;
        if (row < rowCount.value) {
          edits.setRow(
            row,
            Object.fromEntries(values.map((text, i) => [names[i]!, { text }])),
          );
        } else {
          const insert = newRows.value[row - rowCount.value];
          if (insert)
            values.forEach((text, i) =>
              edits.setNew(insert.id, names[i]!, { text }),
            );
        }
      });
      applied = true;
      if (revision === clipboardRevision) {
        selection.value = {
          anchor: { row: start.rowStart, column: destinations[0]! },
          focus: { row: end - 1, column: destinations[width - 1]! },
          mode: "cells",
        };
        clipboardNotice.value = {
          text: `${rows.length} row${rows.length === 1 ? "" : "s"} pasted. Apply to save.`,
          error: false,
        };
      }
    } catch (error) {
      showClipboardNotice(
        revision,
        error instanceof Error ? error.message : "Could not paste the range.",
        true,
      );
    } finally {
      if (!applied) for (const row of preparedRows) edits.release(row);
      pasting.value = false;
    }
  }

  return {
    selection,
    bounds,
    selected,
    select,
    selectCell,
    startDrag,
    continueDrag,
    reset,
    copying,
    clipboardNotice,
    clearClipboardNotice,
    showClipboardNotice,
    copy,
    pasteRange,
  };
}
