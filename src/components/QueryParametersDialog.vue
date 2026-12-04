<script setup lang="ts">
import { nextTick, ref, shallowRef, useTemplateRef } from "vue";
import type { Engine } from "../connections/types";
import {
  bindSqlParameters,
  type ParameterizedSql,
  type ParameterValue,
  sqlParameters,
} from "../queries/sqlParameters";
import { errorText } from "../connections/errors";
import type { ExecutionOrigin } from "../queries/errors";

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const names = shallowRef<string[]>([]);
const values = ref<Record<string, ParameterValue>>({});
const error = ref("");
let pending: ((sql: ParameterizedSql | null) => void) | undefined;
let render: (() => ParameterizedSql) | undefined;
let opener: HTMLElement | null;

function open(
  origin: ExecutionOrigin,
  engine: Engine,
): Promise<ParameterizedSql | null> | undefined {
  const parameters = sqlParameters(origin.sql, engine);
  if (!parameters.length) return;
  if (!dialog.value || pending) return Promise.resolve(null);
  names.value = [...new Set(parameters.map(({ name }) => name))];
  values.value = Object.fromEntries(
    names.value.map((name) => [name, { kind: "text", text: "" }]),
  );
  error.value = "";
  opener = document.activeElement as HTMLElement | null;
  render = () =>
    bindSqlParameters(origin.sql, parameters, values.value, engine);
  dialog.value.showModal();
  void nextTick(() =>
    dialog.value?.querySelector<HTMLElement>("input, select")?.focus(),
  );
  return new Promise((resolve) => {
    pending = resolve;
  });
}

function finish(sql: ParameterizedSql | null) {
  const resolve = pending;
  pending = render = undefined;
  names.value = [];
  values.value = {};
  dialog.value?.close();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
  resolve?.(sql);
}

function submit() {
  try {
    if (render) finish(render());
  } catch (cause) {
    error.value = errorText(cause);
  }
}

function changeKind(name: string) {
  values.value[name]!.text =
    values.value[name]!.kind === "boolean" ? "true" : "";
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog settings-dialog"
    aria-label="Query parameters"
    @cancel.prevent="finish(null)"
  >
    <form @submit.prevent="submit">
      <h2>Query parameters</h2>
      <div v-for="(name, index) in names" :key="name" class="parameter-row">
        <label :for="`query-param-${index}`">{{ name }}</label>
        <select
          v-model="values[name]!.kind"
          :aria-label="`Type for ${name}`"
          @change="changeKind(name)"
        >
          <option value="text">Text</option>
          <option value="number">Number</option>
          <option value="boolean">Boolean</option>
          <option value="null">NULL</option>
        </select>
        <select
          v-if="values[name]!.kind === 'boolean'"
          :id="`query-param-${index}`"
          v-model="values[name]!.text"
        >
          <option value="true">True</option>
          <option value="false">False</option>
        </select>
        <input
          v-else-if="values[name]!.kind !== 'null'"
          :id="`query-param-${index}`"
          v-model="values[name]!.text"
          :required="values[name]!.kind === 'number'"
          :placeholder="
            values[name]!.kind === 'text' ? '(empty string)' : undefined
          "
          autocomplete="off"
        />
        <input
          v-else
          :id="`query-param-${index}`"
          disabled
          placeholder="NULL"
        />
      </div>
      <p v-if="error" class="query-error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button type="button" class="secondary-button" @click="finish(null)">
          Cancel
        </button>
        <button type="submit" class="primary-button">Run query</button>
      </div>
    </form>
  </dialog>
</template>
