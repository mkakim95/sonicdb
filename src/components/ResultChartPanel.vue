<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { errorText } from "../connections/errors";
import { formatCount } from "../formatCount";
import { numericSummaryType } from "../queries/selectionSummary";
import type { ResultDescriptor } from "../queries/results";
import {
  chartTypes,
  readResultChart,
  type ChartType,
  type ResultChart,
} from "../queries/resultChart";
import { chartNumber, drawResultChart, pieColors } from "./drawResultChart";

const props = defineProps<{
  active: boolean;
  resultId: string;
  setIndex: number;
  set: ResultDescriptor["sets"][number];
  pageOffset?: number;
  sorting: boolean;
  partial: "truncated" | "incomplete" | null;
}>();

const columns = computed(() => {
  const names = new Map<string, number>();
  for (const { name } of props.set.columns)
    names.set(name, (names.get(name) ?? 0) + 1);
  return props.set.columns.map(({ name }, index) => ({
    index,
    label: !name
      ? `Column ${index + 1}`
      : names.get(name)! > 1
        ? `${name} (${index + 1})`
        : name,
  }));
});
const numericColumns = props.set.columns.flatMap(({ nativeType }, index) =>
  numericSummaryType(nativeType) ? [index] : [],
);
const type = ref<ChartType>("bar");
const y = ref(numericColumns[0] ?? 0);
const preferredCategory = props.set.columns.findIndex(
  ({ nativeType }, index) =>
    index !== y.value && !numericSummaryType(nativeType),
);
const firstCategory =
  preferredCategory === -1
    ? props.set.columns.findIndex((_, index) => index !== y.value)
    : preferredCategory;
const category = ref(firstCategory === -1 ? null : firstCategory);
const scatterX = ref(numericColumns.find((index) => index !== y.value) ?? null);
const x = computed({
  get: () => (type.value === "scatter" ? scatterX.value : category.value),
  set: (index) => {
    if (type.value === "scatter") scatterX.value = index;
    else category.value = index;
  },
});
const selectedX = computed(() => (type.value === "histogram" ? null : x.value));
const rowCount = computed(() => props.set.rowCount);
const coverage = computed(() => {
  const offset = props.pageOffset;
  if (offset === undefined)
    return `${formatCount(rowCount.value)} retained ${rowCount.value === 1 ? "row" : "rows"}`;
  return rowCount.value
    ? `Page only · Rows ${formatCount(offset + 1)}–${formatCount(offset + rowCount.value)}`
    : "Page only · No retained rows";
});
const chartName = computed(() =>
  type.value === "histogram" ? "Histogram" : `${chartTypes[type.value]} chart`,
);
const xTitle = computed(() => {
  if (type.value === "histogram")
    return columns.value[y.value]?.label ?? "Value";
  return x.value === null
    ? "Row number"
    : (columns.value[x.value]?.label ?? "Category");
});
const yTitle = computed(() =>
  type.value === "histogram"
    ? "Rows"
    : (columns.value[y.value]?.label ?? "Value"),
);
const model = shallowRef<ResultChart>();
const error = ref("");
const reading = ref(false);
watch(
  [
    () => props.active,
    rowCount,
    () => props.pageOffset,
    () => props.sorting,
    type,
    selectedX,
    y,
  ],
  async (
    [active, count, offset, sorting, kind, xColumn, yColumn],
    _previous,
    onCleanup,
  ) => {
    model.value = undefined;
    error.value = "";
    reading.value = active && count > 0 && !sorting;
    if (!reading.value) return;
    let stale = false;
    onCleanup(() => {
      stale = true;
    });
    try {
      const next = await readResultChart({
        resultId: props.resultId,
        setIndex: props.setIndex,
        rowCount: count,
        rowOffset: offset ?? 0,
        type: kind,
        y: yColumn,
        x: xColumn,
        cancelled: () => stale,
      });
      if (!stale) model.value = next;
    } catch (reason) {
      if (!stale) error.value = errorText(reason);
    } finally {
      if (!stale) reading.value = false;
    }
  },
  { immediate: true },
);

const canvas = ref<HTMLCanvasElement | null>(null);
watch(
  [canvas, model, xTitle, yTitle],
  ([element, chart, xAxis, yAxis], _previous, onCleanup) => {
    if (!element || !chart?.marks.length) return;
    const draw = () => drawResultChart(element, chart, xAxis, yAxis);
    const resize = new ResizeObserver(draw);
    resize.observe(element);
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    onCleanup(() => {
      resize.disconnect();
      theme.disconnect();
    });
    draw();
  },
  { flush: "post" },
);
</script>

<template>
  <div class="chart-panel" role="tabpanel" aria-label="Chart">
    <div class="chart-controls">
      <label>
        Chart type
        <select v-model="type" class="form-control">
          <option v-for="(label, kind) in chartTypes" :key="kind" :value="kind">
            {{ label }}
          </option>
        </select>
      </label>
      <label v-if="type !== 'histogram'">
        {{ type === "bar" || type === "pie" ? "Category column" : "X column" }}
        <select v-model="x" class="form-control">
          <option :value="null">Row number</option>
          <option
            v-for="column in columns"
            :key="column.index"
            :value="column.index"
          >
            {{ column.label }}
          </option>
        </select>
      </label>
      <label>
        Value column
        <select v-model="y" class="form-control">
          <option
            v-for="column in columns"
            :key="column.index"
            :value="column.index"
          >
            {{ column.label }}
          </option>
        </select>
      </label>
    </div>
    <div class="chart-coverage">
      <span>{{ coverage }}</span>
      <span v-if="partial" class="chart-partial">{{
        partial === "truncated" ? "Result truncated" : "Query incomplete"
      }}</span>
      <span v-if="model" role="status"
        >{{ formatCount(model.plottedRows) }} of
        {{ formatCount(rowCount) }} rows plotted</span
      >
    </div>
    <p v-if="sorting" class="chart-message" role="status">
      Waiting for the result to finish sorting…
    </p>
    <p v-else-if="reading" class="chart-message" role="status">
      Reading retained rows…
    </p>
    <p v-else-if="error" class="chart-message chart-error" role="alert">
      Could not read chart data. {{ error }}
    </p>
    <p v-else-if="!rowCount" class="chart-message">
      This result contains no rows.
    </p>
    <p v-else-if="!model?.marks.length" class="chart-message">
      {{
        type === "pie"
          ? "Choose a column with positive numeric values."
          : type === "scatter"
            ? "Choose columns with numeric X and Y values."
            : "No rows can be plotted with the selected columns."
      }}
    </p>
    <template v-else>
      <div class="chart-plot" :class="{ 'chart-pie': type === 'pie' }">
        <canvas
          ref="canvas"
          role="img"
          :aria-label="chartName"
          :aria-description="
            type === 'pie'
              ? `Values from ${yTitle} grouped by ${xTitle}`
              : `${yTitle} by ${xTitle}`
          "
        ></canvas>
        <ul
          v-if="type === 'pie'"
          class="chart-legend"
          aria-label="Pie chart categories"
        >
          <li v-for="(mark, index) in model.marks" :key="index">
            <span
              class="chart-swatch"
              :style="{ backgroundColor: pieColors[index] }"
              aria-hidden="true"
            ></span>
            <span :title="mark.label">{{ mark.label || "(empty)" }}</span>
            <strong>{{ chartNumber(mark.value) }}</strong>
          </li>
        </ul>
      </div>
      <p v-if="model.groupedCategories" class="chart-note">
        The smallest {{ formatCount(model.groupedCategories) }} categories are
        grouped into Other.
      </p>
      <p v-if="type === 'line' && x !== null" class="chart-note">
        X values label points in retained row order.
      </p>
      <p v-if="model.plottedRows < rowCount" class="chart-note">
        Rows with missing, shortened, or incompatible values are skipped.
        <template v-if="type === 'pie'"
          >Pie charts use positive values.</template
        >
      </p>
    </template>
  </div>
</template>

<style scoped>
.chart-panel {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow: auto;
  padding: 9px 16px 12px;
  font-size: 12px;
}
.chart-controls,
.chart-coverage {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
}
.chart-controls label {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--secondary);
}
.chart-controls select {
  height: 28px;
  max-width: min(24ch, 42vw);
  padding: 4px 7px;
}
.chart-coverage,
.chart-note {
  color: var(--secondary);
  font-size: 11px;
}
.chart-partial {
  color: var(--danger);
}
.chart-coverage > :first-child {
  color: var(--text);
  font-weight: 600;
}
.chart-message,
.chart-note {
  margin: 0;
}
.chart-message {
  padding: 12px 0;
  color: var(--secondary);
}
.chart-error {
  color: var(--error-text);
  overflow-wrap: anywhere;
}
.chart-plot {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  flex: 1 0 auto;
  height: 150px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
}
.chart-pie {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.chart-plot canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.chart-legend {
  margin: 0;
  padding: 8px 13px 8px 0;
  overflow: auto;
  list-style: none;
}
.chart-legend li {
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr) auto;
  align-items: baseline;
  column-gap: 8px;
  padding: 4px 0;
}
.chart-legend li span:nth-child(2) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chart-swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}
</style>
