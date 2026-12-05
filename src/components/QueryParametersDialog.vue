<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef } from "vue";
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
const memory = new Map<string, Map<string, ParameterValue>>();
let tab = "";
const template = ref("");
const occurrences = shallowRef<ReturnType<typeof sqlParameters>>([]);
const activeName = ref("");
const snippet = computed(() => {
  const sql = template.value;
  const selected = occurrences.value.find((p) => p.name === activeName.value);
  const from = Math.max(0, (selected?.from ?? 0) - 160);
  const to = Math.min(sql.length, Math.max(from + 520, selected?.to ?? 0));
  let cursor = from;
  const parts: { text: string; name?: string }[] = [];
  if (from) parts.push({ text: "…" });
  for (const p of occurrences.value) {
    if (p.to <= from) continue;
    if (p.from >= to) break;
    if (p.from > cursor) parts.push({ text: sql.slice(cursor, p.from) });
    parts.push({
      text: sql.slice(Math.max(p.from, from), Math.min(p.to, to)),
      name: p.name,
    });
    cursor = Math.min(p.to, to);
  }
  if (cursor < to) parts.push({ text: sql.slice(cursor, to) });
  if (to < sql.length) parts.push({ text: "…" });
  return parts;
});

function open(
  origin: ExecutionOrigin,
  engine: Engine,
  tabId: string,
): Promise<ParameterizedSql | null> | undefined {
  const parameters = sqlParameters(origin.sql, engine);
  if (!parameters.length) return;
  if (!dialog.value || pending) return Promise.resolve(null);
  tab = tabId;
  template.value = origin.sql;
  occurrences.value = parameters;
  names.value = [...new Set(parameters.map(({ name }) => name))];
  activeName.value = names.value[0] ?? "";
  values.value = Object.fromEntries(
    names.value.map((name) => [
      name,
      { ...(memory.get(tab)?.get(name) ?? { kind: "text", text: "" }) },
    ]),
  );
  error.value = "";
  opener = document.activeElement as HTMLElement | null;
  render = () =>
    bindSqlParameters(origin.sql, parameters, values.value, engine);
  dialog.value.showModal();
  void nextTick(() => {
    const firstValue = dialog.value?.querySelector<HTMLElement>(
      '[id^="query-param-"]:not(:disabled)',
    );
    (firstValue ?? dialog.value?.querySelector("select"))?.focus();
  });
  return new Promise((resolve) => {
    pending = resolve;
  });
}

function finish(sql: ParameterizedSql | null) {
  const resolve = pending;
  if (sql) {
    const remembered = memory.get(tab) ?? new Map<string, ParameterValue>();
    for (const name of names.value)
      remembered.set(name, { ...values.value[name]! });
    memory.set(tab, remembered);
  }
  tab = "";
  template.value = "";
  occurrences.value = [];
  activeName.value = "";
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

function changeKind(name: string, event: Event) {
  const value = values.value[name]!;
  const kind = (event.target as HTMLSelectElement)
    .value as ParameterValue["kind"];
  if (kind === "boolean") value.text = "true";
  else if (kind === "null" || value.kind === "null" || value.kind === "boolean")
    value.text = "";
  value.kind = kind;
}

defineExpose({ open, forget: (id: string) => memory.delete(id) });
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
      <pre
        class="parameter-snippet"
        aria-label="SQL template preview"
      ><template v-for="(part,i) in snippet" :key="i"><mark v-if="part.name" :class="{current:part.name===activeName}">{{part.text}}</mark><template v-else>{{part.text}}</template></template></pre>
      <p class="settings-note">
        Submitted values are remembered in this tab until it closes.
      </p>
      <div
        @focusin="activeName = name"
        v-for="(name, index) in names"
        :key="name"
        class="parameter-row"
      >
        <label :for="`query-param-${index}`">{{ name }}</label>
        <select
          :value="values[name]!.kind"
          :aria-label="`Type for ${name}`"
          @change="changeKind(name, $event)"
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

<style scoped>
.parameter-snippet {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 8em;
  overflow: auto;
  padding: 8px;
  background: var(--editor);
  border-radius: 5px;
  font-size: 12px;
}
.parameter-snippet mark {
  background: var(--selection);
  color: var(--text);
}
.parameter-snippet mark.current {
  box-shadow: inset 0 -2px var(--accent);
}
</style>
