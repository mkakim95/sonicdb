<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, useTemplateRef } from "vue";
import SqlPreview from "./SqlPreview.vue";
import { errorText } from "../connections/errors";
import type { Engine } from "../connections/types";
const props = defineProps<{
  sql: string;
  full?: () => Promise<string>;
  engine?: Engine;
  expandLabel?: string;
}>();
const expanded = ref(false),
  content = ref(""),
  error = ref(""),
  loading = ref(false);
const preview = useTemplateRef<InstanceType<typeof SqlPreview>>("preview");
const clipped = ref(false);
let observer: ResizeObserver | undefined;
function measure() {
  const el = preview.value?.$el as HTMLElement | undefined;
  if (el && !expanded.value)
    clipped.value = el.scrollHeight > el.clientHeight + 1;
}
onMounted(() => {
  observer = new ResizeObserver(measure);
  if (preview.value) observer.observe(preview.value.$el);
  measure();
});
onBeforeUnmount(() => {
  observer?.disconnect();
  generation++;
});
watch(() => [props.sql, expanded.value], measure, { flush: "post" });
let generation = 0;
watch(
  () => props.sql,
  () => {
    generation++;
    expanded.value = false;
    loading.value = false;
    content.value = "";
    error.value = "";
  },
);
async function toggle() {
  if (expanded.value) {
    expanded.value = false;
    return;
  }
  const token = ++generation;
  error.value = "";
  if (props.full && !content.value) {
    loading.value = true;
    try {
      const sql = await props.full();
      if (token !== generation) return;
      content.value = sql;
    } catch (cause) {
      if (token === generation) error.value = errorText(cause);
      return;
    } finally {
      if (token === generation) loading.value = false;
    }
  }
  expanded.value = true;
}
</script>
<template>
  <SqlPreview
    ref="preview"
    :sql="expanded && content ? content : sql"
    :engine="engine"
    class="history-sql"
    :class="{ clamped: !expanded }"
  /><button
    v-if="full || clipped || expanded"
    class="secondary-button expand-sql"
    :aria-expanded="expanded"
    :disabled="loading"
    @click="toggle"
  >
    {{
      loading
        ? "Loading…"
        : expanded
          ? "Collapse SQL"
          : (expandLabel ?? "Expand full SQL")
    }}
  </button>
  <p v-if="error" role="alert">{{ error }}</p>
</template>
