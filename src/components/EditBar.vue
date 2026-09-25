<script setup lang="ts">
import { ref, useTemplateRef } from "vue";
import type { GridEdits } from "../queries/useTableEdits";
defineProps<{ edits: GridEdits }>();
const preview = useTemplateRef<HTMLDialogElement>("preview");
const sql = ref("");
function open(edits: GridEdits) {
  sql.value = edits.script();
  preview.value?.showModal();
}
async function copy() {
  await navigator.clipboard.writeText(sql.value);
}
</script>
<template>
  <template v-if="edits.state !== 'loading'">
    <p v-if="edits.state === 'readonly'" class="edit-readonly" role="note">
      {{ edits.reason }}
    </p>
    <div
      v-else-if="edits.count || edits.error"
      class="edit-bar"
      role="group"
      aria-label="Pending changes"
    >
      <span>{{ edits.summary || `${edits.count} changes` }}</span>
      <button
        :disabled="!edits.count || edits.submitting"
        title="Submit changes (⌘Enter)"
        @click="edits.submit()"
      >
        Submit
      </button>
      <button
        :disabled="!edits.count || edits.submitting"
        @click="edits.revertAll()"
      >
        Revert
      </button>
      <button :disabled="!edits.count" @click="open(edits)">Preview SQL</button>
      <p v-if="edits.error" role="alert">{{ edits.error }}</p>
    </div>
    <dialog
      ref="preview"
      class="discard-dialog"
      aria-label="Pending changes as SQL"
    >
      <h2>Pending changes as SQL</h2>
      <pre>{{ sql }}</pre>
      <div class="dialog-actions">
        <button @click="copy">Copy</button
        ><button @click="preview?.close()">Close</button>
      </div>
    </dialog>
  </template>
</template>
