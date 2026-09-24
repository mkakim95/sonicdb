<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  shallowRef,
  useTemplateRef,
  ref,
} from "vue";
import { resultApi, type ResultDescriptor } from "../queries/results";
import { copyErrorText } from "../queries/resultError";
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
  }>(),
  { rowOffset: 0, sortable: false, sort: null },
);
const emit = defineEmits<{ sort: [column: string] }>();
const sortOf = (name: string) =>
  props.sort?.column === name ? props.sort.direction : "";
const host = useTemplateRef<HTMLDivElement>("scroller");
const selection = shallowRef<GridSelection | null>(null);
const copying = ref(false);
const copyError = ref("");
const copied = ref("");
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
    ? selectionBounds(selection.value, rowCount.value, columns.value.length)
    : null,
);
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
    if (typeof ClipboardItem !== "undefined")
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": content.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        }),
      ]);
    else await navigator.clipboard.writeText(await content);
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
function move(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
    if (selection.value) {
      event.preventDefault();
      void copy("tsv");
    }
    return;
  }
  if (!rowCount.value || !columns.value.length) return;
  const current = selection.value?.focus ?? {
    row: visible.value.rowStart,
    column: visible.value.columnStart,
  };
  let { row, column } = current;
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
  row = Math.max(0, Math.min(rowCount.value - 1, row));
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
    <div v-if="copied" class="grid-copy-status" role="status">{{ copied }}</div>
    <div v-if="!rowCount" class="result-empty">No rows returned</div>
    <div
      ref="scroller"
      class="grid-scroll"
      role="grid"
      aria-label="Query results"
      :aria-rowcount="rowCount + 1"
      :aria-colcount="columns.length"
      tabindex="0"
      @scroll="scroll"
      @keydown="move"
      @contextmenu="contextMenu($event)"
    >
      <div
        class="grid-canvas"
        :style="{
          height: `${HEADER_HEIGHT + rowCount * ROW_HEIGHT}px`,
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
              'null-value': cell(row, column)?.isNull,
              'cell-loading': !cell(row, column),
              'cell-selected': selected(row, column),
            }"
            :style="{
              left: `${ROW_LABEL_WIDTH + offsets[column]!}px`,
              width: `${widths[column]}px`,
            }"
            @pointerdown="startDrag(row, column, $event)"
            @pointerenter="continueDrag(row, column, $event)"
            @click="selectCell(row, column, $event)"
            @contextmenu.stop="contextMenu($event, { row, column })"
          >
            <template v-if="cell(row, column)"
              ><span v-if="cell(row, column)!.isNull">NULL</span
              ><span v-else>{{ cell(row, column)!.text }}</span
              ><span
                v-if="cell(row, column)!.truncated"
                class="cell-ellipsis"
                aria-label="Value truncated for display"
                >…</span
              ><span
                v-if="cell(row, column)!.encoding === 'hex'"
                class="cell-binary"
                >hex</span
              ></template
            >
            <span v-else aria-label="Loading cell">·</span>
          </button>
        </div>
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
