<script setup lang="ts">
import { computed, ref, shallowRef, watch, onBeforeUnmount } from "vue";
import { resultApi, type ExactCellChunk } from "../queries/results";
import { copyErrorText, resultErrorText } from "../queries/resultError";
import { formatCount } from "../formatCount";
import type { CellValue } from "../queries/tableEdits";
import { parseJsonDocument } from "../queries/jsonDocument";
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
  pending?: CellValue | undefined;
}>();
const emit = defineEmits<{ close: []; apply: [value: CellValue] }>();
const page = shallowRef<ExactCellChunk | null>(null);
const editText = ref("");
const editReady = ref(false);
let editReadGeneration = 0;
let editDirty = false;
function onEditInput() {
  editDirty = true;
  editReady.value = true;
}
const loading = ref(false),
  error = ref(""),
  copied = ref("");
const copying = ref(false);
const previous = ref<number[]>([]);
const fullJsonText = ref<string | null>(null);
const loadingJson = ref(false);
const jsonError = ref("");
const mode = ref<"auto" | "json" | "text" | "edit">("auto");
const maxJsonBytes = 1024 * 1024;
const isJsonType = computed(() => /\bjsonb?\b/i.test(props.nativeType));
const jsonCandidate = computed(() => {
  const chunk = page.value;
  return Boolean(
    chunk &&
    !chunk.isNull &&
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
    !chunk.isNull &&
    chunk.encoding === "utf8" &&
    chunk.offset === 0 &&
    chunk.nextOffset === chunk.totalBytes
    ? chunk.data
    : null;
});
const jsonDocument = computed(() => {
  const source = jsonSource.value;
  if (source === null || (!isJsonType.value && !/^[\s]*[\[{]/.test(source)))
    return null;
  const document = parseJsonDocument(source);
  return document &&
    (isJsonType.value ||
      document.kind === "object" ||
      document.kind === "array")
    ? document
    : null;
});
const activeMode = computed(() => {
  if (mode.value === "json" && jsonDocument.value) return "json";
  if (mode.value === "edit" && props.editable) return "edit";
  if (mode.value === "text" && !props.editable) return "text";
  if (mode.value === "auto" && jsonDocument.value) return "json";
  return props.editable ? "edit" : "text";
});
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
    const value = await resultApi.cell(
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
  () => [props.resultId, props.setIndex, props.row, props.column],
  () => {
    previous.value = [];
    page.value = null;
    fullJsonText.value = null;
    loadingJson.value = false;
    jsonError.value = "";
    mode.value = "auto";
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
    editDirty = false;
    editReady.value = false;
    if (!props.editable) return;
    if (props.pending !== undefined) {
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
      if (token === editReadGeneration && !editDirty) {
        editText.value = exact.isNull ? "" : exact.data;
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
    // Start the clipboard operation in the click handler; WebKit keeps gesture
    // authorization while the exact Rust value resolves asynchronously.
    const exact = resultApi.copyCell(
      props.resultId,
      props.setIndex,
      props.row,
      props.column,
    );
    const text = exact.then((cell) => (cell.isNull ? "NULL" : cell.data));
    if (typeof ClipboardItem !== "undefined")
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": text.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        }),
      ]);
    else await navigator.clipboard.writeText(await text);
    if (token === generation) copied.value = "Exact value copied.";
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
      v-if="jsonDocument || canLoadJson"
      class="inspector-view-switch"
      role="group"
      aria-label="Value view"
    >
      <button
        :aria-pressed="activeMode === 'json'"
        :disabled="loadingJson"
        @click="jsonDocument ? (mode = 'json') : loadFullJson()"
      >
        {{
          loadingJson ? "Loading JSON…" : jsonDocument ? "JSON" : "Load JSON"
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
    <JsonValueTree
      v-if="activeMode === 'json' && jsonDocument"
      :key="`${resultId}:${setIndex}:${row}:${column}`"
      :document="jsonDocument"
    />
    <textarea
      v-else-if="editable"
      v-model="editText"
      @input="onEditInput"
      aria-label="Edit value"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
    />
    <pre
      v-else-if="page"
      :class="{ 'null-value': page.isNull }"
      tabindex="0"
      aria-label="Exact cell value"
      >{{
        page.isNull ? "NULL" : page.data === "" ? "(empty string)" : page.data
      }}</pre>
    <p v-if="loading" role="status">Loading value…</p>
    <div v-if="page" class="inspector-meta">
      <template v-if="fullJsonText !== null && activeMode === 'json'">
        Full JSON · {{ formatCount(page.totalBytes) }} bytes
      </template>
      <template v-else>
        Bytes {{ page.offset }}–{{ page.nextOffset }} of {{ page.totalBytes }}
      </template>
    </div>
    <div class="inspector-actions">
      <button
        v-if="editable"
        :disabled="!editReady"
        @click="emit('apply', { text: editText })"
      >
        Apply
      </button>
      <button v-if="editable" @click="emit('apply', null)">Set NULL</button>
      <button
        class="secondary-button"
        v-if="activeMode !== 'json'"
        :disabled="loading || !previous.length"
        @click="back"
      >
        Previous part
      </button>
      <button
        class="secondary-button"
        v-if="activeMode !== 'json'"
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
        Copy exact value
      </button>
    </div>
    <p v-if="copied" role="status">{{ copied }}</p>
  </aside>
</template>
