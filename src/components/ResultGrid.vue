<script setup lang="ts">
import { shortcutLabel } from "../platform/shortcutLabels";
import { resultApi } from "../queries/results";
import { numericType, sqlValue } from "../queries/gridCopy";
import { quoteIdentifier } from "../metadata/tableData";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import type { ResultDescriptor } from "../queries/results";
import { formatCount } from "../formatCount";
import type {
  CopyFormat,
  GridBounds,
  GridPosition,
  GridSelection,
} from "../queries/gridCopy";
import type { Engine } from "../connections/types";
import {
  nearestScrollOffset,
  ROW_HEIGHT,
  HEADER_HEIGHT,
  ROW_LABEL_WIDTH,
} from "../queries/window";
import { MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH } from "../queries/columnSizing";
import { useResultGridSelection } from "../queries/useResultGridSelection";
import { useResultGridReferences } from "../queries/useResultGridReferences";
import { useResultGridEditing } from "../queries/useResultGridEditing";
import { useResultViewport } from "../queries/useResultViewport";
import { useResultColumnSizing } from "../queries/useResultColumnSizing";
import ResultColumns from "./ResultColumns.vue";
import ResultRowView from "./ResultRowView.vue";
import {
  resultHidden,
  resultPins,
  useLocalResultSort,
} from "../queries/localResultSort";
import type { ColumnSort } from "../queries/paging";
import ResizeHandle from "./ResizeHandle.vue";
import ValueInspector from "./ValueInspector.vue";
import { useMenu } from "./useMenu";
import type { GridEdits } from "../queries/useTableEdits";
import {
  referencedRow,
  referencingRows,
  type RowTarget,
} from "../queries/references";
const props = withDefaults(
  defineProps<{
    result: ResultDescriptor;
    outcomeKey: object;
    pinKey: object;
    fromOpenData?: boolean;
    setIndex: number;
    /**
     * The row this result starts at in the relation behind it, so a paged
     * table numbers its rows where they actually are. Zero for a statement
     * that is the whole of its own result.
     */
    rowOffset?: number;
    /** Open Data sorts by changing its server-side ORDER BY. */
    sortable?: boolean;
    previewing?: boolean;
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
  filterValue: [value: string];
  localSorted: [];
}>();
const { current: localSort, cycle: cycleLocalSort } = useLocalResultSort(props);
const canLocalSort = computed(
  () =>
    !props.sortable &&
    !props.previewing &&
    !props.fromOpenData &&
    !["running", "cancelling", "evicted"].includes(props.result.status) &&
    rowCount.value > 0,
);
const canSort = computed(() => props.sortable || canLocalSort.value);
const sortOf = (column: number) =>
  props.sortable
    ? props.sort?.column === columns.value[column]?.name
      ? props.sort.direction
      : ""
    : localSort.value.column === column
      ? localSort.value.direction
      : "";
function sortColumn(column: number) {
  if (props.sortable) emit("sort", columns.value[column]!.name);
  else if (
    canLocalSort.value &&
    !sortBlocked.value &&
    (props.edits?.beforeReorder() ?? true)
  ) {
    void cycleLocalSort(column);
  }
}
const columnsDialog =
  useTemplateRef<InstanceType<typeof ResultColumns>>("columnsDialog");
const rowView = useTemplateRef<InstanceType<typeof ResultRowView>>("rowView");
const hidden = computed(() => resultHidden(props.pinKey, props.setIndex).value);
const pinned = computed(() =>
  resultPins(props.pinKey, props.setIndex).value.filter(
    (c) => !hidden.value.includes(c),
  ),
);
const scrolledOrder = computed(() =>
  columns.value
    .map((_, c) => c)
    .filter((c) => !hidden.value.includes(c) && !pinned.value.includes(c)),
);
function toggleVisibility(column: number) {
  const h = resultHidden(props.pinKey, props.setIndex);
  if (h.value.includes(column)) h.value = h.value.filter((c) => c !== column);
  else if (h.value.length < columns.value.length - 1) {
    if (
      selection.value?.focus.column === column &&
      deferDiscard(() => toggleVisibility(column))
    )
      return;
    h.value = [...h.value, column];
    if (selection.value?.focus.column === column)
      select(selection.value.focus.row, columnOrder.value[0]!);
  }
}
const inspectorOpen = ref(false),
  inspectorWidth = ref(350);
const inspector =
  useTemplateRef<InstanceType<typeof ValueInspector>>("inspector");
let afterDiscard: (() => void) | null = null;
function deferDiscard(action: () => void) {
  if (!inspector.value?.dirty) return false;
  afterDiscard = action;
  if (!discardDialog.value?.open) discardDialog.value?.showModal();
  return true;
}
function toggleInspector() {
  if (inspectorOpen.value && deferDiscard(toggleInspector)) return;
  if (inspectorOpen.value) cancelInspector();
  else if (!selection.value && displayCount.value)
    select(visible.value.rowStart, columnOrder.value[0] ?? 0);
  inspectorOpen.value = !inspectorOpen.value;
}

const host = useTemplateRef<HTMLDivElement>("scroller");
const editInput = useTemplateRef<HTMLInputElement>("editInput");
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
const schema = computed(() => props.result.sets[props.setIndex]);
const columns = computed(() => schema.value?.columns ?? []);
const rowCount = computed(() => schema.value?.rowCount ?? 0);
const newRows = computed(() => props.edits?.inserts ?? []);
const displayCount = computed(() => rowCount.value + newRows.value.length);
const isSorting = () => localSort.value.busy;
const {
  selection,
  bounds,
  selected,
  select,
  selectCell,
  startDrag,
  continueDrag,
  reset: resetSelection,
  copying,
  copyError,
  copied,
  copy,
  pasteError,
  pasteMessage,
  pasteRange,
} = useResultGridSelection(props, {
  host,
  columns,
  rowCount,
  newRows,
  displayCount,
  isSorting,
  isEditing: () => editing.value !== null,
});
const {
  widths,

  resize,
  fit: fitColumn,
  fitAll,
} = useResultColumnSizing(columns, host, () => canSort.value);
const pinnedGeometry = computed(() => {
  let width = 0;
  const offsets = new Map<number, number>();
  for (const column of pinned.value) {
    offsets.set(column, width);
    width += widths.value[column] ?? 0;
  }
  return { width, offsets };
});
const pinnedWidth = computed(() => pinnedGeometry.value.width);
const offsets = computed(() => {
  const positions = [0];
  for (const [column, width] of widths.value.entries()) {
    positions.push(
      positions[positions.length - 1]! +
        (pinnedGeometry.value.offsets.has(column) ||
        hidden.value.includes(column)
          ? 0
          : width),
    );
  }
  return positions;
});
const {
  data,
  error,
  visible,
  rows,
  visibleColumns: scrolledColumns,
  scroll,
  cell,
  left,
  invalidate,
} = useResultViewport(props, {
  host,
  columns,
  rowCount,
  offsets,
  pinned,
  pinnedWidth,
  scrolledOrder,
  onReset: resetSelection,
});
const {
  editing,
  inspectorEditing,
  columnName,
  changed,
  shown,
  startEdit,
  applyInspector,
  cancelInspector,
  commitEdit,
  cancelEdit,
  nextEdit,
  menuEdit,
  addNewRow,
  duplicateSelected,
  deleteSelected,
} = useResultGridEditing(props, {
  host,
  columns,
  rowCount,
  newRows,
  cell,
  selection,
  bounds,
  select,
  closeMenu,
  editInput,
  isSorting,
  scrollToCell,
});
watch(inspectorEditing, (editing) => {
  if (editing) inspectorOpen.value = true;
});
const discardDialog = useTemplateRef<HTMLDialogElement>("discardDialog");
let guarding = false;
watch(
  selection,
  (to, from) => {
    if (
      guarding ||
      !inspector.value?.dirty ||
      !from ||
      (to?.focus.row === from.focus.row &&
        to.focus.column === from.focus.column)
    )
      return;
    guarding = true;
    selection.value = from;
    guarding = false;
    deferDiscard(() => {
      selection.value = to;
    });
  },
  { flush: "sync" },
);
function discardAndSwitch() {
  inspector.value?.discard();
  cancelInspector();
  const action = afterDiscard;
  afterDiscard = null;
  action?.();
  discardDialog.value?.close();
}
async function filterCell(nullFilter: boolean) {
  const focus = selection.value?.focus;
  if (!focus || !props.sortable) return;
  const { row, column } = focus,
    id = props.result.resultId;
  closeMenu(false);
  const name = quoteIdentifier(props.engine, columnName(column));
  if (nullFilter) {
    emit("filterValue", name + " IS NULL");
    return;
  }
  try {
    const staged = shown(row, column);
    const value =
      changed(row, column) && staged
        ? {
            data: staged.text,
            isNull: staged.isNull,
            encoding: staged.encoding,
          }
        : await resultApi.copyCell(id, props.setIndex, row, column);
    if (props.result.resultId === id)
      emit(
        "filterValue",
        name +
          (value.isNull
            ? " IS NULL"
            : " = " +
              sqlValue(value, props.engine, columns.value[column]!.nativeType)),
      );
  } catch {
    copyError.value = "Could not read the exact value for this filter.";
  }
}
function valueLabel(v: ReturnType<typeof shown>) {
  return !v
    ? "…"
    : v.isNull
      ? "NULL"
      : (v.text || "(empty)") + (v.truncated ? "…" : "");
}
const { exactRow, foreignKey, goToReference } = useResultGridReferences(props, {
  columns,
  rowCount,
  columnName,
  openRow: (target) => emit("openRow", target),
});
const sortBlocked = computed(
  () =>
    !props.sortable &&
    (localSort.value.busy ||
      copying.value ||
      editing.value !== null ||
      inspectorEditing.value ||
      props.edits?.reorderBlocked),
);
const visibleColumns = computed(() => [
  ...pinned.value,
  ...scrolledColumns.value.filter(
    (column) => !pinnedGeometry.value.offsets.has(column),
  ),
]);
const columnOrder = computed(() => [
  ...pinned.value,
  ...columns.value
    .map((_, index) => index)
    .filter(
      (index) =>
        !pinnedGeometry.value.offsets.has(index) &&
        !hidden.value.includes(index),
    ),
]);
function columnLeft(column: number) {
  const pinnedLeft = pinnedGeometry.value.offsets.get(column);
  return (
    ROW_LABEL_WIDTH +
    (pinnedLeft === undefined
      ? pinnedWidth.value + offsets.value[column]!
      : left.value + pinnedLeft)
  );
}
function pinColumn(column: number) {
  const pins = resultPins(props.pinKey, props.setIndex);
  if (pins.value.includes(column))
    pins.value = pins.value.filter((pin) => pin !== column);
  else if (canPin(column)) pins.value = [...pins.value, column];
}
function canPin(column: number) {
  if (pinned.value.includes(column)) return true;
  const available = (host.value?.clientWidth ?? 0) - ROW_LABEL_WIDTH;
  const reserve = pinned.value.length + 1 < columns.value.length ? 112 : 0;
  return pinnedWidth.value + widths.value[column]! + reserve <= available;
}
function jumpToColumn(column: number) {
  if (hidden.value.includes(column)) toggleVisibility(column);
  const row = selection.value?.focus.row ?? visible.value.rowStart;
  reveal(Math.min(Math.max(0, rowCount.value - 1), row), column);
  host.value?.focus({ preventScroll: true });
}
function openRowView() {
  if (localSort.value.busy || !displayCount.value) return;
  const index =
    selection.value?.mode === "columns"
      ? visible.value.rowStart
      : (selection.value?.focus.row ?? visible.value.rowStart);
  if (open.value) {
    closeMenu(false);
    host.value?.focus({ preventScroll: true });
  }
  rowView.value?.open(Math.min(index, displayCount.value - 1));
}
watch(
  () => localSort.value.revision,
  () => {
    invalidate();
    if (host.value) {
      host.value.scrollTop = 0;
      scroll();
    }
    emit("localSorted");
  },
);
function fit(column: number) {
  fitColumn(column, data.value);
}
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
async function contextMenu(
  event: MouseEvent,
  position?: GridPosition,
  mode: GridSelection["mode"] = "cells",
) {
  event.preventDefault();
  if (localSort.value.busy) return;
  const revision = localSort.value.revision;
  if (
    position &&
    (!selected(position.row, position.column) || selection.value?.mode !== mode)
  )
    select(position.row, position.column, false, mode);
  if (discardDialog.value?.open) return;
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
  if (localSort.value.busy || localSort.value.revision !== revision) return;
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
function copyFromMenu(format: CopyFormat) {
  closeMenu(false);
  host.value?.focus({ preventScroll: true });
  void copy(format);
}
function selectAll() {
  if (!displayCount.value || !columns.value.length || localSort.value.busy)
    return;
  select(displayCount.value - 1, columns.value.length - 1);
  select(0, 0, true);
  host.value?.focus({ preventScroll: true });
}
function scrollToCell(row: number, column: number) {
  const el = host.value;
  if (!el) return;
  el.scrollTop = nearestScrollOffset(
    el.scrollTop,
    Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT),
    row * ROW_HEIGHT,
    ROW_HEIGHT,
  );
  if (!pinned.value.includes(column))
    el.scrollLeft = nearestScrollOffset(
      el.scrollLeft,
      el.clientWidth - ROW_LABEL_WIDTH - pinnedWidth.value,
      offsets.value[column]!,
      widths.value[column]!,
    );
  scroll();
}
function move(event: KeyboardEvent) {
  if (localSort.value.busy) return;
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
    void goToReference(selection.value?.focus);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
    if (selection.value) {
      event.preventDefault();
      void copy("tsv");
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    selectAll();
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
  else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    const order = columnOrder.value;
    const index = order.indexOf(column) + (event.key === "ArrowRight" ? 1 : -1);
    column = order[Math.max(0, Math.min(order.length - 1, index))]!;
  } else if (event.key === "PageDown" || event.key === "PageUp") {
    const page = Math.max(
      1,
      Math.floor(
        ((host.value?.clientHeight ?? 0) - HEADER_HEIGHT) / ROW_HEIGHT,
      ),
    );
    row += event.key === "PageDown" ? page : -page;
  } else if (event.key === "Home" || event.key === "End") {
    column =
      event.key === "Home"
        ? columnOrder.value[0]!
        : columnOrder.value[columnOrder.value.length - 1]!;
    if (event.metaKey || event.ctrlKey)
      row = event.key === "Home" ? 0 : displayCount.value - 1;
  } else if (event.key === "Escape") {
    selection.value = null;
    return;
  } else return;
  event.preventDefault();
  host.value?.focus({ preventScroll: true });
  row = Math.max(0, Math.min(displayCount.value - 1, row));
  column = Math.max(0, Math.min(columns.value.length - 1, column));
  select(row, column, event.shiftKey);
  void nextTick(() => scrollToCell(row, column));
}
/**
 * Select one cell and scroll it into view, for the find bar: the match is
 * put near the middle rather than at an edge, so what is around it shows.
 */
function reveal(row: number, column: number) {
  if (hidden.value.includes(column)) toggleVisibility(column);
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
  if (pinned.value.includes(column)) return;
  const left = offsets.value[column] ?? 0;
  const width = widths.value[column] ?? 0;
  const span = scroller.clientWidth - ROW_LABEL_WIDTH - pinnedWidth.value;
  if (left < scroller.scrollLeft || left + width > scroller.scrollLeft + span)
    scroller.scrollLeft = Math.max(0, left - span / 3);
}
defineExpose({
  toggleInspector,
  inspectorOpen,
  reveal,
  addNewRow,
  commitCellEdit: commitEdit,
  openColumns: () => columnsDialog.value?.open(),
  openRowView,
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
    <div
      v-if="error || localSort.error"
      class="grid-error query-error"
      role="alert"
    >
      {{ error || localSort.error }}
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
    <div v-if="!displayCount" class="result-empty">
      {{
        result.status === "running" ? "Waiting for rows…" : "No rows returned"
      }}
    </div>
    <div
      ref="scroller"
      class="grid-scroll"
      :class="{ 'grid-sorting': localSort.busy }"
      :aria-busy="localSort.busy"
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
          height: `${HEADER_HEIGHT + displayCount * ROW_HEIGHT}px`,
          width: `${ROW_LABEL_WIDTH + pinnedWidth + offsets[offsets.length - 1]!}px`,
        }"
      >
        <div
          class="grid-header"
          role="row"
          :style="{ height: `${HEADER_HEIGHT}px` }"
        >
          <button
            class="grid-corner"
            aria-label="Select all cells"
            title="Select all cells"
            :style="{ width: `${ROW_LABEL_WIDTH}px` }"
            :disabled="!displayCount || !columns.length || localSort.busy"
            @click="selectAll"
          >
            #
          </button>
          <div
            v-for="column in visibleColumns"
            :key="column"
            role="columnheader"
            :aria-colindex="column + 1"
            :aria-label="`${columns[column]!.name} ${columns[column]!.nativeType}`"
            :aria-sort="
              !canSort
                ? undefined
                : sortOf(column) === 'asc'
                  ? 'ascending'
                  : sortOf(column) === 'desc'
                    ? 'descending'
                    : 'none'
            "
            class="grid-column"
            :class="{ 'grid-pinned': pinned.includes(column) }"
            :title="`${columns[column]!.name} · ${columns[column]!.nativeType}`"
            :style="{
              left: `${columnLeft(column)}px`,
              width: `${widths[column]}px`,
            }"
          >
            <button
              v-if="canSort"
              class="grid-select-column"
              :aria-label="`Select column ${columns[column]!.name}`"
              @click="select(0, column, $event.shiftKey, 'columns')"
              @contextmenu.stop="
                contextMenu($event, { row: 0, column }, 'columns')
              "
            >
              ▦
            </button>

            <button
              class="grid-column-label"
              :aria-disabled="canSort && sortBlocked ? true : undefined"
              :title="
                canLocalSort && edits?.count
                  ? 'Apply or revert pending edits to sort this result.'
                  : undefined
              "
              :aria-label="
                canSort
                  ? `Sort by ${columns[column]!.name}`
                  : `Select column ${columns[column]!.name}`
              "
              @click="
                canSort
                  ? sortColumn(column)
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
                v-if="sortOf(column)"
                class="grid-sort-arrow"
                aria-hidden="true"
                >{{ sortOf(column) === "asc" ? "▲" : "▼" }}</span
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
            :class="{ 'grid-pinned-grip': pinned.includes(column) }"
            @keydown.stop
            :label="`Resize column ${columns[column]!.name}`"
            :title="`Drag to resize ${columns[column]!.name} · double-click to fit its widest value`"
            :value="widths[column]!"
            :min="MIN_COLUMN_WIDTH"
            :max="MAX_COLUMN_WIDTH"
            :style="{ left: `${columnLeft(column) + widths[column]! - 1}px` }"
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
          :class="{
            'row-deleted': edits?.deleted(row),
            'grid-even': (rowOffset + row) % 2 === 1,
          }"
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
              'cell-number': numericType(columns[column]!.nativeType),
              'cell-hex': shown(row, column)?.encoding === 'hex',
              'cell-selected': selected(row, column),
              'cell-changed': changed(row, column),
              'grid-pinned': pinned.includes(column),
            }"
            :style="{
              left: `${columnLeft(column)}px`,
              width: `${widths[column]}px`,
            }"
            :title="
              changed(row, column)
                ? valueLabel(cell(row, column)) +
                  ' → ' +
                  valueLabel(shown(row, column))
                : undefined
            "
            @pointerdown="startDrag(row, column, $event)"
            @pointerenter="continueDrag(row, column, $event)"
            @click="selectCell(row, column, $event)"
            @dblclick.stop="startEdit(row, column)"
            @contextmenu.stop="contextMenu($event, { row, column })"
          >
            <template v-if="shown(row, column)"
              ><span v-if="shown(row, column)!.isNull">NULL</span
              ><span v-else-if="!shown(row, column)!.text" class="null-value"
                >(empty)</span
              ><span v-else
                ><template
                  v-for="(part, index) in matchParts(shown(row, column)!.text)"
                  :key="index"
                  ><mark v-if="part.match" class="result-match">{{
                    part.text
                  }}</mark
                  ><template v-else>{{
                    part.text.replace(/\r\n|\r|\n/g, " ↵ ")
                  }}</template></template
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
            :class="{
              'grid-pinned': pinned.includes(column),
              'cell-number': numericType(columns[column]!.nativeType),
              'cell-selected': selected(rowCount + index, column),
            }"
            :aria-selected="selected(rowCount + index, column)"
            :tabindex="
              selection?.focus.row === rowCount + index &&
              selection.focus.column === column
                ? 0
                : -1
            "
            :aria-colindex="column + 1"
            :aria-label="`New row ${index + 1}, ${columns[column]!.name}`"
            :style="{
              left: `${columnLeft(column)}px`,
              width: `${widths[column]}px`,
            }"
            @pointerdown="startDrag(rowCount + index, column, $event)"
            @pointerenter="continueDrag(rowCount + index, column, $event)"
            @click="selectCell(rowCount + index, column, $event)"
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
            <span v-else>{{
              insert.values[columns[column]!.name]?.text.replace(
                /\r\n|\r|\n/g,
                " ↵ ",
              ) || "(empty)"
            }}</span>
          </button>
        </div>
        <input
          v-if="editing"
          ref="editInput"
          v-model="editing.text"
          @input="editing.modified = true"
          class="cell-editor"
          :aria-label="`Edit ${columnName(editing.column)}`"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          :style="{
            left: `${columnLeft(editing.column)}px`,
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
    <ResultColumns
      ref="columnsDialog"
      :columns="columns"
      :hidden="hidden"
      @visibility="toggleVisibility"
      @fit-all="fitAll(data)"
      :pinned="pinned"
      :can-pin="canPin"
      @jump="jumpToColumn"
      @pin="pinColumn"
    />
    <ResultRowView
      ref="rowView"
      :result-id="result.resultId"
      :set-index="setIndex"
      :columns="columns"
      :row-count="displayCount"
      :stored-count="rowCount"
      :edits="edits"
      :row-offset="rowOffset"
    />
    <dialog
      ref="discardDialog"
      class="discard-dialog"
      aria-label="Discard value changes"
    >
      <h2>Discard changes to this value?</h2>
      <div class="dialog-actions">
        <button @click="discardDialog?.close()">Keep editing</button
        ><button @click="discardAndSwitch">Discard changes</button>
      </div>
    </dialog>
    <ResizeHandle
      v-if="inspectorOpen && selection"
      axis="x"
      reverse
      label="Resize value inspector"
      :default-value="350"
      :value="inspectorWidth"
      :min="180"
      :max="800"
      @change="inspectorWidth = $event"
    />
    <ValueInspector
      ref="inspector"
      v-if="inspectorOpen && selection && selection.focus.row < displayCount"
      :style="{ flexBasis: inspectorWidth + 'px' }"
      :local="selection.focus.row >= rowCount"
      :result-id="result.resultId"
      :set-index="setIndex"
      :row="selection.focus.row"
      :row-offset="rowOffset"
      :column="selection.focus.column"
      :name="columns[selection.focus.column]!.name"
      :native-type="columns[selection.focus.column]!.nativeType"
      :editable="inspectorEditing"
      :pending="
        selection.focus.row >= rowCount
          ? newRows[selection.focus.row - rowCount]?.values[
              columnName(selection.focus.column)
            ]
          : edits?.value(
              selection.focus.row,
              columnName(selection.focus.column),
            )
      "
      @apply="applyInspector"
      @cancel="cancelInspector"
      @close="toggleInspector"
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
      <template v-if="selection.mode === 'cells' && sortable"
        ><button
          role="menuitem"
          class="menu-item"
          :disabled="
            selection.focus.row >= rowCount &&
            newRows[selection.focus.row - rowCount]?.values[
              columnName(selection.focus.column)
            ] === undefined
          "
          @click="filterCell(false)"
        >
          Filter by value</button
        ><button role="menuitem" class="menu-item" @click="filterCell(true)">
          Filter IS NULL
        </button>
        <hr role="separator"
      /></template>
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
        Go to Referenced Row <span>{{ shortcutLabel("openData") }}</span>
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
      <hr
        v-if="
          selection.mode === 'cells' &&
          foreignKey(selection.focus.column) &&
          edits?.editable(columnName(selection.focus.column))
        "
        role="separator"
      />
      <button
        v-if="
          selection.mode === 'cells' &&
          edits?.editable(columnName(selection.focus.column))
        "
        role="menuitem"
        class="menu-item"
        @click="
          closeMenu(false);
          startEdit(
            selection.focus.row,
            selection.focus.column,
            undefined,
            true,
          );
        "
      >
        Edit in Inspector
      </button>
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
        :disabled="edits.preparingText && selection.focus.row < rowCount"
        @click="menuEdit('revert')"
      >
        Revert cell
      </button>
      <button
        v-if="selection.mode !== 'columns'"
        role="menuitem"
        class="menu-item"
        @click="openRowView"
      >
        Row View
      </button>
      <button
        v-if="selection.mode === 'columns'"
        role="menuitem"
        class="menu-item"
        :disabled="!canPin(selection.focus.column)"
        @click="
          pinColumn(selection.focus.column);
          closeMenu();
        "
      >
        {{
          pinned.includes(selection.focus.column)
            ? "Unpin column"
            : "Pin column"
        }}
      </button>
      <hr role="separator" />
      <button role="menuitem" class="menu-item" @click="copyFromMenu('tsv')">
        Copy
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('csv')">
        Copy as CSV
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('json')">
        Copy as JSON
      </button>
      <button
        v-if="bounds && bounds.columnEnd - bounds.columnStart === 1"
        role="menuitem"
        class="menu-item"
        @click="copyFromMenu('in')"
      >
        Copy as IN (...)
      </button>
      <button
        role="menuitem"
        class="menu-item"
        @click="copyFromMenu('markdown')"
      >
        Copy as Markdown
      </button>
      <button role="menuitem" class="menu-item" @click="copyFromMenu('insert')">
        Copy as INSERT
      </button>
    </div>
  </div>
</template>
