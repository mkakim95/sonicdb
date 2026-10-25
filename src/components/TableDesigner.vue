<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useTemplateRef,
} from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { StaleGuard } from "../metadata/objectActions";
import {
  useTableDesigner,
  type DesignerApi,
  type DesignerHandoff,
  type DesignerMode,
} from "../designer/useTableDesigner";
import DesignerColumns from "./DesignerColumns.vue";
import DesignerConstraints from "./DesignerConstraints.vue";
import DesignerIndexes from "./DesignerIndexes.vue";
import DesignerClickHouse from "./DesignerClickHouse.vue";
import EditColumnForm from "./EditColumnForm.vue";
import ColumnDropImpact from "./ColumnDropImpact.vue";
import DropColumnForm from "./DropColumnForm.vue";
import AddColumnForm from "./AddColumnForm.vue";

const props = defineProps<{
  api: DesignerApi;
  profile: ConnectionProfile;
  mode: DesignerMode;
  guard: StaleGuard;
}>();
const emit = defineEmits<{ close: []; handoff: [request: DesignerHandoff] }>();
const designer = useTableDesigner(
  props.api,
  props.profile,
  props.mode,
  props.guard,
);
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
type Section =
  "columns" | "keys" | "foreignKeys" | "checks" | "indexes" | "engine";
const sections = computed<[Section, string][]>(() =>
  props.profile.engine === "clickhouse"
    ? [
        ["columns", "Columns"],
        ["indexes", "Indexes"],
        ["engine", "Engine"],
      ]
    : [
        ["columns", "Columns"],
        ["keys", "Keys"],
        ["foreignKeys", "Foreign Keys"],
        ["checks", "Checks"],
        ["indexes", "Indexes"],
      ],
);
const section = ref<Section>("columns");
const confirmingClose = ref(false);
let handoffClose = false;
let executionPending = false;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
const heading = computed(() =>
  props.mode.kind === "create"
    ? `New table in ${props.mode.namespace}`
    : props.mode.kind === "addIndex"
      ? `Add index to ${props.mode.name}`
      : props.mode.kind === "addColumn"
        ? `Add column to ${props.mode.name}`
        : props.mode.kind === "dropColumn"
          ? `Drop column ${props.mode.column} from ${props.mode.name}`
          : props.mode.kind === "editColumn"
            ? `Edit column ${props.mode.column} in ${props.mode.name}`
            : `Modify table ${props.mode.name}`,
);
const preview = computed(() => {
  if (designer.problems.value.length)
    return "-- Fix the problems above to see the SQL.";
  const sql = designer.script.value?.sql ?? "";
  return sql || "-- No changes.";
});
onMounted(() => {
  dialog.value?.showModal();
  void designer.load();
});
function requestClose() {
  if (designer.changed.value && !designer.stale.value)
    confirmingClose.value = true;
  else dialog.value?.close();
}
async function apply(run: boolean) {
  const handoff = await designer.prepare(run);
  if (!handoff) return;
  if (run) {
    executionPending = true;
    handoffClose = true;
    handoff.onExecuted = async (error) => {
      if (disposed || !executionPending) return;
      executionPending = false;
      if (error === null) {
        emit("close");
        return;
      }
      await designer.recoverExecution(error);
      await nextTick();
      if (!disposed) dialog.value?.showModal();
    };
  }
  dialog.value?.close();
  emit("handoff", handoff);
}
function closed() {
  if (handoffClose) handoffClose = false;
  else emit("close");
}
</script>

<template>
  <dialog
    ref="dialog"
    class="table-designer"
    :class="{
      'add-column-dialog':
        mode.kind === 'addIndex' ||
        mode.kind === 'addColumn' ||
        mode.kind === 'editColumn' ||
        mode.kind === 'dropColumn',
    }"
    :aria-label="heading"
    @close="closed"
    @cancel.prevent="requestClose"
  >
    <header class="designer-header">
      <h2>{{ heading }}</h2>
      <p class="designer-target">
        {{ profile.name }} · {{ mode.database }} · {{ mode.namespace }}
      </p>
    </header>
    <p v-if="designer.status.value === 'loading'" role="status">
      Reading the table…
    </p>
    <p v-else-if="designer.status.value === 'failed'" role="alert">
      {{ designer.loadError.value }}
      <button @click="designer.load()">Try again</button>
    </p>
    <template v-else>
      <DesignerIndexes
        v-if="mode.kind === 'addIndex'"
        :designer="designer"
        :only-uid="designer.indexTarget.value"
      />
      <AddColumnForm
        v-else-if="mode.kind === 'addColumn'"
        :designer="designer"
      />
      <DropColumnForm
        v-else-if="mode.kind === 'dropColumn'"
        :designer="designer"
        :name="mode.column"
      />
      <EditColumnForm
        v-else-if="mode.kind === 'editColumn'"
        :designer="designer"
        :name="mode.column"
      />
      <template v-else>
        <fieldset class="designer-table" :disabled="designer.busy.value">
          <label
            >Name
            <input
              v-model="designer.draft.value.name"
              aria-label="Table name"
              spellcheck="false"
              autocapitalize="off"
              autocorrect="off"
          /></label>
          <label
            >Comment
            <input
              v-model="designer.draft.value.comment"
              aria-label="Table comment"
          /></label>
          <p
            v-if="designer.draft.value.fixed"
            class="designer-fixed"
            aria-label="Fixed clause"
          >
            {{ designer.draft.value.fixed }}
          </p>
        </fieldset>
        <div role="tablist" aria-label="Table parts" class="designer-tabs">
          <button
            v-for="[id, label] in sections"
            :key="id"
            role="tab"
            :aria-selected="section === id"
            @click="section = id"
          >
            {{ label }}
          </button>
        </div>
        <fieldset
          role="tabpanel"
          class="designer-section"
          :disabled="designer.busy.value"
        >
          <DesignerColumns v-if="section === 'columns'" :designer="designer" />
          <DesignerConstraints
            v-else-if="
              section === 'keys' ||
              section === 'foreignKeys' ||
              section === 'checks'
            "
            :designer="designer"
            :api="api"
            :profile="profile"
            :part="section as 'keys' | 'foreignKeys' | 'checks'"
          />
          <DesignerIndexes
            v-else-if="section === 'indexes'"
            :designer="designer"
          />
          <DesignerClickHouse
            v-else-if="section === 'engine'"
            :designer="designer"
          />
        </fieldset>
      </template>
      <ColumnDropImpact :designer="designer" />
      <section class="designer-output">
        <h3
          v-if="
            mode.kind === 'addIndex' ||
            mode.kind === 'addColumn' ||
            mode.kind === 'editColumn' ||
            mode.kind === 'dropColumn'
          "
          class="add-column-preview-title"
        >
          SQL preview
        </h3>
        <ul
          v-if="designer.problems.value.length"
          aria-label="Problems"
          class="designer-problems"
        >
          <li
            v-for="problem in designer.problems.value"
            :key="problem.field + problem.message"
          >
            {{ problem.message }}
          </li>
        </ul>
        <ul
          v-if="designer.script.value?.warnings.length"
          aria-label="Warnings"
          class="designer-warnings"
        >
          <li
            v-for="warning in designer.script.value.warnings"
            :key="warning.message"
          >
            {{ warning.message }}
          </li>
        </ul>
        <pre aria-label="SQL preview" class="designer-preview">{{
          preview
        }}</pre>
      </section>
      <p v-if="designer.applyError.value" role="alert">
        {{ designer.applyError.value }}
        <button v-if="designer.stale.value" @click="designer.load()">
          Reload
        </button>
      </p>
      <ul
        v-if="designer.recovery.value.length"
        aria-label="Execution recovery"
        role="status"
      >
        <li v-for="message in designer.recovery.value" :key="message">
          {{ message }}
        </li>
      </ul>
      <div v-if="designer.recoveryConflicts.value.length" role="alert">
        <p v-for="message in designer.recoveryConflicts.value" :key="message">
          {{ message }}
        </p>
        <button @click="designer.recoverExecution(designer.applyError.value)">
          Refresh remaining changes
        </button>
      </div>
      <div class="dialog-actions">
        <button @click="requestClose">Cancel</button>
        <button :disabled="!designer.canApply.value" @click="apply(false)">
          Open in Console
        </button>
        <button
          class="primary"
          :disabled="!designer.canApply.value"
          @click="apply(true)"
        >
          {{ mode.kind === "dropColumn" ? "Drop column" : "Execute" }}
        </button>
      </div>
    </template>
    <div v-if="designer.status.value !== 'ready'" class="dialog-actions">
      <button @click="requestClose">Cancel</button>
    </div>
    <div
      v-if="confirmingClose"
      role="alertdialog"
      aria-label="Discard changes?"
      class="designer-discard"
    >
      <p>Discard your changes to this table?</p>
      <button @click="dialog?.close()">Discard</button>
      <button autofocus @click="confirmingClose = false">Keep editing</button>
    </div>
  </dialog>
</template>
