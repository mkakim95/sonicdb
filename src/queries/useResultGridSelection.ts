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
import { columnAt, HEADER_HEIGHT, ROW_HEIGHT, ROW_LABEL_WIDTH } from "./window";

const DRAG_THRESHOLD = 4;
const SCROLL_EDGE = 36;
const SCROLL_STEP = 28;

interface DragGeometry {
  offsets: readonly number[];
  widths: readonly number[];
  pinnedOffsets: ReadonlyMap<number, number>;
  pinnedWidth: number;
}

function edgeScroll(at: number, start: number, end: number) {
  const edge = Math.min(SCROLL_EDGE, (end - start) / 2);
  if (edge <= 0) return 0;
  const near = Math.max(0, 1 - (at - start) / edge);
  const far = Math.max(0, 1 - (end - at) / edge);
  return Math.round(SCROLL_STEP * Math.max(-1, Math.min(1, far - near)));
}

function dragColumn(x: number, scrollLeft: number, geometry: DragGeometry) {
  const { offsets, widths, pinnedOffsets, pinnedWidth } = geometry;
  const pinnedEnd = ROW_LABEL_WIDTH + pinnedWidth;
  const extent = offsets[offsets.length - 1] ?? 0;
  if (!extent || (x >= ROW_LABEL_WIDTH && x < pinnedEnd)) {
    let last: number | undefined;
    for (const [column, left] of pinnedOffsets) {
      if (x < ROW_LABEL_WIDTH + left + widths[column]!) return column;
      last = column;
    }
    return last;
  }
  return columnAt(
    offsets,
    Math.min(extent - 1, scrollLeft + Math.max(0, x - pinnedEnd)),
  );
}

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
    dragGeometry,
    isDragBlocked,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columnOrder: Readonly<Ref<readonly number[]>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    newRows: Readonly<Ref<readonly GridEdits["inserts"][number][]>>;
    displayCount: Readonly<Ref<number>>;
    isSorting: () => boolean;
    isEditing: () => boolean;
    dragGeometry: () => DragGeometry;
    isDragBlocked: () => boolean;
  },
) {
  const selection = shallowRef<GridSelection | null>(null);
  const copying = ref(false);
  const clipboardNotice = ref<{ text: string; error: boolean } | null>(null);
  const pasting = ref(false);
  let clipboardRevision = 0;

  let drag: {
    pointerId: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null = null;
  let dragFrame = 0;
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
    stopDrag();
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
  function focused(row: number, column: number) {
    const cell = selection.value?.focus;
    return cell?.row === row && cell.column === column;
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
  function clickCell(row: number, column: number, event: MouseEvent) {
    // Pointer selection happens on press. A click after a drag must preserve
    // the range, while keyboard activation still needs to select the cell.
    if (event.detail === 0) select(row, column, event.shiftKey);
  }
  function startDrag(row: number, column: number, event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || isSorting()) return;
    stopDrag();
    const blocked = isDragBlocked();
    select(row, column, event.shiftKey);
    if (blocked || event.pointerType === "touch") return;
    const { pointerId, clientX: x, clientY: y } = event;
    drag = { pointerId, startX: x, startY: y, x, y, moved: false };
  }
  function moveDrag(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!(event.buttons & 1)) return stopDrag();
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.moved) {
      if (
        Math.max(
          Math.abs(drag.x - drag.startX),
          Math.abs(drag.y - drag.startY),
        ) < DRAG_THRESHOLD
      )
        return;
      drag.moved = true;
      const grid = host.value;
      grid?.setPointerCapture(event.pointerId);
      grid?.focus({ preventScroll: true });
    }
    if (!dragFrame) dragFrame = requestAnimationFrame(advanceDrag);
  }
  function stopDrag() {
    if (dragFrame) cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const pointerId = drag?.pointerId;
    drag = null;
    if (pointerId !== undefined && host.value?.hasPointerCapture(pointerId))
      host.value.releasePointerCapture(pointerId);
  }
  function updateDrag(autoscroll: boolean) {
    const grid = host.value;
    if (!drag?.moved || !grid || !displayCount.value) return false;
    if (isDragBlocked() || isSorting()) {
      stopDrag();
      return false;
    }
    const rect = grid.getBoundingClientRect();
    const scale = rect.width / grid.offsetWidth || 1;
    const x = (drag.x - rect.left) / scale;
    const y = (drag.y - rect.top) / scale;
    const geometry = dragGeometry();
    const left = grid.scrollLeft;
    const top = grid.scrollTop;
    const scrollableLeft = ROW_LABEL_WIDTH + geometry.pinnedWidth;
    if (autoscroll) {
      // The pinned lane is stationary. Point beside it to scroll the rest
      // left, or point outside the grid to keep extending in that direction.
      if (x < ROW_LABEL_WIDTH || x >= scrollableLeft)
        grid.scrollLeft += edgeScroll(x, scrollableLeft, grid.clientWidth);
      grid.scrollTop += edgeScroll(y, HEADER_HEIGHT, grid.clientHeight);
    }
    const column = dragColumn(
      Math.min(x, grid.clientWidth - 1),
      grid.scrollLeft,
      geometry,
    );
    const bodyY = Math.max(
      0,
      Math.min(grid.clientHeight - HEADER_HEIGHT - 1, y - HEADER_HEIGHT),
    );
    const row = Math.min(
      displayCount.value - 1,
      Math.floor((grid.scrollTop + bodyY) / ROW_HEIGHT),
    );
    if (column !== undefined && !focused(row, column))
      select(row, column, true);
    return left !== grid.scrollLeft || top !== grid.scrollTop;
  }
  function advanceDrag() {
    dragFrame = 0;
    if (updateDrag(true)) dragFrame = requestAnimationFrame(advanceDrag);
  }
  function finishDrag(event: PointerEvent) {
    if (drag?.pointerId !== event.pointerId) return;
    if (event.type === "pointerup") {
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateDrag(false);
    }
    stopDrag();
  }
  onMounted(() => {
    window.addEventListener("pointermove", moveDrag);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
    window.addEventListener("lostpointercapture", finishDrag);
    window.addEventListener("blur", stopDrag);
  });
  onBeforeUnmount(() => {
    stopDrag();
    window.removeEventListener("pointermove", moveDrag);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    window.removeEventListener("lostpointercapture", finishDrag);
    window.removeEventListener("blur", stopDrag);
  });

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
      edits.batch(() => {
        if (start.rowStart >= rowCount.value) {
          while (rowCount.value + newRows.value.length < end) {
            if (edits.addRow() < 0) break;
          }
        }
        rows.forEach((values, rowIndex) => {
          const row = start.rowStart + rowIndex;
          if (row < rowCount.value) {
            edits.setRow(
              row,
              Object.fromEntries(
                values.map((text, i) => [names[i]!, { text }]),
              ),
            );
          } else {
            const insert = newRows.value[row - rowCount.value];
            if (insert)
              values.forEach((text, i) =>
                edits.setNew(insert.id, names[i]!, { text }),
              );
          }
        });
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
    focused,
    select,
    clickCell,
    startDrag,
    reset,
    copying,
    clipboardNotice,
    clearClipboardNotice,
    showClipboardNotice,
    copy,
    pasteRange,
  };
}
