<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  watch,
  onMounted,
  onBeforeUnmount,
  useTemplateRef,
} from "vue";
import {
  resultApi,
  type ResultDescriptor,
  type ResultViewport,
} from "../queries/results";
import {
  columnAt,
  columnWidth,
  planWindow,
  WindowCache,
  ROW_HEIGHT,
  HEADER_HEIGHT,
  ROW_LABEL_WIDTH,
} from "../queries/window";
import type { ColumnSort } from "../queries/paging";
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
const left = ref(0),
  top = ref(0),
  width = ref(900),
  height = ref(250);
const data = shallowRef<ResultViewport | null>(null),
  error = ref("");
const selection = shallowRef<{ row: number; column: number } | null>(null);
const schema = computed(() => props.result.sets[props.setIndex]);
const columns = computed(() => schema.value?.columns ?? []);
const rowCount = computed(() => schema.value?.rowCount ?? 0);
const widths = computed(() =>
  columns.value.map((c) => columnWidth(c.nativeType)),
);
const offsets = computed(() => {
  const out = [0];
  for (const size of widths.value) out.push(out[out.length - 1]! + size);
  return out;
});
const totalWidth = computed(
  () => ROW_LABEL_WIDTH + offsets.value[offsets.value.length - 1]!,
);
const visible = computed(() => {
  const rowStart = Math.max(
    0,
    Math.min(rowCount.value, Math.floor(top.value / ROW_HEIGHT)),
  );
  const columnStart = columnAt(offsets.value, left.value);
  return {
    rowStart,
    rowEnd: Math.min(
      rowCount.value,
      rowStart +
        Math.min(
          64,
          Math.ceil(Math.max(0, height.value - HEADER_HEIGHT) / ROW_HEIGHT) + 1,
        ),
    ),
    columnStart,
    columnEnd: Math.min(
      columns.value.length,
      columnStart + 32,
      columnAt(offsets.value, left.value + width.value - ROW_LABEL_WIDTH) + 1,
    ),
  };
});
const rows = computed(() =>
  Array.from(
    { length: Math.max(0, visible.value.rowEnd - visible.value.rowStart) },
    (_, i) => visible.value.rowStart + i,
  ),
);
const visibleColumns = computed(() =>
  Array.from(
    {
      length: Math.max(0, visible.value.columnEnd - visible.value.columnStart),
    },
    (_, i) => visible.value.columnStart + i,
  ),
);
const cache = new WindowCache(
  (r) =>
    resultApi.viewport(
      props.result.resultId,
      props.setIndex,
      r.rowStart,
      r.rowCount,
      r.columnStart,
      r.columnCount,
    ),
  () => {
    data.value = cache.data;
    error.value = cache.error;
  },
);
function refresh() {
  if (
    !rowCount.value ||
    !columns.value.length ||
    props.result.status === "evicted"
  )
    return;
  const v = visible.value;
  const start = Math.max(0, v.rowStart - 4),
    col = Math.max(0, v.columnStart - 1);
  const guard = {
    rowStart: start,
    rowCount: Math.min(rowCount.value, v.rowEnd + 4) - start,
    columnStart: col,
    columnCount: Math.min(columns.value.length, v.columnEnd + 1) - col,
  };
  if (!cache.useCached(guard))
    void cache.load(planWindow(v, rowCount.value, columns.value.length));
}
function scroll() {
  if (host.value) {
    left.value = host.value.scrollLeft;
    top.value = host.value.scrollTop;
  }
}
watch(visible, refresh);
watch(
  () => [props.result.resultId, props.setIndex, props.result.status],
  () => {
    cache.reset();
    selection.value = null;
    top.value = left.value = 0;
    if (host.value) host.value.scrollTop = host.value.scrollLeft = 0;
    refresh();
  },
  { immediate: true },
);
let observer: ResizeObserver | undefined;
onMounted(() => {
  observer = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect;
    if (rect) {
      width.value = rect.width;
      height.value = rect.height;
    }
  });
  if (host.value) observer.observe(host.value);
  refresh();
});
onBeforeUnmount(() => {
  observer?.disconnect();
  cache.reset();
});
function cell(row: number, column: number) {
  const block = data.value;
  return block?.rows[row - block.rowStart]?.[column - block.columnStart];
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
