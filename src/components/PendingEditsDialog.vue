<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";
import type { useTableEdits } from "../queries/useTableEdits";

const props = defineProps<{
  edits: Pick<
    ReturnType<typeof useTableEdits>,
    "tabs" | "count" | "submit" | "revertAll"
  >;
}>();
const pendingDialog = useTemplateRef<HTMLDialogElement>("pendingDialog");
let pendingAction: (() => void | Promise<void>) | null = null;
const pendingTab = ref("");
const pendingTitle = ref("");
const pendingCount = ref(0);
const pendingError = computed(
  () => props.edits.tabs[pendingTab.value]?.error ?? "",
);
async function guarded(
  id: string,
  title: string | undefined,
  action: () => void | Promise<void>,
) {
  const count = props.edits.count(id);
  if (!count) {
    await action();
    return;
  }
  pendingAction = action;
  pendingTab.value = id;
  pendingTitle.value = title ?? "this table";
  pendingCount.value = count;
  pendingDialog.value?.showModal();
}
async function resolvePending(choice: "submit" | "discard" | "cancel") {
  const action = pendingAction;
  if (choice === "submit" && !(await props.edits.submit(pendingTab.value)))
    return;
  if (choice === "discard") props.edits.revertAll(pendingTab.value);
  pendingDialog.value?.close();
  pendingAction = null;
  if (choice !== "cancel") await action?.();
}
defineExpose({ guarded });
</script>

<template>
  <dialog
    ref="pendingDialog"
    class="discard-dialog"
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
      <button @click="resolvePending('submit')">Apply</button>
      <button class="danger-button" @click="resolvePending('discard')">
        Discard
      </button>
      <button class="secondary-button" @click="resolvePending('cancel')">
        Cancel
      </button>
    </div>
  </dialog>
</template>
