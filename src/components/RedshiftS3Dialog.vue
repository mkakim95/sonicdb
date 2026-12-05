<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import {
  buildRedshiftS3Sql,
  type RedshiftS3Options,
} from "../queries/redshiftS3";

const props = defineProps<{
  initialQuery: string;
  target: string;
  readOnly: boolean;
}>();
const emit = defineEmits<{
  close: [];
  open: [sql: string, command: RedshiftS3Options["command"]];
}>();

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const command = ref<RedshiftS3Options["command"]>("unload");
const format = ref<RedshiftS3Options["format"]>("parquet");
const query = ref(props.initialQuery);
const s3Uri = ref("");
const role = ref<"default" | "arn">("default");
const roleArn = ref("");
const region = ref("");
const schema = ref("");
const table = ref("");
const unloadHeader = ref(false);
const copyHeader = ref(false);
const sameRegionRequired = computed(
  () => command.value === "copy" && format.value === "parquet",
);
const preview = computed(() => {
  const settings = {
    s3Uri: s3Uri.value,
    format: format.value,
    roleArn: role.value === "arn" ? roleArn.value : null,
    region: sameRegionRequired.value ? "" : region.value,
  };
  return buildRedshiftS3Sql(
    command.value === "unload"
      ? {
          ...settings,
          command: "unload",
          query: query.value,
          csvHeader: unloadHeader.value,
        }
      : {
          ...settings,
          command: "copy",
          schema: schema.value,
          table: table.value,
          csvHeader: copyHeader.value,
        },
  );
});
onMounted(() => dialog.value?.showModal());

function openSql() {
  if ("problem" in preview.value) return;
  dialog.value?.close();
  emit("open", preview.value.sql, command.value);
}
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog redshift-s3-dialog"
    aria-labelledby="redshift-s3-title"
    @close="emit('close')"
  >
    <form @submit.prevent="openSql">
      <h2 id="redshift-s3-title">Redshift S3</h2>
      <p class="target">{{ target }}</p>
      <div class="field-row">
        <label>
          Operation
          <select class="form-control" v-model="command">
            <option value="unload">UNLOAD to S3</option>
            <option value="copy">COPY from S3</option>
          </select>
        </label>
        <label>
          Format
          <select class="form-control" v-model="format">
            <option value="parquet">Parquet</option>
            <option value="csv">CSV</option>
          </select>
        </label>
      </div>
      <label v-if="command === 'unload'">
        SELECT query
        <textarea
          class="form-control"
          v-model="query"
          rows="4"
          placeholder="SELECT * FROM orders"
          spellcheck="false"
        />
      </label>
      <div v-else class="field-row">
        <label>
          Target schema (optional)
          <input
            class="form-control"
            v-model="schema"
            placeholder="public"
            spellcheck="false"
          />
        </label>
        <label>
          Target table
          <input
            class="form-control"
            v-model="table"
            placeholder="orders"
            spellcheck="false"
          />
        </label>
      </div>
      <label>
        {{ command === "unload" ? "S3 destination prefix" : "S3 source path" }}
        <input
          class="form-control"
          v-model="s3Uri"
          placeholder="s3://bucket/path/"
          spellcheck="false"
          autofocus
        />
      </label>
      <div class="field-row">
        <label>
          S3 access
          <select class="form-control" v-model="role">
            <option value="default">Default IAM role</option>
            <option value="arn">IAM role ARN</option>
          </select>
        </label>
        <label v-if="!sameRegionRequired">
          Bucket region (for cross-region transfers)
          <input
            class="form-control"
            v-model="region"
            placeholder="us-east-1"
            spellcheck="false"
          />
        </label>
      </div>
      <label v-if="role === 'arn'">
        IAM role ARN
        <input
          class="form-control"
          v-model="roleArn"
          placeholder="arn:aws:iam::123456789012:role/RedshiftS3"
          spellcheck="false"
        />
      </label>
      <label v-if="format === 'csv' && command === 'unload'" class="checkbox">
        <input v-model="unloadHeader" type="checkbox" />
        Include CSV column headers
      </label>
      <label v-if="format === 'csv' && command === 'copy'" class="checkbox">
        <input v-model="copyHeader" type="checkbox" />
        Skip the first row of each CSV file
      </label>
      <p v-if="sameRegionRequired" class="note">
        Parquet COPY requires an S3 bucket in the Redshift region.
      </p>
      <label v-if="'sql' in preview">
        SQL preview
        <textarea
          class="form-control"
          :value="preview.sql"
          rows="5"
          readonly
          spellcheck="false"
        />
      </label>
      <p v-else class="note" role="status">{{ preview.problem }}</p>
      <p v-if="readOnly" class="note">
        Choose a writable connection before running this statement.
      </p>
      <div class="dialog-actions">
        <button class="secondary-button" type="button" @click="dialog?.close()">
          Cancel
        </button>
        <button
          class="primary-button"
          :disabled="'problem' in preview"
          type="submit"
        >
          Open SQL in New Tab
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.redshift-s3-dialog {
  width: 620px;
}
.field-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0 12px;
}
.field-row > label {
  flex: 1 1 190px;
}
label {
  display: grid;
  gap: 5px;
  margin: 10px 0;
}
input:not([type="checkbox"]),
select,
textarea {
  width: 100%;
}
textarea {
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
}
.target,
.note {
  color: var(--secondary);
  overflow-wrap: anywhere;
}
.redshift-s3-dialog p {
  margin: 8px 0;
}
</style>
