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
    <template v-if="edits.state === 'readonly'">
      <div
        v-if="edits.count"
        class="edit-bar"
        role="group"
        aria-label="Pending changes"
      >
        <span>{{
          edits.submitting
            ? "Applying changes…"
            : "Pending changes cannot be saved on this result."
        }}</span>
        <button
          class="secondary-button"
          :disabled="edits.submitting"
          @click="edits.revertAll()"
        >
          Revert
        </button>
      </div>
      <p v-else-if="edits.reason" class="edit-readonly" role="note">
        {{ edits.reason }}
      </p>
    </template>
    <div
      v-else-if="edits.count || edits.error"
      class="edit-bar"
      role="group"
      aria-label="Pending changes"
    >
      <span>{{
        edits.preparingText
          ? "Preparing edit…"
          : edits.summary || `${edits.count} changes`
      }}</span>
      <button
        class="primary-button"
        :disabled="!edits.count || edits.submitting"
        title="Apply changes (⌘Enter)"
        @click="edits.submit()"
      >
        Apply
      </button>
      <button
        class="secondary-button"
        :disabled="!edits.count || edits.submitting"
        @click="edits.revertAll()"
      >
        Revert
      </button>
      <button
        class="secondary-button"
        :disabled="!edits.count || edits.preparingText"
        @click="open(edits)"
      >
        Preview SQL
      </button>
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
        <button class="secondary-button" @click="copy">Copy</button
        ><button class="secondary-button" @click="preview?.close()">
          Close
        </button>
      </div>
    </dialog>
  </template>
</template>
