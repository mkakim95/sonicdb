<script setup lang="ts">
import { nextTick, ref, onMounted, useTemplateRef, watch } from "vue";
import ConnectionForm from "./ConnectionForm.vue";
import SchemaExplorer from "./SchemaExplorer.vue";
import { useConnections } from "../connections/useConnections";
import { folderNames } from "../connections/folders";
import type { ConnectionProfile } from "../connections/types";
import type { MetadataNode } from "../metadata/types";
import type { ConnectionState } from "../queries/status";

// The sessions belong to the workbench, not to this list; the state of each
// profile is handed down already derived. This component owns the profiles
// and their dialogs; the tree below draws them and everything under them.
defineProps<{
  states: Record<string, ConnectionState>;
  sessionProfileId: string;
  sessionActive: boolean;
}>();
const {
  desktop,
  profiles,
  listError,
  notice,
  busy,
  load,
  save,
  test,
  databases,
  remove,
} = useConnections();
const emit = defineEmits<{
  profiles: [profiles: ConnectionProfile[]];
  /** Forwarded from the tree: a table or view to open rows for. */
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
}>();
watch(profiles, (value) => emit("profiles", value), { immediate: true });
const form = useTemplateRef<InstanceType<typeof ConnectionForm>>("form");
const deleteDialog = ref<HTMLDialogElement | null>(null);
const deleting = ref<ConnectionProfile | null>(null);

function openForm(profile?: ConnectionProfile) {
  if (!busy.value) void form.value?.open(profile);
}

async function askDelete(profile: ConnectionProfile) {
  if (busy.value) return;
  deleting.value = profile;
  await nextTick();
  deleteDialog.value?.showModal();
}
function cancelDelete() {
  if (!busy.value) {
    deleteDialog.value?.close();
    deleting.value = null;
  }
}
async function confirmDelete() {
  if (busy.value || !deleting.value) return;
  await remove(deleting.value.id);
  cancelDelete();
}

onMounted(load);
</script>

<template>
  <div class="connection-manager">
    <div class="sidebar-heading">
      <span>CONNECTIONS</span>
      <button
        class="icon-button"
        aria-label="Add connection"
        title="Add connection"
        @click="openForm()"
      >
        +
      </button>
    </div>
    <div v-if="listError" class="connection-sidebar-error" role="alert">
      {{ listError }}
    </div>
    <div v-if="notice" class="connection-notice" role="status">
      {{ notice }}
    </div>
    <div v-if="!profiles.length" class="connection-empty">
      <svg
        class="database-icon"
        width="36"
        height="40"
        viewBox="0 0 36 40"
        fill="none"
        aria-hidden="true"
      >
        <ellipse cx="18" cy="9" rx="12" ry="5" />
        <path
          d="M6 9v20c0 3 5.4 5 12 5s12-2 12-5V9M6 19c0 3 5.4 5 12 5s12-2 12-5"
        />
      </svg>
      <h2>No connections yet</h2>
      <p>Add a PostgreSQL or ClickHouse profile to get started.</p>
    </div>
    <SchemaExplorer
      :profiles="profiles"
      :states="states"
      :session-profile-id="sessionProfileId"
      :session-active="sessionActive"
      @edit="openForm"
      @remove="askDelete"
      @open="emit('open', $event)"
    />
  </div>
  <ConnectionForm
    ref="form"
    :desktop="desktop"
    :busy="busy"
    :folders="folderNames(profiles)"
    :save-profile="save"
    :test-profile="test"
    :list-databases="databases"
  />
  <dialog
    ref="deleteDialog"
    class="connection-delete-dialog"
    @cancel.prevent="cancelDelete"
  >
    <h2>Delete {{ deleting?.name }}?</h2>
    <p>This removes the profile and its saved password.</p>
    <div class="dialog-actions">
      <button class="secondary-button" :disabled="busy" @click="cancelDelete">
        Cancel</button
      ><button class="danger-button" :disabled="busy" @click="confirmDelete">
        Delete profile
      </button>
    </div>
  </dialog>
</template>
