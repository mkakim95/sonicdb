<script setup lang="ts">
import {
  computed,
  nextTick,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
  onBeforeUnmount,
} from "vue";
import {
  copyCellText,
  resultApi,
  type ExactCellChunk,
} from "../queries/results";
import { copyErrorText, resultErrorText } from "../queries/resultError";
import { writeClipboardText } from "../platform/clipboard";
import { formatCount } from "../formatCount";
import type { CellValue } from "../queries/tableEdits";
import { resultValuePlaceholder } from "../queries/resultValue";
import { createJsonPreparer } from "../queries/jsonPreparation";
import type { JsonTreeNode } from "../queries/jsonTreeSearch";
import JsonValueTree from "./JsonValueTree.vue";
const props = defineProps<{
  resultId: string;
  setIndex: number;
  row: number;
  rowOffset: number;
  column: number;
  name: string;
  nativeType: string;
  editable?: boolean;
  canEdit?: boolean;
  local?: boolean;
  pending?: CellValue | undefined;
}>();
const emit = defineEmits<{
  close: [];
  edit: [];
  cancel: [];
  apply: [value: CellValue];
}>();
const page = shallowRef<ExactCellChunk | null>(null);
const placeholder = computed(() => {
  const chunk = page.value;
  if (!chunk) return;
  return resultValuePlaceholder(
    {
      text: chunk.data,
      isNull: chunk.isNull,
      truncated: chunk.nextOffset < chunk.totalBytes,
    },
    props.local && props.pending === undefined,
  );
});
const editInput = useTemplateRef<HTMLTextAreaElement>("editInput");
const editText = ref("");
const editReady = ref(false);
let editReadGeneration = 0;
const dirty = ref(false);
function discard() {
  dirty.value = false;
}
defineExpose({ dirty, discard });
function apply(value: CellValue) {
  if (!editReady.value) return;
  discard();
  emit("apply", value);
}
function cancel() {
  discard();
  emit("cancel");
}
function formatBytes(n: number) {
  return n < 1024
    ? n + " B"
    : n < 1048576
      ? Number((n / 1024).toFixed(1)) + " KiB"
      : Number((n / 1048576).toFixed(1)) + " MiB";
}
function onEditInput() {
  mode.value = "edit";
  dirty.value = true;
  editReady.value = true;
}
const loading = ref(false),
  error = ref(""),
  copied = ref("");
const copying = ref(false);
const previous = ref<number[]>([]);
const showParts = computed(() => {
  const chunk = page.value;
  return (
    !props.editable &&
    activeMode.value === "text" &&
    !!chunk &&
    !chunk.isNull &&
    (previous.value.length > 0 || chunk.nextOffset < chunk.totalBytes)
  );
});
const fullJsonText = ref<string | null>(null);
const loadingJson = ref(false);
const jsonError = ref("");
const mode = ref<"auto" | "json" | "text" | "edit">("auto");
const maxJsonBytes = 1024 * 1024;
const isJsonType = computed(() =>
  /\b(?:jsonb?|super)\b/i.test(props.nativeType),
);
const jsonCandidate = computed(() => {
  const chunk = page.value;
  return Boolean(
    chunk &&
    !placeholder.value &&
    chunk.encoding === "utf8" &&
    chunk.offset === 0 &&
    (isJsonType.value || /^[\s]*[\[{]/.test(chunk.data)),
  );
});
const canLoadJson = computed(
  () =>
    !props.editable &&
    jsonCandidate.value &&
    page.value !== null &&
    page.value.nextOffset < page.value.totalBytes &&
    page.value.totalBytes <= maxJsonBytes &&
    fullJsonText.value === null,
);
const jsonSource = computed(() => {
  if (props.editable) return editReady.value ? editText.value : null;
  if (fullJsonText.value !== null) return fullJsonText.value;
  const chunk = page.value;
  return chunk &&
    !placeholder.value &&
    chunk.encoding === "utf8" &&
    chunk.offset === 0 &&
    chunk.nextOffset === chunk.totalBytes
    ? chunk.data
    : null;
});
const jsonNodes = shallowRef<JsonTreeNode[] | null>(null);
const preparingJson = ref(false);
const jsonPreparer = createJsonPreparer();
let preparationGeneration = 0;
const jsonEligible = computed(() => {
  const source = jsonSource.value;
  return source !== null && (isJsonType.value || /^[\s]*[\[{]/.test(source));
});
watch(
  [jsonSource, isJsonType, mode],
  async () => {
    const token = ++preparationGeneration;
    if (preparingJson.value) jsonPreparer.cancel();
    jsonNodes.value = null;
    preparingJson.value = false;
    jsonError.value = "";
    const source = jsonSource.value;
    // Editing stays local. Rebuild the preview only when the user requests JSON.
    if (
      !jsonEligible.value ||
      source === null ||
      mode.value === "edit" ||
      mode.value === "text"
    )
      return;
    preparingJson.value = true;
    const result = await jsonPreparer.prepare(source);
    if (token !== preparationGeneration || !result) return;
    preparingJson.value = false;
    jsonError.value = result.error ?? "";
    jsonNodes.value = result.nodes;
  },
  { immediate: true },
);
const activeMode = computed(() => {
  if (mode.value === "json" && jsonNodes.value) return "json";
  if (mode.value === "edit" && props.editable) return "edit";
  if (mode.value === "text" && !props.editable) return "text";
  if (mode.value === "auto" && jsonNodes.value) return "json";
  return props.editable ? "edit" : "text";
});
watch(
  activeMode,
  (view) => {
    if (view === "edit")
      void nextTick(() => editInput.value?.focus({ preventScroll: true }));
  },
  { immediate: true },
);
let generation = 0;
async function loadFullJson() {
  if (!canLoadJson.value || loadingJson.value) return;
  const token = generation;
  loadingJson.value = true;
  jsonError.value = "";
  try {
    const exact = await resultApi.copyCell(
      props.resultId,
      props.setIndex,
      props.row,
      props.column,
    );
    if (token === generation) {
      if (exact.isNull || exact.encoding !== "utf8")
        jsonError.value = "This value cannot be displayed as JSON.";
      else {
        fullJsonText.value = exact.data;
        mode.value = "json";
      }
    }
  } catch (e) {
    if (token === generation)
      jsonError.value = resultErrorText(
        e,
        "Could not load the full JSON value.",
      );
  } finally {
    if (token === generation) loadingJson.value = false;
  }
}
async function read(offset: number) {
  const token = ++generation;
  loading.value = true;
  loadingJson.value = false;
  error.value = "";
  copied.value = "";
  try {
    const local = props.local || props.pending !== undefined;
    const data =
      props.pending?.text ??
      (props.local && props.pending === undefined ? "<default>" : "");
    const size = local ? new TextEncoder().encode(data).length : 0;
    const value: ExactCellChunk = local
      ? {
          data,
          encoding: "utf8",
          isNull: props.pending === null,
          offset: 0,
          nextOffset: size,
          totalBytes: size,
        }
      : await resultApi.cell(
          props.resultId,
          props.setIndex,
          props.row,
          props.column,
          offset,
          65536,
        );
    if (token === generation) {
      page.value = value;
      if (isJsonType.value && canLoadJson.value) void loadFullJson();
    }
  } catch (e) {
    if (token === generation)
      error.value = resultErrorText(e, "Could not read this value.");
  } finally {
    if (token === generation) loading.value = false;
  }
}
watch(
  () => [
    props.resultId,
    props.setIndex,
    props.row,
    props.column,
    props.pending,
    props.local,
  ],
  () => {
    previous.value = [];
    page.value = null;
    fullJsonText.value = null;
    loadingJson.value = false;
    jsonError.value = "";
    mode.value = props.editable ? "edit" : "auto";
    void read(0);
  },
  { immediate: true },
);
watch(
  () => [
    props.resultId,
    props.setIndex,
    props.row,
    props.column,
    props.editable,
    props.pending,
  ],
  async () => {
    const token = ++editReadGeneration;
    dirty.value = false;
    editReady.value = false;
    mode.value = props.editable ? "edit" : "auto";
    if (!props.editable) return;
    if (props.local || props.pending !== undefined) {
      editText.value = props.pending?.text ?? "";
      editReady.value = true;
      return;
    }
    try {
      const exact = await resultApi.copyCell(
        props.resultId,
        props.setIndex,
        props.row,
        props.column,
      );
      if (token === editReadGeneration && !dirty.value) {
        editText.value = exact.isNull ? "" : copyCellText(exact);
        editReady.value = true;
      }
    } catch (e) {
      if (token === editReadGeneration)
        error.value = resultErrorText(e, "Could not read this value.");
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  generation++;
  editReadGeneration++;
  preparationGeneration++;
  jsonPreparer.cancel();
});
function next() {
  if (!page.value || loading.value) return;
  previous.value.push(page.value.offset);
  void read(page.value.nextOffset);
}
function back() {
  const offset = previous.value.pop();
  if (offset !== undefined) void read(offset);
}
async function copy() {
  if (copying.value) return;
  copying.value = true;
  const token = generation;
  error.value = "";
  copied.value = "";
  try {
    const text = dirty.value
      ? Promise.resolve(editText.value)
      : props.local || props.pending !== undefined
        ? Promise.resolve(
            page.value?.isNull ? "NULL" : (page.value?.data ?? ""),
          )
        : resultApi
            .copyCell(props.resultId, props.setIndex, props.row, props.column)
            .then((cell) => (cell.isNull ? "NULL" : copyCellText(cell)));
    await writeClipboardText(text);
    if (token === generation)
      copied.value = dirty.value
        ? "Edited value copied."
        : "Exact value copied.";
  } catch (e) {
    if (token === generation) error.value = copyErrorText(e, "value");
  } finally {
    copying.value = false;
  }
}
</script>
<template>
  <aside class="value-inspector" aria-label="Value inspector">
    <div class="inspector-heading">
      <strong>{{ name }}</strong
      ><button
        class="icon-button"
        aria-label="Close value inspector"
        @click="emit('close')"
      >
        ×
      </button>
    </div>
    <span class="inspector-type">{{ nativeType }}</span>
    <p class="inspector-meta">
      Row {{ formatCount(rowOffset + row + 1) }} ·
      {{
        page?.encoding === "hex" ? "Native binary · hexadecimal" : "Exact text"
      }}
    </p>
    <p v-if="error" class="query-error" role="alert">{{ error }}</p>
    <div
      v-if="jsonEligible || canLoadJson"
      class="inspector-view-switch"
      role="group"
      aria-label="Value view"
    >
      <button
        :aria-pressed="activeMode === 'json'"
        :disabled="loadingJson"
        @click="jsonEligible ? (mode = 'json') : loadFullJson()"
      >
        {{
          loadingJson ? "Loading JSON…" : jsonEligible ? "JSON" : "Load JSON"
        }}
      </button>
      <button
        :aria-pressed="activeMode !== 'json'"
        @click="mode = editable ? 'edit' : 'text'"
      >
        {{ editable ? "Edit" : "Text" }}
      </button>
    </div>
    <p v-if="jsonError" class="query-error" role="alert">{{ jsonError }}</p>
    <p
      v-if="jsonCandidate && page && page.totalBytes > maxJsonBytes"
      class="inspector-meta"
    >
      JSON view supports values up to 1 MiB. Use text parts for this value.
    </p>
    <p v-if="preparingJson" role="status" aria-label="JSON preparation">
      Preparing JSON…
    </p>
    <JsonValueTree
      v-if="activeMode === 'json' && jsonNodes"
      :key="`${resultId}:${setIndex}:${row}:${column}`"
      :nodes="jsonNodes"
    />
    <textarea
      ref="editInput"
      @keydown.meta.enter.prevent.stop="apply({ text: editText })"
      @keydown.ctrl.enter.prevent.stop="apply({ text: editText })"
      @keydown.esc.prevent.stop="cancel"
      v-else-if="editable"
      v-model="editText"
      @input="onEditInput"
      aria-label="Edit value"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
    />
    <pre
      v-else-if="page && !preparingJson"
      tabindex="0"
      aria-label="Exact cell value"
    ><span
      v-if="placeholder"
      class="result-value-placeholder"
      :data-value-kind="placeholder.kind"
      >{{ placeholder.label }}</span
    ><template v-else>{{ page.data }}</template></pre>
    <p v-if="loading" role="status">Loading value…</p>
    <div v-if="page && !editable && !placeholder" class="inspector-meta">
      <template v-if="fullJsonText !== null && activeMode === 'json'">
        Full JSON · {{ formatBytes(page.totalBytes) }}
      </template>
      <template v-else>
        {{ formatBytes(page.offset) }}–{{ formatBytes(page.nextOffset) }} of
        {{ formatBytes(page.totalBytes) }}
      </template>
    </div>
    <div class="inspector-actions">
      <button
        v-if="canEdit && !editable"
        class="secondary-button"
        @click="emit('edit')"
      >
        Edit
      </button>
      <button
        v-if="editable"
        class="primary-button"
        :disabled="!editReady"
        @click="apply({ text: editText })"
      >
        Apply
      </button>
      <button v-if="editable" class="secondary-button" @click="cancel">
        Cancel
      </button>
      <button v-if="editable" class="secondary-button" @click="apply(null)">
        Set NULL
      </button>
      <button
        class="secondary-button"
        v-if="showParts"
        :disabled="loading || !previous.length"
        @click="back"
      >
        Previous part
      </button>
      <button
        class="secondary-button"
        v-if="showParts"
        :disabled="loading || !page || page.nextOffset >= page.totalBytes"
        @click="next"
      >
        Next part
      </button>
      <button
        class="secondary-button"
        :disabled="loading || copying || !page"
        @click="copy"
      >
        {{ dirty ? "Copy edited value" : "Copy exact value" }}
      </button>
    </div>
    <p v-if="copied" role="status">{{ copied }}</p>
  </aside>
</template>
