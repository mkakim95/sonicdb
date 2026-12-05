<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import {
  exportOptionsProblem,
  type ExportFormat,
  type ExportOptions,
} from "../queries/fullExport";
const props = defineProps<{
  target: string;
  sql: string;
  routeProblem: string;
}>();
const setting = "sonicdb.export-options.v1";
function restored(): Partial<ExportOptions> {
  try {
    const value = JSON.parse(localStorage.getItem(setting) ?? "null");
    if (
      !value ||
      !["csv", "json", "ndjson", "xlsx", "markdown", "sql"].includes(
        value.format,
      )
    )
      return {};
    if (
      value.format === "sql" &&
      (typeof value.target?.table !== "string" ||
        typeof (value.target?.namespace ?? "") !== "string" ||
        exportOptionsProblem(value))
    )
      return {};
    return value;
  } catch {
    return {};
  }
}
const last = restored();
const emit = defineEmits<{ close: []; export: [options: ExportOptions] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const format = ref<ExportFormat>(last.format ?? "csv");
const namespace = ref(last.target?.namespace ?? "");
const table = ref(last.target?.table ?? "");
const options = computed<ExportOptions>(() => ({
  format: format.value,
  ...(format.value === "sql"
    ? { target: { namespace: namespace.value, table: table.value } }
    : {}),
}));
const problem = computed(
  () => props.routeProblem || exportOptionsProblem(options.value),
);
onMounted(() => dialog.value?.showModal());
function submit() {
  if (problem.value) return;
  try {
    localStorage.setItem(setting, JSON.stringify(options.value));
  } catch {
    /* Export still works without local storage. */
  }
  emit("export", options.value);
}
</script>
<template>
  <dialog
    ref="dialog"
    class="modal-dialog query-export-dialog"
    aria-label="Execute query and export all rows"
    @close="emit('close')"
  >
    <form @submit.prevent="submit">
      <h2>Execute query and export all rows</h2>
      <p>
        Runs this query again on a separate read-only connection. Includes all
        returned rows; temporary tables and uncommitted changes are unavailable.
      </p>
      <p>
        <strong>{{ target }}</strong>
      </p>
      <pre class="history-sql clamped">{{ sql.slice(0, 500) }}</pre>
      <label for="query-export-format">Format</label>
      <select
        id="query-export-format"
        class="form-control"
        v-model="format"
        autofocus
      >
        <option value="csv">CSV</option>
        <option value="json">JSON</option>
        <option value="ndjson">NDJSON</option>
        <option value="xlsx">Excel (XLSX)</option>
        <option value="markdown">Markdown</option>
        <option value="sql">SQL INSERT</option>
      </select>
      <template v-if="format === 'sql'">
        <label
          >Target schema or database (optional)<input
            class="form-control"
            v-model="namespace"
        /></label>
        <label
          >Target table<input
            class="form-control"
            v-model="table"
            placeholder="table_name"
        /></label>
        <p>
          Enter literal names without SQL quotes. The file uses the source
          database dialect and does not create the target table.
        </p>
      </template>
      <p v-if="format === 'xlsx'">
        Large results continue on new sheets. Long numbers and exact decimals
        are stored as text. NULL cells are blank. Values beyond Excel's cell or
        column limits stop the export.
      </p>
      <p v-if="format === 'markdown'">
        NULL is shown as NULL; line breaks appear as &lt;br&gt;.
      </p>
      <p v-if="format === 'json' || format === 'ndjson'">
        {{
          format === "json"
            ? "Writes an array of row objects."
            : "Writes one row object per line."
        }}
        Values are written as strings to preserve precision. Database NULLs are
        written as JSON null. Repeated or blank column names get unique keys.
      </p>
      <p v-if="problem" role="status">{{ problem }}</p>
      <div class="dialog-actions">
        <button type="button" class="secondary-button" @click="dialog?.close()">
          Cancel</button
        ><button class="primary-button" type="submit" :disabled="!!problem">
          Choose file…
        </button>
      </div>
    </form>
  </dialog>
</template>
<style scoped>
.query-export-dialog {
  width: min(480px, calc(var(--ui-viewport-width) - 40px));
}
form,
label {
  display: grid;
  gap: 6px;
}
form {
  gap: 10px;
}
form > h2,
form > .history-sql {
  margin: 0;
}
p {
  line-height: 1.5;
}
</style>
