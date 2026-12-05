<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";
import type { useTableEdits } from "../queries/useTableEdits";

const props = defineProps<{
  edits: Pick<
    ReturnType<typeof useTableEdits>,
    "tabs" | "count" | "submit" | "revertAll"
  >;
  manualTransaction?: (id: string) => boolean;
}>();
const pendingDialog = useTemplateRef<HTMLDialogElement>("pendingDialog");
let pendingAction: (() => void | Promise<void>) | null = null;
let dialogGeneration = 0;
const pendingTab = ref("");
const pendingTitle = ref("");
const pendingCount = ref(0);
const pendingClosesSession = ref(false);
const submitting = ref(false);
const localError = ref("");
const pendingError = computed(
  () => localError.value || (props.edits.tabs[pendingTab.value]?.error ?? ""),
);
async function guarded(
  id: string,
  title: string | undefined,
  action: () => void | Promise<void>,
  closesSession = false,
) {
  const count = props.edits.count(id);
  if (!count) {
    await action();
    return;
  }
  dialogGeneration++;
  pendingAction = action;
  pendingTab.value = id;
  pendingTitle.value = title ?? "this table";
  pendingCount.value = count;
  pendingClosesSession.value = closesSession;
  localError.value = "";
  pendingDialog.value?.showModal();
}
async function resolvePending(choice: "submit" | "discard" | "cancel") {
  if (submitting.value) return;
  const action = pendingAction;
  const generation = dialogGeneration;
  const tabId = pendingTab.value;
  if (choice === "submit") {
    if (pendingClosesSession.value && props.manualTransaction?.(tabId)) {
      localError.value =
        "Commit or roll back the manual transaction (or switch to Auto mode) before applying changes and switching connections.";
      return;
    }
    localError.value = "";
    submitting.value = true;
    try {
      if (!(await props.edits.submit(tabId))) return;
    } finally {
      submitting.value = false;
    }
    if (dialogGeneration !== generation) return;
  }
  if (choice === "discard") props.edits.revertAll(tabId);
  pendingDialog.value?.close();
  pendingAction = null;
  localError.value = "";
  if (choice !== "cancel") await action?.();
}
defineExpose({ guarded });
</script>

<template>
  <dialog
    ref="pendingDialog"
    class="modal-dialog discard-dialog"
    aria-label="Unsaved changes"
    @cancel.prevent="resolvePending('cancel')"
  >
    <h2>Unsaved changes</h2>
    <p>
      You have {{ pendingCount }} unsaved
      {{ pendingCount === 1 ? "change" : "changes" }} in {{ pendingTitle }}.
    </p>
    <p v-if="pendingError" role="alert" class="query-error">
      {{ pendingError }}
    </p>
    <div class="dialog-actions">
      <button
        class="danger-button"
        :disabled="submitting"
        @click="resolvePending('discard')"
      >
        Discard
      </button>
      <button
        autofocus
        class="secondary-button"
        :disabled="submitting"
        @click="resolvePending('cancel')"
      >
        Cancel
      </button>
      <button
        class="primary-button"
        :disabled="submitting"
        @click="resolvePending('submit')"
      >
        {{ submitting ? "Applying…" : "Apply" }}
      </button>
    </div>
  </dialog>
</template>
