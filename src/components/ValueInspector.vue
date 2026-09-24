<script setup lang="ts">
import { ref, shallowRef, watch, onBeforeUnmount } from "vue";
import { resultApi, type ExactCellChunk } from "../queries/results";
import { copyErrorText, resultErrorText } from "../queries/resultError";
import { formatCount } from "../formatCount";
const props = defineProps<{
  resultId: string;
  setIndex: number;
  row: number;
  rowOffset: number;
  column: number;
  name: string;
  nativeType: string;
}>();
const emit = defineEmits<{ close: [] }>();
const page = shallowRef<ExactCellChunk | null>(null);
const loading = ref(false),
  error = ref(""),
  copied = ref("");
const copying = ref(false);
const previous = ref<number[]>([]);
let generation = 0;
async function read(offset: number) {
  const token = ++generation;
  loading.value = true;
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
    if (token === generation) page.value = value;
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
    void read(0);
  },
  { immediate: true },
);
onBeforeUnmount(() => generation++);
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
    <pre
      v-if="page"
      :class="{ 'null-value': page.isNull }"
      tabindex="0"
      aria-label="Exact cell value"
      >{{
        page.isNull ? "NULL" : page.data === "" ? "(empty string)" : page.data
      }}</pre>
    <p v-if="loading" role="status">Loading value…</p>
    <div v-if="page" class="inspector-meta">
      Bytes {{ page.offset }}–{{ page.nextOffset }} of {{ page.totalBytes }}
    </div>
    <div class="inspector-actions">
      <button
        class="secondary-button"
        :disabled="loading || !previous.length"
        @click="back"
      >
        Previous part
      </button>
      <button
        class="secondary-button"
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
