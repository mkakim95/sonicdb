<script setup lang="ts">
import { nextTick, onBeforeUnmount, shallowRef, useTemplateRef } from "vue";
import { warningText, type QuerySafetyRequest } from "../queries/safety";

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const cancelButton = useTemplateRef<HTMLButtonElement>("cancelButton");
const request = shallowRef<QuerySafetyRequest | null>(null);
let pending: ((confirmed: boolean) => void) | null = null;

async function confirm(next: QuerySafetyRequest): Promise<boolean> {
  if (pending) return false;
  request.value = next;
  const decision = new Promise<boolean>((resolve) => (pending = resolve));
  await nextTick();
  if (pending && dialog.value) {
    dialog.value.showModal();
    cancelButton.value?.focus();
  } else resolve(false);
  return decision;
}

function resolve(confirmed: boolean) {
  const done = pending;
  pending = null;
  dialog.value?.close();
  request.value = null;
  done?.(confirmed);
}

onBeforeUnmount(() => resolve(false));
defineExpose({ confirm });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog query-safety-dialog"
    aria-labelledby="query-safety-title"
    @cancel.prevent="resolve(false)"
    @close="resolve(false)"
  >
    <template v-if="request">
      <h2 id="query-safety-title">
        {{
          request.dropContext
            ? `Drop ${request.dropContext.columnCount && request.dropContext.columnCount > 1 ? request.dropContext.columnCount + " columns" : 'column "' + request.dropContext.column + '"'}?`
            : "Run dangerous SQL?"
        }}
      </h2>
      <p class="query-safety-target">Target: {{ request.target }}</p>
      <template v-if="request.dropContext">
        <p>
          Table: {{ request.dropContext.table }}. Stored column values will be
          permanently deleted.
        </p>
        <ul aria-label="Objects to remove">
          <li v-for="object in request.dropContext.objects" :key="object">
            {{ object }}
          </li>
        </ul>
      </template>
      <ul class="query-safety-reasons">
        <li v-for="warning in request.warnings" :key="warning">
          {{ warningText[warning] }}
        </li>
      </ul>
      <pre class="query-safety-sql" aria-label="SQL to execute">{{
        request.sql
      }}</pre>
      <div class="dialog-actions">
        <button
          ref="cancelButton"
          class="secondary-button"
          autofocus
          @click="resolve(false)"
        >
          Cancel
        </button>
        <button class="danger-button" @click="resolve(true)">
          {{
            request.dropContext
              ? (request.dropContext.columnCount ?? 1) > 1
                ? "Drop columns"
                : "Drop column"
              : "Run anyway"
          }}
        </button>
      </div>
    </template>
  </dialog>
</template>

<style scoped>
.query-safety-dialog {
  width: 600px;
  max-height: calc(var(--ui-viewport-height) - 40px);
  overflow: auto;
}
.query-safety-target {
  display: inline-block;
  max-width: 100%;
  padding: 5px 9px;
  border: 1px solid var(--danger-border);
  border-radius: 6px;
  background: color-mix(in srgb, var(--danger) 12%, var(--surface));
  color: var(--text);
  font-weight: 650;
  overflow-wrap: anywhere;
}
.query-safety-reasons {
  padding-left: 20px;
  line-height: 1.6;
}
.query-safety-sql {
  margin: 18px 0 24px;
  padding: 12px;
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
