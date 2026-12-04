<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import type { RelationInfo } from "../metadata/types";
import { formatCount } from "../formatCount";
import {
  csvImportApi,
  mappingProblem,
  suggestColumnMapping,
  type CsvImportTarget,
  type CsvPreview,
} from "../queries/csvImport";
import { errorText } from "../connections/errors";

const props = defineProps<{
  preview: CsvPreview;
  info: RelationInfo;
  target: CsvImportTarget;
}>();
const emit = defineEmits<{
  close: [];
  imported: [rows: number];
}>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const mapping = ref<(string | null)[]>(
  suggestColumnMapping(props.preview.headers, props.info.columns),
);
const writable = computed(() =>
  props.info.columns.filter(
    (column) => !column.generated && !column.identityAlways,
  ),
);
const postgres = computed(() => props.target.engine === "postgresql");
const problem = computed(() => mappingProblem(mapping.value));
const missingRequired = computed(() =>
  writable.value
    .filter(
      (column) =>
        column.notNull &&
        !column.hasDefault &&
        !mapping.value.includes(column.name),
    )
    .map((column) => column.name),
);
const submitting = ref(false);
const error = ref("");
onMounted(() => dialog.value?.showModal());
function close() {
  if (!submitting.value) dialog.value?.close();
}
async function submit() {
  if (submitting.value || problem.value) return;
  submitting.value = true;
  error.value = "";
  try {
    const result = await csvImportApi.import(
      props.target,
      props.preview,
      mapping.value,
    );
    emit("imported", result.rowsImported);
    dialog.value?.close();
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    submitting.value = false;
  }
}
</script>
<template>
  <dialog
    ref="dialog"
    class="discard-dialog csv-import-dialog"
    :aria-label="`Import CSV into ${postgres ? 'PostgreSQL' : 'ClickHouse'}`"
    @close="emit('close')"
    @cancel="submitting && $event.preventDefault()"
  >
    <h2>Import CSV</h2>
    <p class="csv-import-destination">
      Destination: <strong>{{ target.destination }}</strong>
    </p>
    <p class="csv-import-intro">
      {{ preview.name }} · {{ formatCount(preview.rows) }} data rows. Map file
      columns to table columns. Unmapped columns are skipped.
    </p>
    <div class="csv-import-table-wrap">
      <table class="csv-import-table">
        <thead>
          <tr>
            <th>CSV column</th>
            <th>Sample value</th>
            <th>Table column</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(header, index) in preview.headers" :key="index">
            <th scope="row">{{ header || `Column ${index + 1}` }}</th>
            <td class="csv-import-sample">
              {{
                preview.sample[0]
                  ? (preview.sample[0][index] ?? "NULL") || "(empty)"
                  : "—"
              }}
            </td>
            <td>
              <select
                :aria-label="`Map CSV column ${header || index + 1}`"
                :value="mapping[index] ?? ''"
                :disabled="submitting"
                @change="
                  mapping[index] =
                    ($event.target as HTMLSelectElement).value || null
                "
              >
                <option value="">Skip</option>
                <option
                  v-for="column in writable"
                  :key="column.name"
                  :value="column.name"
                  :disabled="
                    mapping.includes(column.name) &&
                    mapping[index] !== column.name
                  "
                >
                  {{ column.name }} · {{ column.dataType
                  }}{{ column.notNull ? " · NOT NULL" : "" }}
                </option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <template v-if="preview.sample.length">
      <h3 class="csv-import-preview-heading">
        Preview · first {{ preview.sample.length }} rows
      </h3>
      <div class="csv-import-table-wrap csv-import-preview-wrap">
        <table class="csv-import-table" aria-label="CSV preview">
          <thead>
            <tr>
              <th>#</th>
              <th v-for="(header, index) in preview.headers" :key="index">
                {{ header || `Column ${index + 1}` }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in preview.sample" :key="index">
              <th scope="row">{{ index + 1 }}</th>
              <td
                v-for="(value, column) in row"
                :key="column"
                class="csv-import-sample"
                :class="{ skipped: !mapping[column] }"
              >
                {{ value === null ? "NULL" : value === "" ? "(empty)" : value }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p
      v-if="postgres && missingRequired.length"
      class="csv-import-note"
      role="note"
    >
      Required columns without values: {{ missingRequired.join(", ") }}.
      PostgreSQL may reject the rows unless a trigger supplies them.
    </p>
    <p v-if="problem" class="csv-import-error" role="alert">{{ problem }}</p>
    <p v-if="error" class="csv-import-error" role="alert">
      {{ error
      }}<template v-if="postgres">
        No rows from this import were saved.</template
      >
    </p>
    <p class="csv-import-note">
      {{
        postgres
          ? "Import runs in one transaction. An error rolls back the whole file."
          : "If an import fails, ClickHouse may keep rows it already inserted."
      }}
    </p>
    <div class="dialog-actions">
      <button class="secondary-button" :disabled="submitting" @click="close">
        Cancel
      </button>
      <button
        class="primary-button"
        :disabled="!!problem || submitting || preview.rows === 0"
        @click="submit"
      >
        {{
          submitting ? "Importing…" : `Import ${formatCount(preview.rows)} rows`
        }}
      </button>
    </div>
  </dialog>
</template>
