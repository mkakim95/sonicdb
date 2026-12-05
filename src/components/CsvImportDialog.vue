<script setup lang="ts">
import {
  computed,
  onMounted,
  onBeforeUnmount,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import type { RelationInfo } from "../metadata/types";
import { formatCount } from "../formatCount";
import {
  csvImportApi,
  csvProgressLabel,
  defaultCsvOptions,
  mappingProblem,
  type CsvOptions,
  type CsvImportProgress,
  type CsvSource,
  suggestColumnMapping,
  type CsvImportTarget,
  type CsvPreview,
} from "../queries/csvImport";
import { errorText } from "../connections/errors";

const props = defineProps<{
  source: CsvSource;
  info: RelationInfo;
  target: CsvImportTarget;
}>();
const emit = defineEmits<{
  close: [];
  imported: [rows: number];
}>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const options = ref<CsvOptions>({ ...defaultCsvOptions });
const preview = ref<CsvPreview | null>(null);
const mapping = ref<(string | null)[]>([]);
const activeMapping = ref<number | null>(null);
const inspecting = ref(false);
const submitting = ref(false);
const cancelling = ref(false);
const error = ref("");
const progress = ref<CsvImportProgress>({
  stage: "preparing",
  rows: 0,
  bytes: 0,
});
let latest = 0;
let disposed = false;
let poll: ReturnType<typeof setTimeout> | undefined;
let lastHeaders: string[] | undefined;
let lastHasHeader: boolean | undefined;
watch(
  () => ({ ...options.value }),
  (dialect, _, onCleanup) => {
    const revision = ++latest;
    activeMapping.value = null;
    preview.value = null;
    inspecting.value = true;
    error.value = "";
    const timer = setTimeout(
      async () => {
        try {
          const next = await csvImportApi.preview(props.source.id, dialect);
          if (disposed || revision !== latest) return;
          if (
            lastHasHeader !== dialect.hasHeader ||
            !lastHeaders ||
            lastHeaders.length !== next.headers.length ||
            lastHeaders.some((h, i) => h !== next.headers[i])
          ) {
            mapping.value = dialect.hasHeader
              ? suggestColumnMapping(next.headers, props.info.columns)
              : next.headers.map(() => null);
          }
          lastHeaders = next.headers;
          lastHasHeader = dialect.hasHeader;
          preview.value = next;
        } catch (cause) {
          if (!disposed && revision === latest) error.value = errorText(cause);
        } finally {
          if (!disposed && revision === latest) inspecting.value = false;
        }
      },
      revision === 1 ? 0 : 160,
    );
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true, flush: "sync" },
);
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(poll);
});
const writable = computed(() =>
  props.info.columns.filter(
    (column) => !column.generated && !column.identityAlways,
  ),
);
const columnLabels = computed(
  () =>
    new Map(
      writable.value.map((column) => [
        column.name,
        `${column.name} · ${column.dataType}${column.notNull ? " · NOT NULL" : ""}`,
      ]),
    ),
);
const selectedTargets = computed(() => new Set(mapping.value));
const postgres = computed(() => props.target.engine === "postgresql");
const problem = computed(() =>
  preview.value ? mappingProblem(mapping.value) : null,
);
const missingRequired = computed(() =>
  writable.value
    .filter(
      (column) =>
        column.notNull &&
        !column.hasDefault &&
        !selectedTargets.value.has(column.name),
    )
    .map((column) => column.name),
);
onMounted(() => dialog.value?.showModal());
function close() {
  if (!submitting.value) dialog.value?.close();
}
async function cancelImport() {
  if (cancelling.value || progress.value.stage === "finishing") return;
  const id = attempt;
  cancelling.value = true;
  try {
    const accepted = await csvImportApi.cancel(props.source.id, id);
    if (!accepted && attempt === id) cancelling.value = false;
  } catch (cause) {
    if (submitting.value && attempt === id) {
      error.value = errorText(cause);
      cancelling.value = false;
    }
  }
}
let attempt = 0;
async function submit() {
  if (
    submitting.value ||
    !preview.value ||
    !preview.value.rows ||
    problem.value
  )
    return;
  const id = ++attempt;
  activeMapping.value = null;
  submitting.value = true;
  cancelling.value = false;
  progress.value = { stage: "preparing", rows: 0, bytes: 0 };
  error.value = "";
  const refresh = async () => {
    try {
      const snapshot = await csvImportApi.progress(props.source.id, id);
      if (snapshot && !disposed && submitting.value && id === attempt)
        progress.value = snapshot;
    } catch {
      /* The import response reports the final outcome. */
    }
    if (!disposed && submitting.value && id === attempt)
      poll = setTimeout(refresh, 250);
  };
  poll = setTimeout(refresh, 200);
  try {
    const result = await csvImportApi.import(
      props.target,
      props.source.id,
      id,
      preview.value,
      { ...options.value },
      mapping.value,
    );
    if (disposed) return;
    emit("imported", result.rowsImported);
    dialog.value?.close();
  } catch (cause) {
    if (!disposed) error.value = errorText(cause);
  } finally {
    clearTimeout(poll);
    submitting.value = false;
  }
}
</script>
<template>
  <dialog
    ref="dialog"
    class="modal-dialog csv-import-dialog"
    :aria-label="`Import CSV into ${postgres ? 'PostgreSQL' : 'ClickHouse'}`"
    @close="emit('close')"
    @cancel="submitting && $event.preventDefault()"
  >
    <header class="csv-import-header">
      <h2>Import CSV</h2>
      <p class="csv-import-destination">
        Destination: <strong>{{ target.destination }}</strong>
      </p>
    </header>
    <div class="csv-import-body">
      <fieldset class="csv-import-options" :disabled="submitting">
        <legend>File options</legend>
        <label
          >Delimiter
          <select class="form-control" v-model="options.delimiter">
            <option value="comma">Comma (,)</option>
            <option value="semicolon">Semicolon (;)</option>
            <option value="tab">Tab</option>
            <option value="pipe">Pipe (|)</option>
          </select>
        </label>
        <label
          ><input type="checkbox" v-model="options.hasHeader" /> First row
          contains headers</label
        >
        <label
          ><input
            type="checkbox"
            :checked="options.nullToken !== null"
            @change="
              options.nullToken = ($event.target as HTMLInputElement).checked
                ? defaultCsvOptions.nullToken
                : null
            "
          />
          Recognize NULL values</label
        >
        <label v-if="options.nullToken !== null"
          >NULL token
          <input
            class="form-control"
            type="text"
            v-model="options.nullToken"
            placeholder="(empty field)"
        /></label>
        <small v-if="options.nullToken !== null"
          >An exact, unquoted match becomes NULL. Quoted values stay
          literal.</small
        >
      </fieldset>
      <p v-if="inspecting" role="status">Reading {{ source.name }}…</p>
      <template v-if="preview">
        <p class="csv-import-intro">
          {{ source.name }} · {{ formatCount(preview.rows) }} data rows. Map
          file columns to table columns. Unmapped columns are skipped.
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
                  <!-- Populate the native picker before the mouse-down default action. -->
                  <select
                    class="form-control"
                    :aria-label="`Map CSV column ${header || index + 1}`"
                    :value="mapping[index] ?? ''"
                    :disabled="submitting"
                    @focus="activeMapping = index"
                    @pointerdown="activeMapping = index"
                    @blur="activeMapping === index && (activeMapping = null)"
                    @change="
                      mapping[index] =
                        ($event.target as HTMLSelectElement).value || null
                    "
                  >
                    <template v-if="activeMapping === index">
                      <option value="">Skip</option>
                      <option
                        v-for="[name, label] in columnLabels"
                        :key="name"
                        :value="name"
                        :disabled="
                          selectedTargets.has(name) && mapping[index] !== name
                        "
                      >
                        {{ label }}
                      </option>
                    </template>
                    <option v-else :value="mapping[index] ?? ''">
                      {{ columnLabels.get(mapping[index] ?? "") ?? "Skip" }}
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
                    {{
                      value === null ? "NULL" : value === "" ? "(empty)" : value
                    }}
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
        <p v-if="problem" class="csv-import-error" role="alert">
          {{ problem }}
        </p>
      </template>
      <p class="csv-import-note">
        {{
          postgres
            ? "PostgreSQL commits all rows together. Canceling before commit saves no rows."
            : "If an import fails or is canceled, ClickHouse may keep rows it already inserted."
        }}
      </p>
    </div>
    <footer class="csv-import-footer">
      <p v-if="error" class="csv-import-error" role="alert">{{ error }}</p>
      <p v-if="submitting && preview" role="status">
        {{
          cancelling
            ? "Canceling import…"
            : csvProgressLabel(progress, preview.rows)
        }}
      </p>
      <div class="dialog-actions">
        <button
          v-if="submitting"
          class="secondary-button"
          :disabled="cancelling || progress.stage === 'finishing'"
          @click="cancelImport"
        >
          Cancel import
        </button>
        <button v-else class="secondary-button" @click="close">Cancel</button>
        <button
          class="primary-button"
          :disabled="!!problem || submitting || !preview?.rows"
          @click="submit"
        >
          {{
            submitting
              ? "Importing…"
              : preview
                ? `Import ${formatCount(preview.rows)} rows`
                : "Import"
          }}
        </button>
      </div>
    </footer>
  </dialog>
</template>
