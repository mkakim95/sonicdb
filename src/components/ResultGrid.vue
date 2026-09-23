<script setup lang="ts">
import { computed, shallowRef, useTemplateRef } from "vue";
import type { ResultDescriptor } from "../queries/results";
import { ROW_HEIGHT, HEADER_HEIGHT, ROW_LABEL_WIDTH } from "../queries/window";
import { MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH } from "../queries/columnSizing";
import { useResultViewport } from "../queries/useResultViewport";
import { useResultColumnSizing } from "../queries/useResultColumnSizing";
import type { ColumnSort } from "../queries/paging";
import ResizeHandle from "./ResizeHandle.vue";
import ValueInspector from "./ValueInspector.vue";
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
  }>(),
  { rowOffset: 0, sortable: false, sort: null },
);
const emit = defineEmits<{ sort: [column: string] }>();
const sortOf = (name: string) =>
  props.sort?.column === name ? props.sort.direction : "";
const host = useTemplateRef<HTMLDivElement>("scroller");
const selection = shallowRef<{ row: number; column: number } | null>(null);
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
    },
  });
function fit(column: number) {
  fitColumn(column, data.value);
}
function select(row: number, column: number) {
  selection.value = { row, column };
}
function move(event: KeyboardEvent) {
  if (!rowCount.value || !columns.value.length) return;
  const current = selection.value ?? {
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
  selection.value = { row, column };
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
</script>
<template>
  <div class="result-content">
    <div v-if="error" class="grid-error query-error" role="alert">
      {{ error }}
    </div>
    <div v-if="!rowCount" class="result-empty">
      0 rows returned · {{ columns.length }} columns
    </div>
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
            <!-- A button only where it does something, so the keyboard gets
                 the sort for free and a read-only header is not a control. -->
            <component
              :is="sortable ? 'button' : 'span'"
              class="grid-column-label"
              :aria-label="
                sortable ? `Sort by ${columns[column]!.name}` : undefined
              "
              @click="sortable && emit('sort', columns[column]!.name)"
            >
              <strong>{{ columns[column]!.name }}</strong
              ><span>{{ columns[column]!.nativeType }}</span
              ><span
                v-if="sortOf(columns[column]!.name)"
                class="grid-sort-arrow"
                aria-hidden="true"
                >{{ sortOf(columns[column]!.name) === "asc" ? "▲" : "▼" }}</span
              >
            </component>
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
          <span
            class="grid-row-number"
            :style="{ width: `${ROW_LABEL_WIDTH}px` }"
            >{{ rowOffset + row + 1 }}</span
          >
          <button
            v-for="column in visibleColumns"
            :key="column"
            role="gridcell"
            :aria-colindex="column + 1"
            :aria-selected="
              selection?.row === row && selection?.column === column
            "
            :aria-label="`Row ${row + 1}, ${columns[column]!.name}`"
            :tabindex="
              selection?.row === row && selection?.column === column ? 0 : -1
            "
            class="grid-cell"
            :class="{
              'null-value': cell(row, column)?.isNull,
              'cell-loading': !cell(row, column),
              'cell-selected':
                selection?.row === row && selection?.column === column,
            }"
            :style="{
              left: `${ROW_LABEL_WIDTH + offsets[column]!}px`,
              width: `${widths[column]}px`,
            }"
            @click="select(row, column)"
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
      :row="selection.row"
      :column="selection.column"
      :name="columns[selection.column]!.name"
      :native-type="columns[selection.column]!.nativeType"
      @close="selection = null"
    />
  </div>
</template>
