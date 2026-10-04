<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  shallowRef,
  useTemplateRef,
  ref,
  watch,
} from "vue";
import { resultApi, type ResultDescriptor } from "../queries/results";
import { copyErrorText } from "../queries/resultError";
import { writeClipboardText } from "../platform/clipboard";
import { formatCount } from "../formatCount";
import {
  formatGridCopy,
  selectionBounds,
  type CopyFormat,
  type GridPosition,
  type GridSelection,
} from "../queries/gridCopy";
import type { Engine } from "../connections/types";
import { ROW_HEIGHT, HEADER_HEIGHT, ROW_LABEL_WIDTH } from "../queries/window";
import { MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH } from "../queries/columnSizing";
import { useResultViewport } from "../queries/useResultViewport";
import { useResultColumnSizing } from "../queries/useResultColumnSizing";
import type { ColumnSort } from "../queries/paging";
import ResizeHandle from "./ResizeHandle.vue";
import ValueInspector from "./ValueInspector.vue";
import { useMenu } from "./useMenu";
import type { GridEdits } from "../queries/useTableEdits";
import type { CellValue } from "../queries/tableEdits";
import type { GridBounds } from "../queries/gridCopy";
import { parseSpreadsheetPaste } from "../queries/spreadsheetPaste";
import {
  referencedRow,
  referencingRows,
  type RowTarget,
} from "../queries/references";
const props = withDefaults(
  defineProps<{
    result: ResultDescriptor;
    setIndex: number;
    /**
     * The row this result starts at in the relation behind it, so a paged
     * table numbers its rows where they actually are. Zero for a statement
     * that is the whole of its own result.
     */
    rowOffset?: number;
    /**
     * Headers sort only where something owns the statement and may rewrite
     * it — a tab opened from the tree. A result of SQL a user typed is read,
     * never reordered.
     */
    sortable?: boolean;
    sort?: ColumnSort | null;
    engine: Engine;
    tableName?: string;
    edits?: GridEdits | null;
    findTerm?: string;
  }>(),
  { rowOffset: 0, sortable: false, sort: null },
);
const emit = defineEmits<{
  sort: [column: string];
  openRow: [target: RowTarget];
  selection: [bounds: GridBounds | null];
}>();
const sortOf = (name: string) =>
  props.sort?.column === name ? props.sort.direction : "";
const host = useTemplateRef<HTMLDivElement>("scroller");
const selection = shallowRef<GridSelection | null>(null);
const copying = ref(false);
const copyError = ref("");
const copied = ref("");
const pasteMessage = ref("");
const pasteError = ref("");
const pasting = ref(false);
const editing = ref<{ row: number; column: number; text: string } | null>(null);
const editInput = useTemplateRef<HTMLInputElement>("editInput");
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
const referencedTarget = ref<RowTarget | null>(null);
const referencingTargets = ref<RowTarget[]>([]);
const at = ref({ x: 0, y: 0 });
const {
  root,
  menu,
  open,
  move: moveMenu,
  openMenu,
  closeMenu,
  onEscape,
  onFocusOut,
} = useMenu(() => host.value);
void root;
let dragging = false;
const schema = computed(() => props.result.sets[props.setIndex]);
const columns = computed(() => schema.value?.columns ?? []);
const rowCount = computed(() => schema.value?.rowCount ?? 0);
const newRows = computed(() => props.edits?.inserts ?? []);
const displayCount = computed(() => rowCount.value + newRows.value.length);
const {
  widths,
  offsets,
  totalWidth,
  resize,
  fit: fitColumn,
} = useResultColumnSizing(columns, host, () => props.sortable);
const { data, error, visible, rows, visibleColumns, scroll, cell } =
  useResultViewport(props, {
    host,
    columns,
    rowCount,
    offsets,
    onReset: () => {
      selection.value = null;
      copyError.value = "";
      copied.value = "";
    },
  });
function fit(column: number) {
  fitColumn(column, data.value);
}
const bounds = computed(() =>
  selection.value
    ? selectionBounds(selection.value, displayCount.value, columns.value.length)
    : null,
);
watch(bounds, (value) => emit("selection", value), { immediate: true });
function matchParts(text: string): { text: string; match: boolean }[] {
  const term = props.findTerm?.trim();
  if (!term) return [{ text, match: false }];
  const lower = text.toLocaleLowerCase();
  const needle = term.toLocaleLowerCase();
  const parts: { text: string; match: boolean }[] = [];
  let from = 0;
  while (from < text.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) parts.push({ text: text.slice(from, at), match: false });
    parts.push({ text: text.slice(at, at + term.length), match: true });
    from = at + term.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}
function selected(row: number, column: number) {
  const b = bounds.value;
  return (
    !!b &&
    row >= b.rowStart &&
    row < b.rowEnd &&
    column >= b.columnStart &&
    column < b.columnEnd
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
  copyError.value = "";
  copied.value = "";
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

async function contextMenu(
  event: MouseEvent,
  position?: GridPosition,
  mode: GridSelection["mode"] = "cells",
) {
  event.preventDefault();
  if (
    position &&
    (!selected(position.row, position.column) || selection.value?.mode !== mode)
  )
    select(position.row, position.column, false, mode);
  referencedTarget.value = null;
  referencingTargets.value = [];
  if (position && position.row < rowCount.value && props.edits?.info) {
    try {
      const info = props.edits.info;
      const row = await exactRow(
        position.row,
        mode === "rows"
          ? info.referencedBy.flatMap((reference) => reference.targetColumns)
          : (foreignKey(position.column)?.columns ?? []),
      );
      if (mode === "rows")
        referencingTargets.value = referencingRows(props.edits.info, row);
      else
        referencedTarget.value = referencedRow(
          props.edits.info,
          columnName(position.column),
          row,
        );
    } catch {
      /* Navigation stays unavailable if the exact row cannot be read. */
    }
  }
  at.value = { x: event.clientX, y: event.clientY };
  await openMenu();
  await nextTick();
  const box = menu.value?.getBoundingClientRect();
  if (box)
    at.value = {
      x: Math.max(4, Math.min(at.value.x, window.innerWidth - box.width - 4)),
      y: Math.max(4, Math.min(at.value.y, window.innerHeight - box.height - 4)),
    };
}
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
async function goToReference() {
  const focus = selection.value?.focus;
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
    if (target) emit("openRow", target);
  } catch {
    /* Exact value unavailable; leave the tab as it is. */
  }
}

async function copy(format: CopyFormat) {
  const b = bounds.value;
  if (!b || copying.value) return;
  copying.value = true;
  copyError.value = "";
  copied.value = "";
  const headers = columns.value
    .slice(b.columnStart, b.columnEnd)
    .map((column) => column.name);
  let exact: ReturnType<typeof resultApi.copyRange> | undefined;
  try {
    // Copy always reads the retained original result; pending edits are not submitted data.
    exact = resultApi.copyRange(
      props.result.resultId,
      props.setIndex,
      b.rowStart,
      b.rowEnd,
      b.columnStart,
      b.columnEnd,
    );
    const content = exact.then((rows) =>
      formatGridCopy(format, headers, rows, props.engine, props.tableName),
    );
    await writeClipboardText(content);
    copied.value = `${format === "tsv" ? "Cells" : format.toUpperCase()} copied.`;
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
    copyError.value = copyErrorText(error, "selection");
  } finally {
    copying.value = false;
  }
}
function copyFromMenu(format: CopyFormat) {
  closeMenu(false);
  host.value?.focus({ preventScroll: true });
  void copy(format);
}
async function pasteRange(event: ClipboardEvent) {
  if (
    editing.value ||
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
  pasteError.value = "";
  pasteMessage.value = "";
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
    if (start.columnStart + width > columns.value.length)
      throw new Error("The pasted range extends beyond the table columns.");
    const names = columns.value
      .slice(start.columnStart, start.columnStart + width)
      .map((column) => column.name);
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
    for (let row = start.rowStart; row < Math.min(end, rowCount.value); row++) {
      if (edits.deleted(row))
        throw new Error(`Row ${row + 1} is marked for deletion.`);
      targets.push(row);
    }
    const problem = await edits.prepareRows(targets, names);
    if (problem) throw new Error(problem);
    preparedRows.push(...targets);
    if (props.result.resultId !== resultId || props.edits?.state !== "editable")
      return;
    if (start.rowStart >= rowCount.value) {
      while (rowCount.value + newRows.value.length < end) edits.addRow();
    }
    rows.forEach((values, rowIndex) => {
      const row = start.rowStart + rowIndex;
      values.forEach((text, columnIndex) => {
        const name = names[columnIndex]!;
        if (row < rowCount.value) edits.set(row, name, { text });
        else {
          const insert = newRows.value[row - rowCount.value];
          if (insert) edits.setNew(insert.id, name, { text });
        }
      });
    });
    applied = true;
    selection.value = {
      anchor: { row: start.rowStart, column: start.columnStart },
      focus: { row: end - 1, column: start.columnStart + width - 1 },
      mode: "cells",
    };
    pasteMessage.value = `${rows.length} row${rows.length === 1 ? "" : "s"} pasted. Apply to save.`;
  } catch (error) {
    pasteError.value =
      error instanceof Error ? error.message : "Could not paste the range.";
  } finally {
    if (!applied) for (const row of preparedRows) edits.release(row);
    pasting.value = false;
  }
}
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
async function startEdit(row: number, column: number, typed?: string) {
  const edits = props.edits;
  const name = columnName(column);
  if (!edits || !edits.editable(name)) return;
  select(row, column);
  if (row >= rowCount.value) {
    const prior = newRows.value[row - rowCount.value]?.values[name];
    editing.value = { row, column, text: typed ?? prior?.text ?? "" };
    await nextTick();
    editInput.value?.focus();
    if (typed === undefined) editInput.value?.select();
    return;
  }
  const original = await edits.begin(row, name);
  if (original === undefined) return;
  const pending = edits.value(row, name);
  const text =
    typed ?? (pending === undefined ? (original ?? "") : (pending?.text ?? ""));
  if (typed === undefined && (text.includes("\n") || text.length > 1000)) {
    inspectorCell.value = { row, column };
    return;
  }
  inspectorCell.value = null;
  editing.value = { row, column, text };
  await nextTick();
  editInput.value?.focus();
  if (typed === undefined) editInput.value?.select();
}
function applyInspector(value: CellValue) {
  const target = inspectorCell.value;
  if (!target) return;
  props.edits?.set(target.row, columnName(target.column), value);
  inspectorCell.value = null;
}
function commitEdit() {
  const current = editing.value;
  if (!current) return;
  if (current.row >= rowCount.value) {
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
  if (editing.value) releaseRow(editing.value.row);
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
  if (!focus || !props.edits) return;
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
function addNewRow() {
  closeMenu(false);
  props.edits?.addRow();
  const row = displayCount.value - 1;
  const column = columns.value.findIndex((item) =>
    props.edits?.editable(item.name),
  );
  if (column >= 0) {
    select(row, column);
    host.value?.scrollTo({ top: row * ROW_HEIGHT });
    void startEdit(row, column);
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
function move(event: KeyboardEvent) {
  if (editing.value) return;
  if (
    props.edits?.state === "editable" &&
    props.edits.canModifyRows !== false &&
    (event.metaKey || event.ctrlKey)
  ) {
    const key = event.code || event.key;
    if (key === "KeyN" || key.toLowerCase() === "n") {
      event.preventDefault();
      event.stopPropagation();
      addNewRow();
      return;
    }
    if (key === "KeyD" || key.toLowerCase() === "d") {
      event.preventDefault();
      event.stopPropagation();
      void duplicateSelected();
      return;
    }
    if (key === "Backspace" || key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      void deleteSelected();
      return;
    }
  }
  if (
    (event.metaKey || event.ctrlKey) &&
    (event.code === "KeyB" || event.key.toLowerCase() === "b") &&
    props.edits?.info
  ) {
    event.preventDefault();
    event.stopPropagation();
    void goToReference();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
    if (selection.value) {
      event.preventDefault();
      void copy("tsv");
    }
    return;
  }
  if (!displayCount.value || !columns.value.length) return;
  const current = selection.value?.focus ?? {
    row: visible.value.rowStart,
    column: visible.value.columnStart,
  };
  let { row, column } = current;
  if (props.edits?.state === "editable") {
    if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      void startEdit(row, column);
      return;
    }
    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key.length === 1
    ) {
      event.preventDefault();
      void startEdit(row, column, event.key);
      return;
    }
  }
  if (event.key === "ArrowDown") row++;
  else if (event.key === "ArrowUp") row--;
  else if (event.key === "ArrowRight") column++;
  else if (event.key === "ArrowLeft") column--;
  else if (event.key === "Escape") {
    selection.value = null;
    return;
  } else return;
  event.preventDefault();
  host.value?.focus({ preventScroll: true });
  row = Math.max(0, Math.min(displayCount.value - 1, row));
  column = Math.max(0, Math.min(columns.value.length - 1, column));
  select(row, column, event.shiftKey);
  if (host.value) {
    if (row < visible.value.rowStart || row >= visible.value.rowEnd - 1)
      host.value.scrollTop = row * ROW_HEIGHT;
    if (
      column < visible.value.columnStart ||
      column >= visible.value.columnEnd - 1
    )
      host.value.scrollLeft = offsets.value[column]!;
  }
}
/**
 * Select one cell and scroll it into view, for the find bar: the match is
 * put near the middle rather than at an edge, so what is around it shows.
 */
function reveal(row: number, column: number) {
  select(row, column);
  const scroller = host.value;
  if (!scroller) return;
  const top = row * ROW_HEIGHT;
  const height = scroller.clientHeight - HEADER_HEIGHT;
  if (
    top < scroller.scrollTop ||
    top + ROW_HEIGHT > scroller.scrollTop + height
  )
    scroller.scrollTop = Math.max(0, top - height / 2);
  const left = offsets.value[column] ?? 0;
  const width = widths.value[column] ?? 0;
  const span = scroller.clientWidth - ROW_LABEL_WIDTH;
  if (left < scroller.scrollLeft || left + width > scroller.scrollLeft + span)
    scroller.scrollLeft = Math.max(0, left - span / 3);
}
defineExpose({
  reveal,
  /** The cell the selection ends at, which a search starts from. */
  focusedCell: () => selection.value?.focus ?? null,
  focus: () => host.value?.focus({ preventScroll: true }),
});
</script>
<template>
  <div
    ref="root"
    class="result-content"
    @keydown.esc="onEscape()"
    @focusout="onFocusOut"
  >
    <div v-if="error" class="grid-error query-error" role="alert">
      {{ error }}
    </div>
    <div v-if="copyError" class="grid-error query-error" role="alert">
      {{ copyError }}
    </div>
    <div v-if="pasteError" class="grid-error query-error" role="alert">
      {{ pasteError }}
    </div>
    <div v-if="pasteMessage" class="grid-copy-status" role="status">
      {{ pasteMessage }}
    </div>
    <div v-if="copied" class="grid-copy-status" role="status">{{ copied }}</div>
    <div v-if="!rowCount" class="result-empty">
      {{
        result.status === "running" ? "Waiting for rows…" : "No rows returned"
      }}
    </div>
    <div
      ref="scroller"
      class="grid-scroll"
      role="grid"
      aria-label="Query results"
      :aria-rowcount="displayCount + 1"
      :aria-colcount="columns.length"
      tabindex="0"
      @scroll="scroll"
      @keydown="move"
      @paste="pasteRange"
      @contextmenu="contextMenu($event)"
    >
      <div
        class="grid-canvas"
        :style="{
          // Reserve room to scroll a short page's last row above the floating pager.
          height: `${HEADER_HEIGHT + displayCount * ROW_HEIGHT + (sortable ? 48 : 0)}px`,
          width: `${totalWidth}px`,
        }"
      >
        <div
          class="grid-header"
          role="row"
          :style="{ height: `${HEADER_HEIGHT}px` }"
        >
          <span class="grid-corner" :style="{ width: `${ROW_LABEL_WIDTH}px` }"
            >#</span
          >
          <div
            v-for="column in visibleColumns"
            :key="column"
            role="columnheader"
            :aria-colindex="column + 1"
            :aria-label="`${columns[column]!.name} ${columns[column]!.nativeType}`"
            :aria-sort="
              !sortable
                ? undefined
                : sortOf(columns[column]!.name) === 'asc'
                  ? 'ascending'
                  : sortOf(columns[column]!.name) === 'desc'
                    ? 'descending'
                    : 'none'
            "
            class="grid-column"
            :title="`${columns[column]!.name} · ${columns[column]!.nativeType}`"
            :style="{
              left: `${ROW_LABEL_WIDTH + offsets[column]!}px`,
              width: `${widths[column]}px`,
            }"
          >
            <button
              v-if="sortable"
              class="grid-select-column"
              :aria-label="`Select column ${columns[column]!.name}`"
              @click="select(0, column, $event.shiftKey, 'columns')"
              @contextmenu.stop="
                contextMenu($event, { row: 0, column }, 'columns')
              "
            >
              ▦
            </button>
            <!-- Every header selects a column from the keyboard; table tabs
                 keep their separate sort action on this label. -->
            <button
              class="grid-column-label"
              :aria-label="
                sortable
                  ? `Sort by ${columns[column]!.name}`
                  : `Select column ${columns[column]!.name}`
              "
              @click="
                sortable
                  ? emit('sort', columns[column]!.name)
                  : select(0, column, $event.shiftKey, 'columns')
              "
              @contextmenu.stop="
                contextMenu($event, { row: 0, column }, 'columns')
              "
            >
              <strong>{{ columns[column]!.name }}</strong
              ><span>{{ columns[column]!.nativeType }}</span
              ><span
                v-if="foreignKey(column)"
                class="grid-fk"
                :aria-label="`Foreign key to ${foreignKey(column)!.targetNamespace}.${foreignKey(column)!.targetRelation}`"
                >↗</span
              ><span
                v-if="sortOf(columns[column]!.name)"
                class="grid-sort-arrow"
                aria-hidden="true"
                >{{ sortOf(columns[column]!.name) === "asc" ? "▲" : "▼" }}</span
              >
            </button>
          </div>
          <!-- The grip sits on the column's own border rather than inside the
               header cell, so the line a user aims at is the line they drag,
               and its hit area is not clipped by the cell it belongs to.
               Its keys stop here: an arrow on a grip resizes the column, and
               must not also walk the grid's selection sideways. -->
          <ResizeHandle
            v-for="column in visibleColumns"
            :key="`grip-${column}`"
            axis="x"
            class="column-grip"
            @keydown.stop
            :label="`Resize column ${columns[column]!.name}`"
            :title="`Drag to resize ${columns[column]!.name} · double-click to fit its widest value`"
            :value="widths[column]!"
            :min="MIN_COLUMN_WIDTH"
            :max="MAX_COLUMN_WIDTH"
            :style="{ left: `${ROW_LABEL_WIDTH + offsets[column + 1]! - 1}px` }"
            @change="resize(column, $event)"
            @dblclick="fit(column)"
          />
        </div>
        <div
          v-for="row in rows"
          :key="row"
          role="row"
          :aria-rowindex="row + 2"
          class="grid-row"
          :class="{ 'row-deleted': edits?.deleted(row) }"
          :style="{
            top: `${HEADER_HEIGHT + row * ROW_HEIGHT}px`,
            height: `${ROW_HEIGHT}px`,
          }"
        >
          <button
            class="grid-row-number"
            role="rowheader"
            :aria-label="`Row ${formatCount(rowOffset + row + 1)}`"
            :style="{ width: `${ROW_LABEL_WIDTH}px` }"
            @click="select(row, 0, $event.shiftKey, 'rows')"
            @contextmenu.stop="contextMenu($event, { row, column: 0 }, 'rows')"
          >
            {{ formatCount(rowOffset + row + 1) }}
          </button>
          <button
            v-for="column in visibleColumns"
            :key="column"
            role="gridcell"
            :aria-colindex="column + 1"
            :aria-selected="selected(row, column)"
            :aria-label="`Row ${formatCount(rowOffset + row + 1)}, ${columns[column]!.name}`"
            :tabindex="
              selection?.focus.row === row && selection?.focus.column === column
                ? 0
                : -1
            "
            class="grid-cell"
            :class="{
              'null-value': shown(row, column)?.isNull,
              'cell-loading': !cell(row, column),
              'cell-selected': selected(row, column),
              'cell-changed': changed(row, column),
            }"
            :style="{
              left: `${ROW_LABEL_WIDTH + offsets[column]!}px`,
              width: `${widths[column]}px`,
            }"
            @pointerdown="startDrag(row, column, $event)"
            @pointerenter="continueDrag(row, column, $event)"
            @click="selectCell(row, column, $event)"
            @dblclick.stop="startEdit(row, column)"
            @contextmenu.stop="contextMenu($event, { row, column })"
          >
            <template v-if="shown(row, column)"
              ><span v-if="shown(row, column)!.isNull">NULL</span
              ><span v-else
                ><template
                  v-for="(part, index) in matchParts(shown(row, column)!.text)"
                  :key="index"
                  ><mark v-if="part.match" class="result-match">{{
                    part.text
                  }}</mark
                  ><template v-else>{{ part.text }}</template></template
                ></span
              ><span
                v-if="shown(row, column)!.truncated"
                class="cell-ellipsis"
                aria-label="Value truncated for display"
                >…</span
              ><span
                v-if="shown(row, column)!.encoding === 'hex'"
                class="cell-binary"
                >hex</span
              ></template
            >
            <span v-else aria-label="Loading cell">·</span>
          </button>
        </div>
        <div
          v-for="(insert, index) in newRows"
          :key="`new-${insert.id}`"
          role="row"
          class="grid-row row-new"
          :aria-rowindex="rowCount + index + 2"
          :style="{
            top: `${HEADER_HEIGHT + (rowCount + index) * ROW_HEIGHT}px`,
            height: `${ROW_HEIGHT}px`,
          }"
        >
          <button
            class="grid-row-number"
            role="rowheader"
            :aria-label="`New row ${index + 1}`"
            :style="{ width: `${ROW_LABEL_WIDTH}px` }"
            @click="select(rowCount + index, 0, $event.shiftKey, 'rows')"
            @contextmenu.stop="
              contextMenu($event, { row: rowCount + index, column: 0 }, 'rows')
            "
          >
            +
          </button>
          <button
            v-for="column in visibleColumns"
            :key="column"
            role="gridcell"
            class="grid-cell cell-changed"
            :aria-colindex="column + 1"
            :aria-label="`New row ${index + 1}, ${columns[column]!.name}`"
            :style="{
              left: `${ROW_LABEL_WIDTH + offsets[column]!}px`,
              width: `${widths[column]}px`,
            }"
            @click="select(rowCount + index, column)"
            @dblclick.stop="startEdit(rowCount + index, column)"
            @contextmenu.stop="
              contextMenu($event, { row: rowCount + index, column })
            "
          >
            <span
              v-if="insert.values[columns[column]!.name] === undefined"
              class="null-value"
              >&lt;default&gt;</span
            >
            <span
              v-else-if="insert.values[columns[column]!.name] === null"
              class="null-value"
              >NULL</span
            >
            <span v-else>{{ insert.values[columns[column]!.name]?.text }}</span>
          </button>
        </div>
        <input
          v-if="editing"
          ref="editInput"
          v-model="editing.text"
          class="cell-editor"
          :aria-label="`Edit ${columnName(editing.column)}`"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          :style="{
            left: `${ROW_LABEL_WIDTH + offsets[editing.column]!}px`,
            top: `${HEADER_HEIGHT + editing.row * ROW_HEIGHT}px`,
            width: `${widths[editing.column]}px`,
            height: `${ROW_HEIGHT}px`,
          }"
          @keydown.enter.prevent.stop="
            commitEdit();
            if ($event.metaKey || $event.ctrlKey) edits?.submit();
          "
          @keydown.tab.prevent.stop="nextEdit($event.shiftKey)"
          @keydown.esc.prevent.stop="cancelEdit"
          @blur="commitEdit"
        />
      </div>
    </div>
    <ValueInspector
      v-if="selection"
      :result-id="result.resultId"
      :set-index="setIndex"
      :row="selection.focus.row"
      :row-offset="rowOffset"
      :column="selection.focus.column"
      :name="columns[selection.focus.column]!.name"
      :native-type="columns[selection.focus.column]!.nativeType"
      :editable="inspectorEditing"
      :pending="
        edits?.value(selection.focus.row, columns[selection.focus.column]!.name)
      "
      @apply="applyInspector"
      @close="selection = null"
    />
    <div
      v-if="open && selection"
      ref="menu"
      class="menu menu-at-pointer"
      role="menu"
      aria-label="Copy selected results"
      :style="{ left: `${at.x}px`, top: `${at.y}px` }"
      @keydown.esc.stop.prevent="onEscape()"
      @keydown.down.stop.prevent="moveMenu(1)"
      @keydown.up.stop.prevent="moveMenu(-1)"
    >
      <button
        v-if="
          edits?.state === 'editable' &&
          edits.canModifyRows !== false &&
          selection.mode === 'rows'
        "
        role="menuitem"
        class="menu-item"
        @click="addNewRow"
      >
        Add Row
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          edits.canModifyRows !== false &&
          selection.mode === 'rows' &&
          selection.focus.row < rowCount
        "
        role="menuitem"
        class="menu-item"
        @click="duplicateSelected"
      >
        Duplicate Row
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          edits.canModifyRows !== false &&
          selection.mode === 'rows'
        "
        role="menuitem"
        class="menu-item"
        @click="deleteSelected"
      >
        {{
          edits.deleted(selection.focus.row) ? "Restore Row" : "Delete Row(s)"
        }}
      </button>
      <button
        v-if="selection.mode === 'cells' && foreignKey(selection.focus.column)"
        role="menuitem"
        class="menu-item"
        :disabled="!referencedTarget"
        @click="
          referencedTarget &&
          (emit('openRow', referencedTarget), closeMenu(false))
        "
      >
        Go to Referenced Row <span>⌘B</span>
      </button>
      <template v-if="selection.mode === 'rows' && referencingTargets.length"
        ><span class="menu-label">Referencing Rows</span
        ><button
          v-for="target in referencingTargets"
          :key="target.label"
          role="menuitem"
          class="menu-item"
          @click="
            emit('openRow', target);
            closeMenu(false);
          "
        >
          {{ target.label }}
        </button></template
      >
      <button
        v-if="
          edits?.state === 'editable' &&
          selection.mode === 'cells' &&
          edits.editable(columnName(selection.focus.column))
        "
        role="menuitem"
        class="menu-item"
        @click="menuEdit('null')"
      >
        Set NULL
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          selection.mode === 'cells' &&
          changed(selection.focus.row, selection.focus.column)
        "
        role="menuitem"
        class="menu-item"
        @click="menuEdit('revert')"
      >
        Revert cell
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('tsv')">
        Copy
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('csv')">
        Copy as CSV
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('json')">
        Copy as JSON
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('insert')">
        Copy as INSERT
      </button>
    </div>
  </div>
</template>
