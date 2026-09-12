<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import type { SqlTab } from "../editor/workspace";
const props = defineProps<{ tab: SqlTab }>();
const emit = defineEmits<{
  change: [state: EditorState];
  scroll: [snapshot: SqlTab["scroll"]];
  ready: [];
}>();
const host = useTemplateRef<HTMLDivElement>("host");
let view: EditorView | undefined;

onMounted(() => {
  view = new EditorView({
    state: props.tab.state,
    parent: host.value!,
    dispatchTransactions(transactions, editor) {
      editor.update(transactions);
      emit("change", editor.state);
    },
  });
  view.focus();
  emit("ready");
});

watch(
  () => props.tab.id,
  () => {
    if (!view) return;
    const tab = props.tab;
    view.setState(tab.state);
    if (tab.scroll) view.dispatch({ effects: tab.scroll });
    else view.scrollDOM.scrollTop = view.scrollDOM.scrollLeft = 0;
    view.focus();
  },
);
function captureScroll() {
  if (view) emit("scroll", view.scrollSnapshot());
}
defineExpose({ captureScroll, focus: () => view?.focus() });
onBeforeUnmount(() => {
  view?.destroy();
  view = undefined;
});
</script>
<template><div ref="host" class="sql-editor-host" /></template>
<style scoped>
.sql-editor-host {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
</style>
