<script setup lang="ts">
import {
  computed,
  watch,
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
import SqlPreview from "./SqlPreview.vue";
import { writeClipboardText } from "../platform/clipboard";
import { errorText } from "../connections/errors";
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
const designerColumns =
  useTemplateRef<InstanceType<typeof DesignerColumns>>("designerColumns");
const tableName = useTemplateRef<HTMLInputElement>("tableName");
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
const sectionOf = (field: string): Section | null => {
  const head = field.split(".")[0];
  if (head === "constraints") return "checks";
  if (head === "clickhouse") return "engine";
  return sections.value.some(([id]) => id === head) ? (head as Section) : null;
};
const counts = computed<Partial<Record<Section, number>>>(() => {
  const draft = designer.draft.value;
  const live = (items: { dropped: boolean }[]) =>
    items.filter((item) => !item.dropped).length;
  return {
    columns: live(draft.columns),
    keys: live(draft.keys),
    foreignKeys: live(draft.foreignKeys),
    checks: live(draft.checks),
    indexes: live(draft.indexes),
  };
});
/** A new table's empty name is the first thing to fill in, not yet a mistake. */
const nameTouched = ref(false);
const problems = computed(() =>
  props.mode.kind === "create" && !nameTouched.value
    ? designer.problems.value.filter((problem) => problem.field !== "name")
    : designer.problems.value,
);
const flagged = computed(
  () => new Set(problems.value.map((problem) => sectionOf(problem.field))),
);
const discardDialog = useTemplateRef<HTMLDialogElement>("discardDialog");
const keepEditing = useTemplateRef<HTMLButtonElement>("keepEditing");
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
  if (problems.value.length) return "-- Fix the problems above to see the SQL.";
  if (designer.problems.value.length)
    return "-- Enter a table name to see the SQL.";
  const sql = designer.script.value?.sql ?? "";
  return sql || "-- No changes.";
});
const dangerousApply = computed(
  () =>
    props.mode.kind === "dropColumn" ||
    (props.mode.kind === "modify" &&
      designer.script.value?.dropsColumnOrConstraint === true),
);
const lastValid = ref(""),
  previewOpen = ref(true),
  copyNotice = ref("");
watch(
  preview,
  (sql) => {
    copyNotice.value = "";
    if (!designer.problems.value.length)
      lastValid.value = designer.script.value?.sql ? sql : "";
  },
  { immediate: true },
);
const stalePreview = computed(
  () => !!lastValid.value && !!designer.problems.value.length,
);
async function copyPreview() {
  try {
    await writeClipboardText(Promise.resolve(preview.value));
    copyNotice.value = "SQL copied.";
  } catch (cause) {
    copyNotice.value = errorText(cause);
  }
}
function tabKey(event: KeyboardEvent) {
  const i = sections.value.findIndex(([id]) => section.value === id),
    n = sections.value.length;
  const target = (
    {
      Home: 0,
      End: n - 1,
      ArrowRight: (i + 1) % n,
      ArrowLeft: (i + n - 1) % n,
    } as Record<string, number>
  )[event.key];
  if (target === undefined) return;
  event.preventDefault();
  section.value = sections.value[target]![0];
  (event.currentTarget as HTMLElement)
    .querySelectorAll<HTMLButtonElement>("[role=tab]")
    [target]?.focus();
}
onMounted(async () => {
  dialog.value?.showModal();
  await designer.load();
  if (props.mode.kind !== "create" || disposed) return;
  await nextTick();
  tableName.value?.focus();
});
/** Opens the part of the form a problem belongs to and focuses its field. */
async function showProblem(field: string) {
  const target = sectionOf(field);
  if (target) section.value = target;
  await nextTick();
  const root = dialog.value;
  const [head, uid] = field.split(".");
  if (head === "columns" && uid && designerColumns.value) {
    designerColumns.value.selectColumn(Number(uid));
    await nextTick();
  }
  const element = root?.querySelector<HTMLElement>(
    `[data-field="${CSS.escape(field)}"]:not(:disabled)`,
  );
  element?.focus();
}
function requestClose() {
  if (designer.changed.value && !designer.stale.value) {
    discardDialog.value?.showModal();
    keepEditing.value?.focus();
  } else dialog.value?.close();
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
    class="modal-dialog table-designer"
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
    <div class="designer-body">
      <p v-if="designer.status.value === 'loading'" role="status">
        Reading the table…
      </p>
      <p
        v-else-if="designer.status.value === 'failed'"
        class="designer-error"
        role="alert"
      >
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
                ref="tableName"
                v-model="designer.draft.value.name"
                aria-label="Table name"
                data-field="name"
                placeholder="e.g. invoices"
                :aria-invalid="
                  problems.some((problem) => problem.field === 'name')
                "
                spellcheck="false"
                autocapitalize="off"
                autocorrect="off"
                @input="nameTouched = true"
            /></label>
            <label
              >Comment
              <input
                v-model="designer.draft.value.comment"
                aria-label="Table comment"
                placeholder="Optional"
            /></label>
            <p
              v-if="designer.draft.value.fixed"
              class="designer-fixed"
              aria-label="Fixed clause"
            >
              {{ designer.draft.value.fixed }}
            </p>
          </fieldset>
          <div
            role="tablist"
            aria-label="Table parts"
            class="designer-tabs"
            @keydown="tabKey"
          >
            <button
              v-for="[id, label] in sections"
              :key="id"
              role="tab"
              :aria-selected="section === id"
              :tabindex="section === id ? 0 : -1"
              @click="section = id"
            >
              {{ label }}
              <span v-if="counts[id]" class="designer-tab-count">{{
                counts[id]
              }}</span>
              <span
                v-if="flagged.has(id)"
                class="designer-tab-alert"
                title="Has problems"
                aria-hidden="true"
              />
            </button>
          </div>
          <fieldset
            role="tabpanel"
            class="designer-section"
            :disabled="designer.busy.value"
          >
            <DesignerColumns
              ref="designerColumns"
              v-if="section === 'columns'"
              :designer="designer"
            />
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
          <ul
            v-if="problems.length"
            aria-label="Problems"
            class="designer-problems"
          >
            <li
              v-for="problem in problems"
              :key="problem.field + problem.message"
            >
              <button class="designer-link" @click="showProblem(problem.field)">
                {{ problem.message }}
              </button>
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
          <div class="preview-controls">
            <h3 class="add-column-preview-title">SQL preview</h3>
            <button
              class="secondary-button"
              :aria-expanded="previewOpen"
              @click="previewOpen = !previewOpen"
            >
              {{ previewOpen ? "Collapse" : "Expand" }}</button
            ><button
              class="secondary-button"
              :disabled="
                !!designer.problems.value.length || !designer.script.value?.sql
              "
              @click="copyPreview"
            >
              Copy SQL</button
            ><span role="status">{{ copyNotice }}</span>
          </div>
          <p v-if="previewOpen && stalePreview">
            Showing the last valid SQL. Resolve the problems above to update it.
          </p>
          <SqlPreview
            v-if="previewOpen"
            :engine="profile.engine"
            aria-label="SQL preview"
            class="designer-preview"
            :class="{ stale: stalePreview }"
            :sql="stalePreview ? lastValid : preview"
          />
        </section>
        <p v-if="designer.applyError.value" class="designer-error" role="alert">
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
      </template>
    </div>
    <div v-if="designer.status.value === 'ready'" class="dialog-actions">
      <button @click="requestClose">Cancel</button>
      <button :disabled="!designer.canApply.value" @click="apply(false)">
        Open in Console
      </button>
      <button
        :class="dangerousApply ? 'danger-button' : 'primary-button'"
        :disabled="!designer.canApply.value"
        @click="apply(true)"
      >
        {{
          mode.kind === "dropColumn"
            ? "Drop column"
            : mode.kind === "create"
              ? "Create table"
              : "Execute"
        }}
      </button>
    </div>
    <div v-if="designer.status.value !== 'ready'" class="dialog-actions">
      <button @click="requestClose">Cancel</button>
    </div>
  </dialog>
  <dialog
    ref="discardDialog"
    role="alertdialog"
    aria-labelledby="designer-discard-title"
    aria-describedby="designer-discard-description"
    class="modal-dialog discard-dialog"
  >
    <h2 id="designer-discard-title">Discard changes?</h2>
    <p id="designer-discard-description">Discard your changes to this table?</p>
    <div class="dialog-actions">
      <button
        ref="keepEditing"
        class="secondary-button"
        autofocus
        @click="discardDialog?.close()"
      >
        Keep editing
      </button>
      <button
        class="danger-button"
        @click="
          discardDialog?.close();
          dialog?.close();
        "
      >
        Discard
      </button>
    </div>
  </dialog>
</template>
