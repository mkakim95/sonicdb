<script setup lang="ts">
import { useTemplateRef } from "vue";
import type { PendingClose } from "../platform/useAppLifecycle";

defineProps<{
  pendingClose: PendingClose | null;
  hasPendingEdits: boolean;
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
    class="discard-dialog"
    @cancel.prevent="emit('keepEditing')"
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
          ref="keepButton"
          class="secondary-button"
          :disabled="fileSaving"
          @click="emit('keepEditing')"
        >
          Cancel
        </button>
        <button
          class="danger-button"
          :disabled="fileSaving"
          @click="emit('discard')"
        >
          Don't Save
        </button>
        <button :disabled="fileSaving" @click="emit('saveFileAndClose')">
          Save
        </button>
      </div>
    </template>
    <template v-else-if="pendingClose?.kind === 'app-files'">
      <div class="dialog-symbol" aria-hidden="true">!</div>
      <h2>Save SQL files before quitting?</h2>
      <p>File changes can be saved to disk or kept as workspace drafts.</p>
      <p v-if="closeError" role="alert" class="query-error">
        {{ closeError }}
      </p>
      <div class="dialog-actions">
        <button
          ref="keepButton"
          class="secondary-button"
          :disabled="fileSaving"
          @click="emit('keepEditing')"
        >
          Cancel
        </button>
        <button
          class="secondary-button"
          :disabled="fileSaving || !!saveError"
          @click="emit('keepDraftsAndQuit')"
        >
          Keep Drafts
        </button>
        <button :disabled="fileSaving" @click="emit('saveFilesAndQuit')">
          Save to Files
        </button>
      </div>
    </template>
    <form v-else method="dialog" @submit.prevent="emit('discard')">
      <div class="dialog-symbol" aria-hidden="true">!</div>
      <h2>
        {{
          pendingClose?.kind === "tab"
            ? `Close ${pendingClose.title}?`
            : "Close SonicDB?"
        }}
      </h2>
      <p>
        {{
          pendingClose?.kind === "tab"
            ? `Active work will be cancelled and open transactions rolled back.${hasPendingEdits ? " Unsaved changes to its table will be lost." : ""} You can restore the tab with ⌘⇧T.`
            : saveError
              ? "SQL text could not be saved. Closing now may lose it. Active work will be cancelled and open transactions rolled back."
              : "SQL tabs are saved locally. Active work will be cancelled, open transactions rolled back, and session state released."
        }}
      </p>
      <p v-if="closeError" role="alert" class="query-error">
        {{ closeError }}
      </p>
      <div class="dialog-actions">
        <button
          v-if="
            (pendingClose?.kind === 'tab' || pendingClose?.kind === 'app') &&
            hasPendingEdits
          "
          type="button"
          :disabled="applyingClose"
          @click="emit('submitAndClose')"
        >
          Apply and close
        </button>
        <button
          ref="keepButton"
          type="button"
          class="secondary-button"
          @click="emit('keepEditing')"
        >
          Keep editing</button
        ><button class="danger-button" type="submit" :disabled="applyingClose">
          {{
            pendingClose?.kind === "tab" ? "Discard and close" : "Close SonicDB"
          }}
        </button>
      </div>
    </form>
  </dialog>
</template>
