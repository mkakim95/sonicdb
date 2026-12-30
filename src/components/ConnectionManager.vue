<script setup lang="ts">
import { markProduction } from "../connections/production";
import { shortcutLabel } from "../platform/shortcutLabels";
import { computed, nextTick, ref, onMounted, useTemplateRef, watch } from "vue";
import RelationShortcuts from "./RelationShortcuts.vue";
import { useRelationLibrary } from "../metadata/relationLibrary";
import ConnectionForm from "./ConnectionForm.vue";
import SchemaExplorer, { type ConsoleRequest } from "./SchemaExplorer.vue";
import { useConnectionColors } from "../connections/colors";
import SidebarAddMenu from "./SidebarAddMenu.vue";
import { useConnections } from "../connections/useConnections";
import {
  folderNames,
  readMadeFolders,
  withFolder,
  withoutFolder,
  writeMadeFolders,
} from "../connections/folders";
import type { ConnectionProfile, ConnectionPreset } from "../connections/types";
import type { MetadataNode, MetadataSearchHit } from "../metadata/types";
import type { DiagramRequest } from "../diagram/target";
import type { ConnectionState } from "../queries/status";

// The sessions belong to the workbench, not to this list; the state of each
// profile is handed down already derived. This component owns the profiles
// and their dialogs; the tree below draws them and everything under them.
defineProps<{
  states: Record<string, ConnectionState>;
  sessionProfileId: string;
  sessionDatabase: string;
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
  duplicate,
  moveToFolder,
  remove,
  transfer,
} = useConnections();
const { setColor } = useConnectionColors();
const emit = defineEmits<{
  diagram: [request: DiagramRequest];
  profiles: [profiles: ConnectionProfile[]];
  /** Forwarded from the tree: a table or view to open rows for. */
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
  /** Forwarded from the tree: a query console on one of a server's databases. */
  console: [request: ConsoleRequest];
  insert: [sql: string];
  monitor: [profile: ConnectionProfile];
}>();
const explorer =
  useTemplateRef<InstanceType<typeof SchemaExplorer>>("explorer");
defineExpose({
  goToTable: () => explorer.value?.goToTable(),
  focusSearch: () => explorer.value?.focusSearch(),
  transfer,
  revealTable: (request: { profileId: string; hit: MetadataSearchHit }) =>
    explorer.value?.revealTable(request),
});
watch(profiles, (value) => emit("profiles", value), { immediate: true });
const form = useTemplateRef<InstanceType<typeof ConnectionForm>>("form");
const deleteDialog = ref<HTMLDialogElement | null>(null);
const deleting = ref<ConnectionProfile | null>(null);

function openForm(
  profile?: ConnectionProfile,
  engine?: ConnectionPreset,
  folder?: string,
) {
  if (!busy.value) void form.value?.open(profile, engine, folder);
}

/**
 * Folders made from the New menu, which are the only ones that can stand
 * empty: every other folder is the connections filed into it. They are this
 * window's own state rather than the store's, so making one asks nothing of
 * Rust and costs no round trip.
 */
const madeFolders = ref<string[]>([]);
onMounted(() => (madeFolders.value = readMadeFolders(localStorage)));
/** What the form offers in its datalist: both kinds, in one order. */
const folders = computed(() => folderNames(profiles.value, madeFolders.value));

const folderDialog = ref<HTMLDialogElement | null>(null);
const folderName = ref("");
const folderError = ref("");
const renaming = ref("");
async function openFolderDialog(existing = "") {
  renaming.value = existing;
  folderName.value = existing;
  folderError.value = "";
  await nextTick();
  folderDialog.value?.showModal();
  folderDialog.value?.querySelector("input")?.focus();
}
function cancelFolder() {
  if (!busy.value) folderDialog.value?.close();
}
async function createFolder() {
  if (busy.value) return;
  const name = folderName.value.trim();
  if (!name) {
    folderError.value = "Name the folder.";
    return;
  }
  // The name is the folder, so a second one by the same name is the first:
  // saying so beats silently doing nothing.
  if (renaming.value === name) return cancelFolder();
  if (folders.value.includes(name)) {
    folderError.value = `${name} already exists.`;
    return;
  }
  if (renaming.value) {
    const ids = profiles.value
      .filter((profile) => profile.folder === renaming.value)
      .map((profile) => profile.id);
    if (ids.length && !(await moveToFolder(ids, name))) {
      folderError.value = listError.value || "Could not rename this folder.";
      return;
    }
    madeFolders.value = withoutFolder(madeFolders.value, renaming.value);
  }
  madeFolders.value = withFolder(madeFolders.value, name);
  writeMadeFolders(localStorage, madeFolders.value);
  cancelFolder();
}
/**
 * Only an empty folder is deleted this way, and the tree offers it on no
 * other. A folder holding connections is its connections: it goes away when
 * the last one is filed elsewhere, which is where it came from.
 */
function removeFolder(name: string) {
  madeFolders.value = withoutFolder(madeFolders.value, name);
  writeMadeFolders(localStorage, madeFolders.value);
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
  const id = deleting.value.id;
  await remove(id);
  if (!profiles.value.some((profile) => profile.id === id)) {
    setColor(id, null);
    markProduction(id, false);
    useRelationLibrary().removeProfile(id);
  }
  cancelDelete();
}
async function duplicateProfile(profile: ConnectionProfile) {
  if (busy.value) return;
  await duplicate(profile.id);
}

onMounted(load);
</script>

<template>
  <div class="connection-manager">
    <div class="sidebar-heading">
      <span>Connections</span>
      <div class="explorer-tools">
        <button
          class="icon-button"
          aria-label="Refresh objects"
          title="Refresh objects"
          :disabled="!explorer?.canRefresh"
          @click="explorer?.refreshCurrent()"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M13 2.5v4H9M13 6.5a5.5 5.5 0 1 0-.7 5.3" />
          </svg>
        </button>
        <button
          class="icon-button"
          aria-label="Collapse all"
          title="Collapse all"
          :disabled="!folders.length && !profiles.length"
          @click="explorer?.collapseAll()"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M5 3h8a1 1 0 0 1 1 1v6M5 9h4" />
            <rect x="2" y="5" width="10" height="8" rx="1.5" />
          </svg>
        </button>
        <button
          class="icon-button"
          aria-label="Go to table"
          :title="shortcutLabel('goToTable', 'Go to table')"
          :disabled="!desktop"
          @click="explorer?.goToTable()"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <circle cx="7" cy="7" r="4" />
            <path d="m10 10 3 3" />
          </svg>
        </button>
        <SidebarAddMenu
          @data-source="openForm(undefined, $event)"
          @folder="openFolderDialog()"
          :can-import="desktop && !busy"
          :can-export="desktop && !busy && profiles.length > 0"
          @transfer="transfer"
        />
      </div>
    </div>
    <div v-if="listError" class="connection-sidebar-error" role="alert">
      {{ listError }}
      <button
        class="notice-dismiss"
        aria-label="Dismiss error"
        @click="listError = ''"
      >
        ×
      </button>
    </div>
    <div v-if="notice" class="connection-notice" role="status">
      {{ notice }}
      <button
        class="notice-dismiss"
        aria-label="Dismiss notice"
        @click="notice = ''"
      >
        ×
      </button>
    </div>
    <div
      v-if="!profiles.length && !madeFolders.length"
      class="connection-empty"
    >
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
      <button class="primary-button" :disabled="busy" @click="openForm()">
        Add connection
      </button>
      <div class="empty-actions">
        <button :disabled="busy" @click="openForm(undefined, 'postgresql')">
          PostgreSQL
        </button>
        <button :disabled="busy" @click="openForm(undefined, 'clickhouse')">
          ClickHouse
        </button>
        <button
          :disabled="busy"
          @click="openForm(undefined, 'redshiftProvisioned')"
        >
          Redshift
        </button>
        <button :disabled="busy" @click="form?.openUrl()">
          Import from URL
        </button>
        <button v-if="desktop" :disabled="busy" @click="transfer('import')">
          Import profiles…
        </button>
      </div>
    </div>
    <RelationShortcuts :profiles="profiles" @open="emit('open', $event)" />
    <SchemaExplorer
      ref="explorer"
      :profiles="profiles"
      :made-folders="madeFolders"
      :states="states"
      :session-profile-id="sessionProfileId"
      :session-database="sessionDatabase"
      :session-active="sessionActive"
      @edit="openForm"
      @remove="askDelete"
      @duplicate="duplicateProfile"
      @remove-folder="removeFolder"
      @rename-folder="openFolderDialog"
      @move-to-folder="(id, folder) => moveToFolder([id], folder)"
      @new-in-folder="openForm(undefined, $event.engine, $event.folder)"
      @open="emit('open', $event)"
      @diagram="emit('diagram', $event)"
      @console="emit('console', $event)"
      @insert="emit('insert', $event)"
      @monitor="emit('monitor', $event)"
    />
  </div>
  <ConnectionForm
    ref="form"
    :desktop="desktop"
    :busy="busy"
    :folders="folders"
    :save-profile="save"
    :test-profile="test"
    :list-databases="databases"
  />
  <dialog
    ref="folderDialog"
    aria-labelledby="folder-dialog-title"
    class="connection-delete-dialog"
    @cancel.prevent="cancelFolder"
  >
    <form novalidate @submit.prevent="createFolder">
      <h2 id="folder-dialog-title">
        {{ renaming ? "Rename folder" : "New folder" }}
      </h2>
      <fieldset class="connection-fields">
        <label class="connection-wide"
          >Name<input
            v-model="folderName"
            name="folder-name"
            maxlength="128"
            placeholder="localhost"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></label>
      </fieldset>
      <p class="connection-help">
        An empty folder waits in the sidebar until a connection is filed into
        it.
      </p>
      <p v-if="folderError" class="connection-form-error" role="alert">
        {{ folderError }}
      </p>
      <div class="dialog-actions">
        <button type="button" class="secondary-button" @click="cancelFolder">
          Cancel</button
        ><button type="submit" class="primary-button" :disabled="busy">
          {{ renaming ? "Rename folder" : "Create folder" }}
        </button>
      </div>
    </form>
  </dialog>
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
