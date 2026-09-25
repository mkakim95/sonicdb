<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { EditorView } from "@codemirror/view";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { SqlTab } from "../editor/workspace";
import { queryError } from "../editor/queryError";
import { executedStatement } from "../editor/executedStatement";
import { sqlLanguage, sqlLanguageFor } from "../editor/config";
import type { CompletionLoader } from "../metadata/useConsoleMetadata";
import type { Engine } from "../connections/types";
import type { ErrorRange } from "../queries/errors";
const props = defineProps<{
  tab: SqlTab;
  error?: ErrorRange | null;
  /** The dialect the tab speaks: its connection's, or PostgreSQL's without one. */
  engine?: Engine;
  /** Reads the tables and views of the database the tab runs in. */
  completion?: CompletionLoader | null;
}>();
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
  applyCompletion();
  view.focus();
  emit("ready");
});

watch(
  () => [props.tab.id, props.tab.state] as const,
  ([id], [previousId]) => {
    if (!view) return;
    const tab = props.tab;
    if (view.state === tab.state) return;
    view.setState(tab.state);
    // A tab keeps the hints it was last shown with; the database behind it
    // may have changed, or been read, while another tab was in front.
    applyCompletion();
    if (id === previousId) return;
    if (tab.scroll) view.dispatch({ effects: tab.scroll });
    else view.scrollDOM.scrollTop = view.scrollDOM.scrollLeft = 0;
    applyError();
    view.focus();
  },
);
watch(() => props.error, applyError);
watch(() => [props.engine, props.completion], applyCompletion);
/**
 * The dialect and where hints come from are part of the tab's own state, so
 * they are installed by a transaction on it — one that changes no text and
 * records no undo step. Nothing is read until the editor first completes.
 */
function applyCompletion() {
  if (!view) return;
  const language = sqlLanguageFor(
    props.engine ?? "postgresql",
    props.completion ?? null,
  );
  if (sqlLanguage.get(view.state) === language) return;
  view.dispatch({ effects: sqlLanguage.reconfigure(language) });
}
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
function highlightExecution(from: number, to: number) {
  view?.dispatch({ effects: executedStatement.of({ from, to }) });
}
defineExpose({
  revealError,
  captureScroll,
  highlightExecution,
  focus: () => view?.focus(),
  /** An edit made by a command, such as formatting, which ⌘Z undoes. */
  dispatch: (spec: TransactionSpec) => {
    view?.dispatch(spec);
    view?.focus();
  },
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
