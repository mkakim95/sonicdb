<script setup lang="ts">
import { shortcutLabel } from "../platform/shortcutLabels";
import { useTemplateRef } from "vue";
import type { PendingClose } from "../platform/useAppLifecycle";

defineProps<{
  pendingClose: PendingClose | null;
  hasPendingEdits: boolean;
  privateDrafts: boolean;
  privateFiles: boolean;
  fileSaving: boolean;
  applyingClose: boolean;
  closeError: string;
  saveError: string;
}>();
const emit = defineEmits<{
  keepEditing: [];
  discard: [];
  saveFileAndClose: [];
  keepDraftsAndQuit: [];
  saveFilesAndQuit: [];
  submitAndClose: [];
}>();
const dialog = useTemplateRef<HTMLDialogElement>("discardDialog");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
defineExpose({ dialog, keepButton });
</script>

<template>
  <dialog
    ref="discardDialog"
    class="modal-dialog discard-dialog"
    @cancel.prevent="!fileSaving && !applyingClose && emit('keepEditing')"
  >
    <template v-if="pendingClose?.kind === 'file'">
      <div class="dialog-symbol" aria-hidden="true">!</div>
      <h2>Save {{ pendingClose.title }}?</h2>
      <p>This SQL file has changes that are not saved to disk.</p>
      <p v-if="closeError" role="alert" class="query-error">
        {{ closeError }}
      </p>
      <div class="dialog-actions">
        <button
          class="danger-button"
          :disabled="fileSaving"
          @click="emit('discard')"
        >
          Don't Save
        </button>
        <button
          ref="keepButton"
          class="secondary-button"
          :disabled="fileSaving"
          @click="emit('keepEditing')"
        >
          Cancel
        </button>
        <button
          class="primary-button"
          :disabled="fileSaving"
          @click="emit('saveFileAndClose')"
        >
          {{ fileSaving ? "Saving…" : "Save" }}
        </button>
      </div>
    </template>
    <template v-else-if="pendingClose?.kind === 'app-files'">
      <div class="dialog-symbol" aria-hidden="true">!</div>
      <h2>Save SQL files before quitting?</h2>
      <p v-if="privateFiles">
        Private file edits cannot be kept as workspace drafts. Save them or
        cancel and close the individual file.
      </p>
      <p v-else>
        File changes can be saved to disk or kept as workspace drafts.
      </p>
      <p v-if="closeError" role="alert" class="query-error">
        {{ closeError }}
      </p>
      <div class="dialog-actions">
        <button
          class="secondary-button"
          :disabled="fileSaving || !!saveError || privateFiles"
          @click="emit('keepDraftsAndQuit')"
        >
          Keep Drafts
        </button>
        <button
          ref="keepButton"
          class="secondary-button"
          :disabled="fileSaving"
          @click="emit('keepEditing')"
        >
          Cancel
        </button>
        <button
          class="primary-button"
          :disabled="fileSaving"
          @click="emit('saveFilesAndQuit')"
        >
          {{ fileSaving ? "Saving…" : "Save to Files" }}
        </button>
      </div>
    </template>
    <template v-else>
      <div class="dialog-symbol" aria-hidden="true">!</div>
      <h2>
        {{
          pendingClose?.kind === "tab"
            ? `Close ${pendingClose.title}?`
            : "Close SonicDB?"
        }}
      </h2>
      <p v-if="privateDrafts">
        Private SQL drafts will be discarded and cannot be restored. Active work
        will be canceled and open transactions rolled back.{{
          hasPendingEdits ? " Unsubmitted table edits will be lost." : ""
        }}
      </p>
      <p v-if="privateDrafts && saveError" role="alert">{{ saveError }}</p>
      <p v-if="!privateDrafts">
        {{
          pendingClose?.kind === "tab"
            ? `Active work will be canceled and open transactions rolled back.${hasPendingEdits ? " Unsaved changes to its table will be lost." : ""} You can restore the tab with ${shortcutLabel("restoreTab")}.`
            : saveError
              ? "SQL text could not be saved. Closing now may lose it. Active work will be canceled and open transactions rolled back."
              : "SQL tabs are saved locally. Active work will be canceled, open transactions rolled back, and session state released."
        }}
      </p>
      <p v-if="closeError" role="alert" class="query-error">
        {{ closeError }}
      </p>
      <div class="dialog-actions">
        <button
          v-if="hasPendingEdits || applyingClose"
          class="danger-button"
          :disabled="applyingClose"
          @click="emit('discard')"
        >
          {{
            pendingClose?.kind === "tab" ? "Discard and close" : "Close SonicDB"
          }}
        </button>
        <button
          ref="keepButton"
          class="secondary-button"
          :disabled="applyingClose"
          @click="emit('keepEditing')"
        >
          Keep editing
        </button>
        <button
          v-if="hasPendingEdits || applyingClose"
          class="primary-button"
          :disabled="applyingClose"
          @click="emit('submitAndClose')"
        >
          {{ applyingClose ? "Applying…" : "Apply and close" }}
        </button>
        <button v-else class="danger-button" @click="emit('discard')">
          {{
            pendingClose?.kind === "tab" ? "Discard and close" : "Close SonicDB"
          }}
        </button>
      </div>
    </template>
  </dialog>
</template>
