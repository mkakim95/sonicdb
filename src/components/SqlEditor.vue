<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { EditorView } from "@codemirror/view";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { SqlTab } from "../editor/workspace";
import { queryError } from "../editor/queryError";
import { executedStatement } from "../editor/executedStatement";
import {
  appearanceChange,
  sqlLanguage,
  sqlLanguageFor,
  type EditorAppearance,
} from "../editor/config";
import type { CompletionLoader } from "../metadata/useConsoleMetadata";
import SqlRelationActions from "./SqlRelationActions.vue";
import type { MetadataNode, MetadataSearchHit } from "../metadata/types";
import type { ConnectionProfile } from "../connections/types";
import type { Engine } from "../connections/types";
import type { EditorError } from "../queries/errors";
const props = defineProps<{
  tab: SqlTab;
  busy: boolean;
  profile?: ConnectionProfile;
  database?: string;
  error?: EditorError | null;
  /** The dialect the tab speaks: its connection's, or PostgreSQL's without one. */
  engine?: Engine;
  /** Reads the tables and views of the database the tab runs in. */
  completion?: CompletionLoader | null;
  /** Theme, font size and wrapping, the same for every tab. */
  appearance: EditorAppearance;
}>();
const emit = defineEmits<{
  change: [state: EditorState];
  scroll: [snapshot: SqlTab["scroll"]];
  ready: [];
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
  reveal: [request: { profileId: string; hit: MetadataSearchHit }];
}>();
const host = useTemplateRef<HTMLDivElement>("host");
let view: EditorView | undefined;
const actions =
  useTemplateRef<InstanceType<typeof SqlRelationActions>>("actions");
const getView = () => view;

onMounted(() => {
  view = new EditorView({
    state: props.tab.state,
    parent: host.value!,
    dispatchTransactions(transactions, editor) {
      if (transactions.some((t) => t.docChanged || t.selection))
        actions.value?.close();
      editor.update(transactions);
      emit("change", editor.state);
    },
  });
  applyError();
  applyCompletion();
  applyAppearance();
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
    // may have changed, or been read, while another tab was in front. Its
    // look is the same: a state saved before a setting changed still carries
    // the old one until it is shown again.
    applyCompletion();
    applyAppearance();
    if (id === previousId) return;
    if (!props.busy) highlightExecution(0, 0);
    if (tab.scroll) view.dispatch({ effects: tab.scroll });
    else view.scrollDOM.scrollTop = view.scrollDOM.scrollLeft = 0;
    applyError();
    view.focus();
  },
);
watch(() => props.error, applyError);
watch(() => [props.engine, props.completion], applyCompletion);
watch(() => ({ ...props.appearance }), applyAppearance);
/** A setting reconfigures the open view; it never makes a new state. */
function applyAppearance() {
  if (!view) return;
  const change = appearanceChange(view.state, props.appearance);
  if (!change) return;
  view.dispatch(change);
  // Size and wrapping move every line; measure before the next paint.
  view.requestMeasure();
}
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
  const key = `${props.tab.id}:${props.error?.from}:${props.error?.to}:${props.error?.message}`;
  if (!view || key === displayedError) return;
  displayedError = key;
  view.dispatch({ effects: queryError.of(props.error ?? null) });
}
function revealError(error: EditorError) {
  if (!view) return;
  view.dispatch({
    selection: { anchor: error.from, head: error.to },
    effects: EditorView.scrollIntoView(error.from, { y: "center" }),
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
<template>
  <div
    ref="host"
    class="sql-editor-host"
    @keydown.capture="actions?.keydown($event)"
    @contextmenu="actions?.contextmenu($event)"
    @scroll.capture="actions?.close()"
  />
  <SqlRelationActions
    ref="actions"
    :get-view="getView"
    :tab-id="tab.id"
    :profile="profile"
    :database="database ?? ''"
    :completion="completion"
    @open="emit('open', $event)"
    @reveal="emit('reveal', $event)"
  />
</template>
<style scoped>
.sql-editor-host {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
</style>
