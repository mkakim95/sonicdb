<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { EditorView } from "@codemirror/view";
import type { Workspace } from "../editor/workspace";
const props = defineProps<{ workspace: Workspace; activeId: string }>();
const emit = defineEmits<{ change: []; ready: [] }>();
const host = useTemplateRef<HTMLDivElement>("host");
let view: EditorView | undefined;

onMounted(() => {
  view = new EditorView({
    state: props.workspace.active.state,
    parent: host.value!,
    dispatchTransactions(transactions, editor) {
      editor.update(transactions);
      props.workspace.update(editor.state);
      emit("change");
    },
  });
  view.focus();
  emit("ready");
});

watch(
  () => props.activeId,
  () => {
    if (!view) return;
    const tab = props.workspace.active;
    view.setState(tab.state);
    if (tab.scroll) view.dispatch({ effects: tab.scroll });
    else view.scrollDOM.scrollTop = view.scrollDOM.scrollLeft = 0;
    view.focus();
  },
);
function captureScroll() {
  if (view) props.workspace.active.scroll = view.scrollSnapshot();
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
