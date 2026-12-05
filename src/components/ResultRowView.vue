<script setup lang="ts">
import {
  computed,
  nextTick,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import { formatCount } from "../formatCount";
import {
  resultApi,
  type ColumnDescriptor,
  type ViewCell,
} from "../queries/results";
import { resultErrorText } from "../queries/resultError";
import type { GridEdits } from "../queries/useTableEdits";
import { resultValuePlaceholder } from "../queries/resultValue";
import ValueInspector from "./ValueInspector.vue";

const props = defineProps<{
  resultId: string;
  setIndex: number;
  rowCount: number;
  storedCount: number;
  edits?: GridEdits | null;
  rowOffset: number;
  columns: ColumnDescriptor[];
}>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const row = ref<number | null>(null);
const query = ref("");
const page = ref(0);
const field = ref<number | null>(null);
const data = shallowRef(new Map<number, ViewCell>());
const error = ref("");
const loading = ref(false);
const pageSize = 24;
let opener: HTMLElement | null = null;
let generation = 0;

const matches = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  return props.columns.flatMap((column, index) =>
    column.name.toLocaleLowerCase().includes(term) ? [index] : [],
  );
});
const visible = computed(() =>
  matches.value.slice(page.value * pageSize, (page.value + 1) * pageSize),
);
const first = computed(() => page.value * pageSize + 1);
const last = computed(() =>
  Math.min((page.value + 1) * pageSize, matches.value.length),
);

function pending(index: number, column: number) {
  const name = props.columns[column]!.name;
  return index >= props.storedCount
    ? props.edits?.inserts[index - props.storedCount]?.values[name]
    : props.edits?.value(index, name);
}
const fields = computed(() => {
  const index = row.value;
  if (index === null) return [];
  const local = index >= props.storedCount;
  return visible.value.map((column) => {
    const staged = pending(index, column);
    const value =
      staged === undefined
        ? data.value.get(column)
        : {
            isNull: staged === null,
            text: staged?.text ?? "",
            truncated: false,
          };
    return {
      column,
      value,
      placeholder: resultValuePlaceholder(value, local && staged === undefined),
    };
  });
});
function open(index: number) {
  if (!dialog.value || index < 0 || index >= props.rowCount) return;
  opener = document.activeElement as HTMLElement | null;
  query.value = "";
  page.value = 0;
  field.value = null;
  row.value = index;
  dialog.value.showModal();
  void nextTick(() => dialog.value?.querySelector("input")?.focus());
}

function close() {
  row.value = null;
  field.value = null;
  generation++;
  dialog.value?.close();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

function goTo(index: number) {
  field.value = null;
  row.value = index;
}

watch([row, visible], async ([index, columns]) => {
  const version = ++generation;
  data.value = new Map();
  error.value = "";
  loading.value =
    index !== null && index < props.storedCount && columns.length > 0;
  if (index === null || index >= props.storedCount || !columns.length) return;
  // Read only this page's fields and combine adjacent columns into one IPC.
  const ranges: { start: number; end: number }[] = [];
  for (const column of columns) {
    const previous = ranges[ranges.length - 1];
    if (previous?.end === column) previous.end++;
    else ranges.push({ start: column, end: column + 1 });
  }
  try {
    const blocks = await Promise.all(
      ranges.map(({ start, end }) =>
        resultApi.viewport(
          props.resultId,
          props.setIndex,
          index,
          1,
          start,
          end - start,
        ),
      ),
    );
    if (version !== generation) return;
    data.value = new Map(
      blocks.flatMap((block) =>
        (block.rows[0] ?? []).map(
          (value, column) => [block.columnStart + column, value] as const,
        ),
      ),
    );
  } catch (cause) {
    if (version === generation)
      error.value = resultErrorText(cause, "Could not load this row.");
  } finally {
    if (version === generation) loading.value = false;
  }
});

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog row-view-dialog"
    aria-label="Row View"
    @cancel.prevent="close"
  >
    <template v-if="row !== null">
      <div class="palette-heading">
        <h2>Row View</h2>
        <button type="button" class="secondary-button" @click="close">
          Done
        </button>
      </div>
      <div class="row-view-controls">
        <button
          class="secondary-button"
          :disabled="row === 0"
          @click="goTo(row - 1)"
        >
          Previous row
        </button>
        <span>Row {{ formatCount(rowOffset + row + 1) }}</span>
        <button
          class="secondary-button"
          :disabled="row + 1 >= rowCount"
          @click="goTo(row + 1)"
        >
          Next row
        </button>
        <input
          v-model="query"
          aria-label="Filter row columns"
          placeholder="Filter columns…"
          @input="page = 0"
        />
      </div>
      <p v-if="error" role="alert" class="query-error">{{ error }}</p>
      <p v-if="!matches.length" role="status">No matching columns.</p>
      <div v-else class="row-view-table" :aria-busy="loading">
        <table>
          <thead>
            <tr>
              <th scope="col">Column</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="{ column, value, placeholder } in fields" :key="column">
              <th scope="row">
                {{ columns[column]!.name
                }}<small>{{ columns[column]!.nativeType }}</small>
              </th>
              <td>
                <button
                  class="row-view-value"
                  :aria-label="`Inspect ${columns[column]!.name}`"
                  @click="field = column"
                >
                  <span
                    v-if="placeholder"
                    class="result-value-placeholder"
                    :data-value-kind="placeholder.kind"
                    >{{ placeholder.label }}</span
                  >
                  <template v-else-if="value"
                    >{{ value.text }}{{ value.truncated ? "…" : "" }}</template
                  >
                  <span v-else>…</span>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="matches.length > pageSize" class="row-view-controls">
        <button class="secondary-button" :disabled="!page" @click="page--">
          Previous columns
        </button>
        <span>{{ first }}–{{ last }} of {{ matches.length }}</span>
        <button
          class="secondary-button"
          :disabled="last === matches.length"
          @click="page++"
        >
          Next columns
        </button>
      </div>
      <ValueInspector
        v-if="field !== null"
        :result-id="resultId"
        :set-index="setIndex"
        :row="row"
        :row-offset="rowOffset"
        :column="field"
        :name="columns[field]!.name"
        :native-type="columns[field]!.nativeType"
        :pending="pending(row, field)"
        :local="row >= storedCount"
        @close="field = null"
      />
    </template>
  </dialog>
</template>
