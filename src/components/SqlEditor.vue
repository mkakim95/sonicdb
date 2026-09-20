<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import type { SqlTab } from "../editor/workspace";
import { queryError } from "../editor/queryError";
import type { ErrorRange } from "../queries/errors";
const props = defineProps<{ tab: SqlTab; error?: ErrorRange | null }>();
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
  applyError();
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
    applyError();
    view.focus();
  },
);
watch(() => props.error, applyError);
let displayedError = "";
function applyError() {
  const key = `${props.tab.id}:${props.error?.from}:${props.error?.to}`;
  if (!view || key === displayedError) return;
  displayedError = key;
  view.dispatch({ effects: queryError.of(props.error ?? null) });
}
function revealError() {
  if (!view || !props.error) return;
  view.dispatch({
    selection: { anchor: props.error.from, head: props.error.to },
    effects: EditorView.scrollIntoView(props.error.from, { y: "center" }),
  });
  view.focus();
}
function captureScroll() {
  if (view) emit("scroll", view.scrollSnapshot());
}
/**
 * Replace the whole document, for the pager, which owns the statement of a tab
 * opened from the tree. It goes through a transaction rather than a new state,
 * so the change reaches the workspace the same way a keystroke does and stays
 * on the undo stack.
 */
function setText(text: string) {
  if (!view || view.state.doc.toString() === text) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: text.length },
  });
}
defineExpose({
  revealError,
  captureScroll,
  setText,
  focus: () => view?.focus(),
});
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
