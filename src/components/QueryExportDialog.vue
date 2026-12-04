<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import {
  exportOptionsProblem,
  type ExportFormat,
  type ExportOptions,
} from "../queries/fullExport";
const emit = defineEmits<{ close: []; export: [options: ExportOptions] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const format = ref<ExportFormat>("csv");
const namespace = ref("");
const table = ref("");
const options = computed<ExportOptions>(() => ({
  format: format.value,
  ...(format.value === "sql"
    ? { target: { namespace: namespace.value, table: table.value } }
    : {}),
}));
const problem = computed(() => exportOptionsProblem(options.value));
onMounted(() => dialog.value?.showModal());
function submit() {
  if (!problem.value) emit("export", options.value);
}
</script>
<template>
  <dialog
    ref="dialog"
    class="discard-dialog query-export-dialog"
    aria-label="Execute query and export all rows"
    @close="emit('close')"
  >
    <form @submit.prevent="submit">
      <h2>Execute query and export all rows</h2>
      <p>
        Runs this query again on a separate read-only connection. Includes all
        returned rows; temporary tables and uncommitted changes are unavailable.
      </p>
      <label for="query-export-format">Format</label>
      <select id="query-export-format" v-model="format" autofocus>
        <option value="csv">CSV</option>
        <option value="json">JSON</option>
        <option value="ndjson">NDJSON</option>
        <option value="xlsx">Excel (XLSX)</option>
        <option value="markdown">Markdown</option>
        <option value="sql">SQL INSERT</option>
      </select>
      <template v-if="format === 'sql'">
        <label
          >Target schema or database (optional)<input v-model="namespace"
        /></label>
        <label
          >Target table<input v-model="table" placeholder="table_name"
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
label {
  display: grid;
  gap: 6px;
  margin: 14px 0;
}
input,
select {
  width: 100%;
  box-sizing: border-box;
}
p {
  line-height: 1.5;
}
</style>
