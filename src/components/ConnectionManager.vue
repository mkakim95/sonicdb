<script setup lang="ts">
import { nextTick, onMounted, ref, useTemplateRef, watch } from "vue";
import ConnectionForm from "./ConnectionForm.vue";
import { useConnections } from "../connections/useConnections";
import type { ConnectionProfile } from "../connections/types";
import { connectionLabel, type ConnectionState } from "../queries/status";

// The sessions belong to the workbench, not to this list; the state of each
// profile is handed down already derived.
const props = defineProps<{ states: Record<string, ConnectionState> }>();
const stateOf = (id: string): ConnectionState => props.states[id] ?? "none";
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
const emit = defineEmits<{ profiles: [profiles: ConnectionProfile[]] }>();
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
    <ul v-else class="connection-list">
      <li
        v-for="profile in profiles"
        :key="profile.id"
        class="connection-item"
        data-status-row
      >
        <div class="connection-item-main">
          <strong>{{ profile.name }}</strong
          ><small
            ><span class="status-dot" :data-state="stateOf(profile.id)" />{{
              connectionLabel(stateOf(profile.id))
            }}
            ·
            {{ profile.engine === "postgresql" ? "PostgreSQL" : "ClickHouse" }}
            · {{ profile.host }}</small
          >
        </div>
        <div class="connection-item-actions">
          <button
            :aria-label="`Edit ${profile.name}`"
            title="Edit profile"
            @click="openForm(profile)"
          >
            Edit</button
          ><button
            :aria-label="`Delete ${profile.name}`"
            title="Delete profile"
            @click="askDelete(profile)"
          >
            ×
          </button>
        </div>
      </li>
    </ul>
    <div class="sidebar-note">
      <span class="small-dot" />Profiles do not open SQL sessions.
    </div>
  </div>
  <ConnectionForm
    ref="form"
    :desktop="desktop"
    :busy="busy"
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
