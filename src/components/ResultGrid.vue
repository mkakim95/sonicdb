<script setup lang="ts">
import { onBeforeUnmount } from "vue";
import { readGrid, saveGrid } from "../queries/resultViewState";
import { shapeKey } from "../queries/columnSizing";
import { shortcutLabel } from "../platform/shortcutLabels";
import { predicate, combine, type FilterMode } from "../queries/tableFilters";
import { readGridCopy } from "../queries/gridCopyRead";
import { pageSql, type PageState } from "../queries/paging";
import { numericType } from "../queries/gridCopy";

import {
  computed,
  nextTick,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import type { ResultDescriptor, ViewCell } from "../queries/results";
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
import { resultValuePlaceholder } from "../queries/resultValue";
import { useMenu } from "./useMenu";
import type { GridEdits } from "../queries/useTableEdits";
import {
  referencedRow,
  referencingRows,
  type RowTarget,
} from "../queries/references";

const PINNED_SCROLL_RESERVE = 112;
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
    filterPage?: PageState | null;
    draft?: Pick<PageState, "filter" | "order">;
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
  filterValue: [change: { term: string; action: FilterAction }];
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
const locallySorted = computed(
  () => canLocalSort.value && !!localSort.value.direction,
);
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
const columnOrder = computed(() => [...pinned.value, ...scrolledOrder.value]);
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
const inspectorOpen = defineModel<boolean>("inspectorOpen", { required: true });
const inspectorWidth = defineModel<number>("inspectorWidth", {
  required: true,
});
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
    select(rowStart.value, columnOrder.value[0] ?? 0);
  inspectorOpen.value = !inspectorOpen.value;
}

const host = useTemplateRef<HTMLDivElement>("scroller");
const gridId = useId();
function cellId(row: number, column: number) {
  return `${gridId}-cell-${row}-${column}`;
}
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
  clickCell,
  startDrag,
  reset: resetSelection,
  copying,
  clipboardNotice,
  clearClipboardNotice,
  showClipboardNotice,
  copy,
  pasteRange,
} = useResultGridSelection(props, {
  host,
  columnOrder,
  columns,
  rowCount,
  newRows,
  displayCount,
  isSorting,
  isEditing: () => editing.value !== null,
  isDragBlocked: () => !!inspector.value?.dirty,
  dragGeometry: () => ({
    offsets: offsets.value,
    widths: widths.value,
    pinnedOffsets: pinnedGeometry.value.offsets,
    pinnedWidth: pinnedWidth.value,
  }),
});
function dismissClipboardNotice() {
  clearClipboardNotice();
  host.value?.focus({ preventScroll: true });
}
const {
  widths,

  resize,
  fit: fitColumn,
  fitAll,
} = useResultColumnSizing(
  columns,
  host,
  () => canSort.value,
  (column) => pinned.value.includes(column) || !!foreignKey(column),
  constrainFits,
);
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
  cachedColumnValues,
  error,
  rowStart,
  rows,
  width: viewportWidth,
  visibleColumns: scrolledColumns,
  scroll,
  cell,
  invalidate,
} = useResultViewport(props, {
  host,
  columns,
  rowCount,
  displayCount,
  offsets,
  pinned,
  pinnedWidth,
  scrolledOrder,
  onMeasured: restorePosition,
  onReset: resetSelection,
});
const saved = readGrid(props.outcomeKey, props.setIndex);
let pending = !!saved;
function cancelRestore() {
  pending = false;
}
async function restorePosition() {
  if (!pending || !saved) return;
  await nextTick();
  const el = host.value;
  if (!pending || !el?.isConnected) return;
  pending = false;
  if (
    saved.resultId !== props.result.resultId ||
    props.result.status === "evicted" ||
    saved.revision !== localSort.value.revision ||
    saved.shape !== shapeKey(columns.value)
  )
    return;
  el.scrollTop = saved.top;
  el.scrollLeft = saved.left;
  scroll();
  const range = saved.selection;
  if (
    range &&
    [range.anchor, range.focus].every(
      (p) =>
        p.row >= 0 &&
        p.row < rowCount.value &&
        columnOrder.value.includes(p.column),
    )
  )
    selection.value = range;
}
onBeforeUnmount(() => {
  const el = host.value;
  if (!el || pending || props.result.status === "evicted") return;
  const range = selection.value;
  saveGrid(props.outcomeKey, props.setIndex, {
    resultId: props.result.resultId,
    revision: localSort.value.revision,
    shape: shapeKey(columns.value),
    top: el.scrollTop,
    left: el.scrollLeft,
    selection: range
      ? {
          mode: range.mode,
          anchor: { ...range.anchor },
          focus: { ...range.focus },
        }
      : null,
  });
});
const {
  editing,
  inspectorEditing,
  columnName,
  startEdit,
  applyInspector,
  cancelInspector,
  commitEdit,
  cancelEdit,
  nextEdit,
  setNull,
  canRevert,
  revert,
  addNewRow,
  duplicateSelected,
  deleteSelected,
} = useResultGridEditing(props, {
  host,
  columns,
  columnOrder,
  rowCount,
  newRows,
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
const inspectedCell = computed(() => {
  if (!inspectorOpen.value || props.previewing || !displayCount.value)
    return null;
  const focus = selection.value?.focus;
  if (
    focus &&
    focus.row < displayCount.value &&
    columnOrder.value.includes(focus.column)
  )
    return focus;
  const column = columnOrder.value[0];
  return column === undefined ? null : { row: 0, column };
});
const canEditInspected = computed(() => {
  const focus = inspectedCell.value;
  return !!(
    focus &&
    !editing.value &&
    !isSorting() &&
    props.edits?.editable(columnName(focus.column))
  );
});
function editInspectedValue() {
  const focus = inspectedCell.value;
  if (focus && canEditInspected.value)
    void startEdit(focus.row, focus.column, undefined, true);
}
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
  discardDialog.value?.close();
  action?.();
}
type FilterAction = "replace" | "AND" | "OR" | "stage";
const dirtyFilter = computed(
  () => props.draft?.filter !== props.filterPage?.filter,
);
let filterVersion = 0;
watch(
  () => [
    selection.value,
    props.result.resultId,
    props.setIndex,
    props.draft?.filter,
    props.draft?.order,
    props.sortable,
  ],
  () => {
    filterVersion++;
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  filterVersion++;
});
async function filterCell(mode: FilterMode, action: FilterAction = "replace") {
  const focus = selection.value?.focus,
    page = props.filterPage,
    draft = props.draft;
  if (
    !focus ||
    !props.sortable ||
    !page ||
    !draft ||
    (action === "replace" && dirtyFilter.value)
  )
    return;
  const { row, column } = focus;
  const range =
    mode === "in"
      ? bounds.value
      : { rowStart: row, rowEnd: row + 1, columns: [column] };
  if (!range || range.columns.length !== 1) return;
  closeMenu(false);
  const version = ++filterVersion;
  const revision = clearClipboardNotice();
  try {
    const checksNull = mode === "null" || mode === "notNull";
    const rows = checksNull
      ? []
      : await readGridCopy(
          props.result.resultId,
          props.setIndex,
          rowCount.value,
          columns.value,
          range,
          props.edits,
        );
    if (version !== filterVersion) return;
    if (
      !checksNull &&
      (rows.length !== range.rowEnd - range.rowStart ||
        rows.some(
          (r) =>
            r.length !== 1 || !r[0] || ("truncated" in r[0] && r[0].truncated),
        ))
    )
      throw new Error("Incomplete cell range.");
    const value = predicate(
      props.engine,
      columnName(column),
      columns.value[column]!.nativeType,
      rows.flat(),
      mode,
    );
    const term =
      action === "AND" || action === "OR"
        ? combine(draft.filter, value, action)
        : value;
    const sql = pageSql({ ...page, filter: term, offset: 0 });
    if (
      sql.includes("\0") ||
      new TextEncoder().encode(sql).length > 1024 * 1024
    ) {
      showClipboardNotice(
        revision,
        "SQL must be at most 1 MiB, without NUL characters.",
        true,
      );
      return;
    }
    emit("filterValue", { term, action });
  } catch {
    if (version === filterVersion)
      showClipboardNotice(
        revision,
        "Could not read the exact value for this filter.",
        true,
      );
  }
}
function valueLabel(v: ViewCell | undefined) {
  return (
    resultValuePlaceholder(v)?.label ??
    (v ? v.text + (v.truncated ? "…" : "") : "…")
  );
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
  ...scrolledColumns.value,
]);
const activeCell = computed(() => {
  const focus = selection.value?.focus;
  if (
    focus &&
    rows.value.includes(focus.row) &&
    visibleColumns.value.includes(focus.column)
  )
    return focus;
  // Scrolling can unmount a selected cell while the grid still has focus.
  const row = rows.value[0];
  const column = scrolledColumns.value[0] ?? visibleColumns.value[0];
  if (row !== undefined && column !== undefined) return { row, column };
});
const activeCellId = computed(() => {
  const cell = activeCell.value;
  return cell && cellId(cell.row, cell.column);
});
const columnGeometry = computed(() =>
  widths.value.map((width, column) => {
    const pin = pinnedGeometry.value.offsets.get(column);
    const left =
      ROW_LABEL_WIDTH + (pin ?? pinnedWidth.value + offsets.value[column]!);
    return {
      pinned: pin !== undefined,
      style: { left: `${left}px`, width: `${width}px` },
    };
  }),
);
function pinColumn(column: number) {
  const pins = resultPins(props.pinKey, props.setIndex);
  if (pins.value.includes(column))
    pins.value = pins.value.filter((pin) => pin !== column);
  else if (canPin(column)) pins.value = [...pins.value, column];
}
function canPin(column: number) {
  if (pinnedGeometry.value.offsets.has(column)) return true;
  const available = viewportWidth.value - ROW_LABEL_WIDTH;
  const reserve = scrolledOrder.value.length > 1 ? PINNED_SCROLL_RESERVE : 0;
  return pinnedWidth.value + widths.value[column]! + reserve <= available;
}
function constrainFits(measured: Record<number, number>) {
  const fitting = pinned.value.filter((column) => column in measured);
  if (!fitting.length) return measured;
  const reserve = scrolledOrder.value.length ? PINNED_SCROLL_RESERVE : 0;
  let available =
    (host.value?.clientWidth ?? viewportWidth.value) -
    ROW_LABEL_WIDTH -
    reserve;
  for (const column of pinned.value)
    if (!(column in measured)) available -= widths.value[column]!;
  fitting.forEach((column, index) => {
    const later = (fitting.length - index - 1) * MIN_COLUMN_WIDTH;
    const maximum = Math.max(MIN_COLUMN_WIDTH, Math.floor(available - later));
    measured[column] = Math.min(measured[column]!, maximum);
    available -= measured[column]!;
  });
  return measured;
}
function jumpToColumn(column: number) {
  if (hidden.value.includes(column)) toggleVisibility(column);
  const row = selection.value?.focus.row ?? rowStart.value;
  reveal(Math.min(Math.max(0, rowCount.value - 1), row), column);
  host.value?.focus({ preventScroll: true });
}
function openRowView() {
  if (localSort.value.busy || !displayCount.value) return;
  const index =
    selection.value?.mode === "columns"
      ? rowStart.value
      : (selection.value?.focus.row ?? rowStart.value);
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
  fitColumn(column, cachedColumnValues(column));
}
watch(bounds, (value) => emit("selection", value), { immediate: true });
function flattenLines(text: string) {
  return text.replace(/\r\n|\r|\n/g, " ↵ ");
}
const findNeedle = computed(() => {
  const term = props.findTerm?.trim();
  return term && { lower: term.toLocaleLowerCase(), length: term.length };
});
function formatCellText(text: string, needle: typeof findNeedle.value) {
  if (!needle) return flattenLines(text);
  const lower = text.toLocaleLowerCase();
  let at = lower.indexOf(needle.lower);
  if (at < 0 || at >= text.length) return flattenLines(text);
  const parts: { text: string; match: boolean }[] = [];
  let from = 0;
  while (at >= 0 && from < text.length) {
    if (at > from)
      parts.push({ text: flattenLines(text.slice(from, at)), match: false });
    from = at + needle.length;
    parts.push({ text: text.slice(at, from), match: true });
    at = lower.indexOf(needle.lower, from);
  }
  if (from < text.length)
    parts.push({ text: flattenLines(text.slice(from)), match: false });
  return parts;
}
const numericColumns = computed(() =>
  columns.value.map(({ nativeType }) => numericType(nativeType)),
);
const visibleRows = computed(() => {
  const needle = findNeedle.value;
  const stored = rowCount.value;
  const edits = props.edits;
  return rows.value.map((index) => {
    const insert = index >= stored ? newRows.value[index - stored] : undefined;
    const label = insert
      ? `New row ${index - stored + 1}`
      : `Row ${formatCount(props.rowOffset + index + 1)}`;
    return {
      index,
      key: insert ? `new-${insert.id}` : index,
      label,
      number: insert ? "+" : label.slice(4),
      inserted: !!insert,
      deleted: !insert && !!edits?.deleted(index),
      even: !insert && (props.rowOffset + index) % 2 === 1,
      top: `${HEADER_HEIGHT + index * ROW_HEIGHT}px`,
      cells: visibleColumns.value.map((column) => {
        const name = columns.value[column]!.name;
        const original = insert ? undefined : cell(index, column);
        const pending = insert
          ? insert.values[name]
          : edits?.value(index, name);
        const isDefault = !!insert && pending === undefined;
        const value =
          pending === undefined
            ? original
            : {
                text: pending?.text ?? "",
                isNull: pending === null,
                truncated: false,
                encoding: "utf8" as const,
              };
        const placeholder = resultValuePlaceholder(value, isDefault);
        const spokenValue =
          placeholder?.label ??
          (value
            ? `${value.text}${value.encoding === "hex" ? ", hexadecimal" : ""}${value.truncated ? ", truncated" : ""}`
            : "Loading value");
        return {
          column,
          label: `${label}, ${name}: ${spokenValue}`,
          placeholder,
          value,
          text:
            value?.text && !value.isNull
              ? formatCellText(value.text, insert ? undefined : needle)
              : "",
          loading: !insert && !original,
          changed: !!insert || pending !== undefined,
          modified: pending !== undefined,
          numeric: numericColumns.value[column],
          title:
            !insert && pending !== undefined
              ? `${valueLabel(original)} → ${valueLabel(value)}`
              : undefined,
        };
      }),
    };
  });
});
const menuPosition = shallowRef<GridPosition>();
function revertFromMenu(target: Parameters<typeof revert>[0]) {
  const position = menuPosition.value;
  const action = () => revert(target, position);
  if (!deferDiscard(action)) action();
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
  menuPosition.value = position;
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
  select(
    displayCount.value - 1,
    columnOrder.value[columnOrder.value.length - 1]!,
  );
  select(0, columnOrder.value[0]!, true);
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
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    (event.code === "KeyZ" || event.key.toLowerCase() === "z") &&
    props.edits?.canUndo
  ) {
    event.preventDefault();
    event.stopPropagation();
    const undo = () => props.edits?.undo();
    if (!deferDiscard(undo)) undo();
    return;
  }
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
  const current = activeCell.value;
  if (!current) return;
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
    resetSelection();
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
  reveal,
  addNewRow,
  commitCellEdit: commitEdit,
  deferInspectorDiscard: deferDiscard,
  openColumns: () => columnsDialog.value?.open(),
  hiddenColumnCount: computed(
    () => hidden.value.filter((column) => column < columns.value.length).length,
  ),
  locallySorted,
  openRowView,
  /** The cell the selection ends at, which a search starts from. */
  focusedCell: () => (selection.value ? (activeCell.value ?? null) : null),
  focus: () => host.value?.focus({ preventScroll: true }),
});
</script>
<template>
  <div
    ref="root"
    @pointerdown.capture="cancelRestore"
    @keydown.capture="cancelRestore"
    @wheel.capture="cancelRestore"
    class="result-content"
    @keydown.esc="onEscape()"
    @focusout="onFocusOut"
  >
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
      :aria-activedescendant="activeCellId"
      :aria-rowcount="displayCount + 1"
      :aria-colcount="columns.length"
      tabindex="0"
      @scroll.passive="scroll"
      @keydown="move"
      @paste="pasteRange"
      @contextmenu="contextMenu($event)"
    >
      <div
        class="grid-canvas"
        :style="{
          height: `${HEADER_HEIGHT + displayCount * ROW_HEIGHT}px`,
          width: `${ROW_LABEL_WIDTH + pinnedWidth + offsets[offsets.length - 1]!}px`,
          '--grid-row-height': `${ROW_HEIGHT}px`,
          '--grid-row-label-width': `${ROW_LABEL_WIDTH}px`,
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
            :class="{ 'grid-pinned': columnGeometry[column]!.pinned }"
            :title="`${columns[column]!.name} · ${columns[column]!.nativeType}`"
            :style="columnGeometry[column]!.style"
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
              ><span>{{ columns[column]!.nativeType }}</span>
            </button>
            <span
              v-if="
                columnGeometry[column]!.pinned ||
                foreignKey(column) ||
                sortOf(column)
              "
              class="grid-column-indicators"
            >
              <svg
                v-if="columnGeometry[column]!.pinned"
                class="grid-column-pin"
                width="11"
                height="11"
                viewBox="0 0 16 16"
                role="img"
                aria-label="Pinned column"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="m9 2 5 5-2 1-2 3-5-5 3-2z M7.5 8.5 3 13" />
              </svg>
              <span
                v-if="foreignKey(column)"
                class="grid-fk"
                :aria-label="`Foreign key to ${foreignKey(column)!.targetNamespace}.${foreignKey(column)!.targetRelation}`"
                >↗</span
              >
              <span
                v-if="sortOf(column)"
                class="grid-sort-arrow"
                aria-hidden="true"
                >{{ sortOf(column) === "asc" ? "▲" : "▼" }}</span
              >
            </span>
            <ResizeHandle
              axis="x"
              class="column-grip"
              @keydown.stop
              :label="`Resize column ${columns[column]!.name}`"
              :title="`Drag to resize ${columns[column]!.name} · double-click to fit its widest value`"
              :value="widths[column]!"
              :min="MIN_COLUMN_WIDTH"
              :max="MAX_COLUMN_WIDTH"
              @change="resize(column, $event)"
              @dblclick="fit(column)"
            />
          </div>
        </div>
        <div
          v-for="row in visibleRows"
          :key="row.key"
          role="row"
          :aria-rowindex="row.index + 2"
          class="grid-row"
          :class="{
            'row-deleted': row.deleted,
            'row-new': row.inserted,
            'grid-even': row.even,
          }"
          :style="{ top: row.top }"
        >
          <button
            class="grid-row-number"
            role="rowheader"
            :aria-label="row.label"
            @click="
              select(row.index, columnOrder[0] ?? 0, $event.shiftKey, 'rows')
            "
            @contextmenu.stop="
              contextMenu(
                $event,
                { row: row.index, column: columnOrder[0] ?? 0 },
                'rows',
              )
            "
          >
            {{ row.number }}
          </button>
          <button
            v-for="preview in row.cells"
            :key="preview.column"
            :id="cellId(row.index, preview.column)"
            role="gridcell"
            :aria-colindex="preview.column + 1"
            :aria-selected="selected(row.index, preview.column)"
            :aria-label="preview.label"
            :aria-description="
              preview.modified
                ? preview.title
                  ? `Modified. ${preview.title}`
                  : 'Modified'
                : undefined
            "
            :data-modified="preview.modified || undefined"
            tabindex="-1"
            class="grid-cell"
            :class="{
              'cell-loading': preview.loading,
              'cell-number': preview.numeric,
              'cell-hex': preview.value?.encoding === 'hex',
              'cell-changed': preview.changed,
              'grid-pinned': columnGeometry[preview.column]!.pinned,
              'grid-cell-active':
                activeCell?.row === row.index &&
                activeCell.column === preview.column,
            }"
            :style="columnGeometry[preview.column]!.style"
            :title="preview.title"
            @pointerdown="startDrag(row.index, preview.column, $event)"
            @click="
              clickCell(row.index, preview.column, $event);
              host?.focus({ preventScroll: true });
            "
            @dblclick.stop="startEdit(row.index, preview.column)"
            @contextmenu.stop="
              contextMenu($event, { row: row.index, column: preview.column })
            "
          >
            <span
              v-if="preview.placeholder"
              class="result-value-placeholder"
              :data-value-kind="preview.placeholder.kind"
              >{{ preview.placeholder.label }}</span
            >
            <template v-else-if="preview.value">
              <span v-if="typeof preview.text === 'string'">{{
                preview.text
              }}</span>
              <span v-else>
                <template v-for="(part, index) in preview.text" :key="index"
                  ><mark v-if="part.match" class="search-match">{{
                    part.text
                  }}</mark
                  ><template v-else>{{ part.text }}</template></template
                >
              </span>
              <span
                v-if="preview.value.truncated"
                class="cell-ellipsis"
                aria-label="Value truncated for display"
                >…</span
              >
              <span v-if="preview.value.encoding === 'hex'" class="cell-binary"
                >hex</span
              >
            </template>
            <span v-else>…</span>
          </button>
        </div>
        <div
          v-if="editing"
          class="grid-editor-row"
          :style="{ top: `${HEADER_HEIGHT + editing.row * ROW_HEIGHT}px` }"
        >
          <input
            ref="editInput"
            v-model="editing.text"
            @input="editing.modified = true"
            class="cell-editor"
            :class="{ 'grid-pinned': columnGeometry[editing.column]!.pinned }"
            :aria-label="`Edit ${columnName(editing.column)}`"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            :style="columnGeometry[editing.column]!.style"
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
    </div>
    <ResultColumns
      ref="columnsDialog"
      :columns="columns"
      :hidden="hidden"
      @visibility="toggleVisibility"
      @fit-all="fitAll(cachedColumnValues)"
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
      class="modal-dialog discard-dialog"
      aria-label="Discard value changes"
    >
      <h2>Discard changes to this value?</h2>
      <div class="dialog-actions">
        <button class="secondary-button" @click="discardDialog?.close()">
          Keep editing</button
        ><button class="danger-button" @click="discardAndSwitch">
          Discard changes
        </button>
      </div>
    </dialog>
    <ResizeHandle
      v-if="inspectedCell"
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
      v-if="inspectedCell"
      :style="{ flexBasis: inspectorWidth + 'px' }"
      :local="inspectedCell.row >= rowCount"
      :result-id="result.resultId"
      :set-index="setIndex"
      :row="inspectedCell.row"
      :row-offset="rowOffset"
      :column="inspectedCell.column"
      :name="columns[inspectedCell.column]!.name"
      :native-type="columns[inspectedCell.column]!.nativeType"
      :editable="inspectorEditing"
      :can-edit="canEditInspected"
      :pending="
        inspectedCell.row >= rowCount
          ? newRows[inspectedCell.row - rowCount]?.values[
              columnName(inspectedCell.column)
            ]
          : edits?.value(inspectedCell.row, columnName(inspectedCell.column))
      "
      @edit="editInspectedValue"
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
        Add row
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
        Duplicate row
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
          edits.deleted(selection.focus.row) ? "Restore row" : "Delete row(s)"
        }}
      </button>
      <template v-if="selection.mode === 'cells' && sortable"
        ><button
          role="menuitem"
          class="menu-item"
          :title="
            dirtyFilter
              ? 'Apply or undo the pending WHERE draft before replacing it.'
              : 'Replace the current filter'
          "
          :disabled="
            dirtyFilter ||
            (selection.focus.row >= rowCount &&
              newRows[selection.focus.row - rowCount]?.values[
                columnName(selection.focus.column)
              ] === undefined)
          "
          @click="filterCell('equal')"
        >
          Filter by value</button
        ><button
          role="menuitem"
          class="menu-item"
          :disabled="dirtyFilter"
          :title="
            dirtyFilter
              ? 'Apply or undo the pending WHERE draft before replacing it.'
              : 'Replace the current filter'
          "
          @click="filterCell('null')"
        >
          Filter IS NULL
        </button>
        <button
          role="menuitem"
          class="menu-item"
          @click="filterCell('equal', 'AND')"
        >
          Add to filter (AND)
        </button>
        <button
          role="menuitem"
          class="menu-item"
          @click="filterCell('equal', 'OR')"
        >
          Add to filter (OR)
        </button>
        <button
          role="menuitem"
          class="menu-item"
          @click="filterCell('exclude', 'AND')"
        >
          Exclude value
        </button>
        <button
          role="menuitem"
          class="menu-item"
          @click="filterCell('notNull', 'AND')"
        >
          Filter IS NOT NULL
        </button>
        <button
          role="menuitem"
          class="menu-item"
          :disabled="bounds?.columns.length !== 1"
          @click="filterCell('in', 'AND')"
        >
          Filter IN selected values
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
        Go to referenced row <span>{{ shortcutLabel("openData") }}</span>
      </button>
      <template v-if="selection.mode === 'rows' && referencingTargets.length"
        ><span class="menu-label">Referencing rows</span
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
        Edit in inspector
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          selection.mode === 'cells' &&
          edits.editable(columnName(selection.focus.column))
        "
        role="menuitem"
        class="menu-item"
        @click="setNull"
      >
        Set NULL
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          selection.mode === 'cells' &&
          canRevert('cell', menuPosition)
        "
        role="menuitem"
        class="menu-item"
        :disabled="edits.submitting || edits.preparingText"
        @click="revertFromMenu('cell')"
      >
        Revert cell
      </button>
      <button
        v-if="
          edits?.state === 'editable' &&
          selection.mode !== 'columns' &&
          canRevert('row', menuPosition)
        "
        role="menuitem"
        class="menu-item"
        :disabled="edits.submitting || edits.preparingText"
        @click="revertFromMenu('row')"
      >
        Revert row
      </button>
      <button
        v-if="edits?.state === 'editable' && canRevert('selection')"
        role="menuitem"
        class="menu-item"
        :disabled="edits.submitting || edits.preparingText"
        @click="revertFromMenu('selection')"
      >
        Revert selection
      </button>
      <button
        v-if="selection.mode !== 'columns'"
        role="menuitem"
        class="menu-item"
        @click="openRowView"
      >
        Row view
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
        v-if="bounds && bounds.columns.length === 1"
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
  <div v-if="error || localSort.error || clipboardNotice" class="grid-notices">
    <p v-if="error || localSort.error" class="grid-error" role="alert">
      {{ error || localSort.error }}
    </p>
    <div v-if="clipboardNotice" class="grid-clipboard-notice">
      <span
        :class="{ 'grid-error': clipboardNotice.error }"
        :role="clipboardNotice.error ? 'alert' : 'status'"
        >{{ clipboardNotice.text }}</span
      >
      <button
        class="notice-dismiss"
        type="button"
        aria-label="Dismiss grid notice"
        @click="dismissClipboardNotice"
      >
        ×
      </button>
    </div>
  </div>
</template>
