<script setup lang="ts">
import { shortcutLabel } from "../platform/shortcutLabels";
import { ref, useTemplateRef } from "vue";
import type { GridEdits } from "../queries/useTableEdits";
const props = defineProps<{ edits: GridEdits }>();
const preview = useTemplateRef<HTMLDialogElement>("preview");
const sql = ref(""),
  feedback = ref("");
const confirmRevert = useTemplateRef<HTMLDialogElement>("confirmRevert");
function revert() {
  if (props.edits.count > 1) confirmRevert.value?.showModal();
  else props.edits.revertAll();
}

function open(edits: GridEdits) {
  sql.value = edits.script();
  feedback.value = "";
  preview.value?.showModal();
}
async function copy() {
  try {
    await navigator.clipboard.writeText(sql.value);
    feedback.value = "Copied";
  } catch {
    feedback.value = "Could not copy SQL.";
  }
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
          @click="revert"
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
        :title="shortcutLabel('applyEdits', 'Apply changes')"
        @click="edits.submit()"
      >
        Apply
      </button>
      <button
        class="secondary-button"
        :disabled="!edits.count || edits.submitting"
        @click="revert"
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
      class="modal-dialog sql-preview-dialog"
      aria-label="Pending changes as SQL"
    >
      <h2>Pending changes as SQL</h2>
      <pre>{{ sql }}</pre>
      <div class="dialog-actions">
        <span role="status">{{ feedback }}</span
        ><button
          class="primary-button"
          :disabled="edits.state !== 'editable' || edits.submitting"
          @click="
            preview?.close();
            edits.submit();
          "
        >
          Apply
        </button>
        <button class="secondary-button" @click="copy">Copy</button
        ><button class="secondary-button" @click="preview?.close()">
          Close
        </button>
      </div>
    </dialog>
    <dialog
      ref="confirmRevert"
      class="modal-dialog discard-dialog"
      aria-label="Revert pending changes"
    >
      <h2>Revert all pending changes?</h2>
      <p>This discards all staged edits in this result.</p>
      <div class="dialog-actions">
        <button class="secondary-button" @click="confirmRevert?.close()">
          Keep changes</button
        ><button
          class="danger-button"
          @click="
            confirmRevert?.close();
            edits.revertAll();
          "
        >
          Revert changes
        </button>
      </div>
    </dialog>
  </template>
</template>
