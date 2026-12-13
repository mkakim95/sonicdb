<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { Diagram, DiagramTable } from "../diagram/model";
import { metadataApi, onMetadataInvalidated } from "../metadata/api";
import { objectProfileTarget } from "../metadata/objectActions";
import { parseRelationId } from "../metadata/tableData";
import { MAX_CHILDREN } from "../metadata/types";
import { useModalDialog } from "../platform/useModalDialog";
import {
  edgesFor,
  edgeIdentity,
  joinScript,
  type JoinEdge,
} from "../queries/joinSql";

const props = defineProps<{
  profile: ConnectionProfile;
  root: string;
  graph?: Diagram;
}>();
const emit = defineEmits<{ draft: [sql: string]; cancel: [] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const profile = props.profile;
const route = objectProfileTarget(profile);
const root = props.root;
const database = parseRelationId(root)?.database;
const choices = shallowRef<JoinEdge[]>(props.graph?.relationships ?? []);
const ids = ref<string[]>([]);
const selected = computed(() =>
  choices.value.filter((edge) => ids.value.includes(edge.id)),
);
const preview = ref("");
const error = ref("");
const loading = ref(false);
const submitting = ref(false);
let generation = 0;
let disposed = false;
let unlisten: (() => void) | undefined;
function current(attempt: number) {
  return (
    !disposed &&
    generation === attempt &&
    props.root === root &&
    props.profile.id === profile.id &&
    objectProfileTarget(props.profile) === route
  );
}
function cancel() {
  generation++;
  modal.close();
  emit("cancel");
}
watch(
  [
    () => props.root,
    () => props.graph,
    () => objectProfileTarget(props.profile),
  ],
  cancel,
);
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  unlisten?.();
  modal.close();
});
function label(id: string) {
  const ref = parseRelationId(id);
  return ref ? ref.namespace + "." + ref.relation : "Unavailable table";
}
async function read(id: string) {
  const ref = parseRelationId(id);
  if (!database || !ref || ref.database !== database)
    throw new Error("Choose tables in the same database.");
  const info = await metadataApi.relation(profile.id, id, true);
  if (
    info.view ||
    (profile.engine === "redshift" && info.columns.length > MAX_CHILDREN)
  )
    throw new Error("Complete table information is unavailable.");
  const table: DiagramTable = {
    id,
    name: ref.relation,
    namespace: ref.namespace,
    keys: info.keys,
    unavailable: false,
    external: false,
    columns: info.columns.map((c) => ({
      name: c.name,
      type: c.dataType,
      keys: [],
    })),
  };
  const edges = edgesFor(
    database,
    { name: table.name, namespace: table.namespace, kind: "table" },
    info,
  );
  return { table, edges };
}
onMounted(async () => {
  modal.open();
  void onMetadataInvalidated((id) => {
    if (!disposed && id === profile.id) cancel();
  })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    })
    .catch(() => {});
  if (props.graph) return;
  const attempt = ++generation;
  loading.value = true;
  try {
    const { edges } = await read(root);
    if (current(attempt)) choices.value = edges;
  } catch {
    if (current(attempt))
      error.value =
        "Could not load declared relationships. Refresh the connection and try again.";
  } finally {
    if (current(attempt)) loading.value = false;
  }
});

const invalid =
  "Choose a connected set with one relationship per added table and complete, readable columns. The SQL must fit within 1 MiB.";
watch(ids, () => void prepare(false), { flush: "sync" });
async function prepare(submit: boolean) {
  const attempt = ++generation;
  const edges = selected.value;
  const previous = preview.value;
  preview.value = "";
  error.value = "";
  loading.value = false;
  if (!edges.length) return;
  if (
    edges.length !== ids.value.length ||
    new Set(edges.map((e) => e.id)).size !== edges.length
  ) {
    error.value = invalid;
    return;
  }
  const endpoints = new Set([
    root,
    ...edges.flatMap((e) => [e.source, e.target]),
  ]);
  if (endpoints.size > 16) {
    error.value = "Choose at most 16 tables.";
    return;
  }
  if (
    props.graph &&
    !joinScript(profile.engine, root, props.graph.tables, edges)
  ) {
    error.value = invalid;
    return;
  }
  loading.value = true;
  submitting.value = submit;
  try {
    const tables: DiagramTable[] = [];
    const declared = new Set<string>();
    for (const id of endpoints) {
      const fresh = await read(id);
      if (!current(attempt)) return;
      tables.push(fresh.table);
      for (const fk of fresh.edges)
        if (fk.source === id) declared.add(edgeIdentity(fk));
    }
    if (edges.some((edge) => !declared.has(edgeIdentity(edge))))
      throw new Error(
        "A relationship changed or is no longer readable. Refresh and select it again.",
      );
    const sql = joinScript(profile.engine, root, tables, edges);
    if (!sql) throw new Error(invalid);
    if (submit && previous === sql) {
      modal.close();
      emit("draft", sql);
      return;
    }
    preview.value = sql;
    if (submit)
      error.value = "Columns changed. Review the new preview before opening.";
  } catch (cause) {
    if (current(attempt))
      error.value =
        cause instanceof Error
          ? cause.message
          : "Could not verify all tables. Check access and refresh the connection.";
  } finally {
    if (current(attempt)) {
      loading.value = false;
      submitting.value = false;
    }
  }
}
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog join-builder"
    aria-label="Generate JOIN"
    @cancel.prevent="cancel"
    @click="modal.onBackdrop($event, cancel)"
  >
    <h2>Generate JOIN</h2>
    <p>
      Start from <strong>{{ label(root) }}</strong> and select declared
      relationships.
    </p>
    <p v-if="profile.engine === 'redshift'">
      Redshift constraints are informational and are not enforced.
    </p>
    <fieldset v-if="choices.length" :disabled="submitting">
      <legend>Relationships</legend>
      <label v-for="edge in choices" :key="edge.id">
        <input type="checkbox" v-model="ids" :value="edge.id" />
        <span
          ><strong>{{ edge.name }}</strong
          ><small>{{ label(edge.source) }} → {{ label(edge.target) }}</small>
          <small>{{
            edge.pairs.map((p) => p.source + " → " + p.target).join(", ")
          }}</small></span
        >
      </label>
    </fieldset>
    <div role="status">
      <span v-if="loading">Checking table metadata…</span>
      <span v-else-if="error">{{ error }}</span>
      <span v-else-if="!choices.length"
        >No declared relationships are available.</span
      >
      <span v-else-if="!preview"
        >Select at least one relationship to preview the SQL.</span
      >
    </div>
    <textarea
      v-if="preview"
      aria-label="SQL preview"
      :value="preview"
      readonly
      rows="7"
      spellcheck="false"
    />
    <div class="dialog-actions">
      <button class="secondary-button" @click="cancel">Cancel</button>
      <button
        class="primary-button"
        :disabled="!preview || loading"
        @click="prepare(true)"
      >
        Open in SQL console
      </button>
    </div>
  </dialog>
</template>
<style scoped>
.join-builder {
  width: 680px;
  overflow-wrap: anywhere;
}
p,
[role="status"] {
  margin: 10px 0;
  color: var(--secondary);
}
fieldset {
  border: 1px solid var(--border);
  border-radius: 6px;
  min-width: 0;
  max-height: 30vh;
  overflow: auto;
}
label {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 7px;
  cursor: pointer;
}
label:has(input:checked) {
  background: var(--accent-soft);
}
small {
  display: block;
  color: var(--secondary);
  margin-top: 3px;
}
textarea {
  width: 100%;
  padding: 10px;
  background: var(--editor);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  font: 12px/1.5 monospace;
  resize: vertical;
}
</style>
