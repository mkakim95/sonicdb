<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import {
  connectionsAvailable,
  deleteConnection,
  listConnections,
  saveConnection,
  testConnection,
} from "../connections/api";
import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  PasswordChange,
} from "../connections/types";

const desktop = connectionsAvailable();
const profiles = ref<ConnectionProfile[]>([]);
const listError = ref("");
const notice = ref("");
const formError = ref("");
const tested = ref("");
const busy = ref(false);
const formDialog = ref<HTMLDialogElement | null>(null);
const deleteDialog = ref<HTMLDialogElement | null>(null);
const deleting = ref<ConnectionProfile | null>(null);
const original = ref<ConnectionProfile | null>(null);
const passwordMode = ref<"keep" | "replace" | "forget">("forget");
const passwordValue = ref("");
const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));

function emptyDraft(engine: Engine): ConnectionDraft {
  return {
    id: null,
    name: "",
    engine,
    host: "",
    port: engine === "postgresql" ? 5432 : 8443,
    database: "",
    username: "",
    tlsMode: "verify-full",
    caCertificatePem: null,
    connectTimeoutSeconds: 10,
    queryTimeoutSeconds: 30,
  };
}

function errorText(error: unknown): string {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "The request failed. Please try again.";
}

const targetChanged = computed(() => {
  const previous = original.value;
  if (!previous) return false;
  return (
    [
      "engine",
      "host",
      "port",
      "database",
      "username",
      "tlsMode",
      "caCertificatePem",
    ] as const
  ).some((key) => draft.value[key] !== previous[key]);
});

watch(
  [draft, passwordMode, passwordValue],
  () => {
    tested.value = "";
    formError.value = "";
  },
  { deep: true },
);
watch(passwordMode, (mode) => {
  if (mode !== "replace") passwordValue.value = "";
});

function changeEngine() {
  draft.value.port =
    draft.value.engine === "postgresql"
      ? 5432
      : draft.value.tlsMode === "verify-full"
        ? 8443
        : 8123;
}

function changeTlsMode() {
  if (draft.value.engine === "clickhouse") {
    if (draft.value.tlsMode === "disable" && draft.value.port === 8443)
      draft.value.port = 8123;
    else if (draft.value.tlsMode === "verify-full" && draft.value.port === 8123)
      draft.value.port = 8443;
  }
  if (draft.value.tlsMode === "disable") draft.value.caCertificatePem = null;
}

async function openForm(profile?: ConnectionProfile) {
  if (busy.value) return;
  original.value = profile ?? null;
  draft.value = profile
    ? {
        id: profile.id,
        name: profile.name,
        engine: profile.engine,
        host: profile.host,
        port: profile.port,
        database: profile.database,
        username: profile.username,
        tlsMode: profile.tlsMode,
        caCertificatePem: profile.caCertificatePem,
        connectTimeoutSeconds: profile.connectTimeoutSeconds,
        queryTimeoutSeconds: profile.queryTimeoutSeconds,
      }
    : emptyDraft("postgresql");
  passwordMode.value = profile?.hasPassword ? "keep" : "forget";
  passwordValue.value = "";
  formError.value = "";
  tested.value = "";
  await nextTick();
  formDialog.value?.showModal();
}

function closeForm() {
  if (busy.value) return;
  formDialog.value?.close();
  passwordValue.value = "";
  original.value = null;
  tested.value = "";
  formError.value = "";
}

function validate(): string {
  if (!draft.value.name.trim()) return "Name is required";
  if (!draft.value.host.trim()) return "Host is required";
  if (
    !Number.isInteger(Number(draft.value.port)) ||
    Number(draft.value.port) < 1 ||
    Number(draft.value.port) > 65535
  )
    return "Port must be between 1 and 65535";
  if (!draft.value.database.trim()) return "Database is required";
  if (!draft.value.username.trim()) return "Username is required";
  if (
    !Number.isInteger(Number(draft.value.connectTimeoutSeconds)) ||
    Number(draft.value.connectTimeoutSeconds) < 1 ||
    Number(draft.value.connectTimeoutSeconds) > 120
  )
    return "Connect timeout must be between 1 and 120 seconds";
  if (
    !Number.isInteger(Number(draft.value.queryTimeoutSeconds)) ||
    Number(draft.value.queryTimeoutSeconds) < 1 ||
    Number(draft.value.queryTimeoutSeconds) > 3600
  )
    return "Query timeout must be between 1 and 3600 seconds";
  if (passwordMode.value === "keep" && targetChanged.value)
    return "Replace or forget the saved password after changing the connection target";
  if (passwordMode.value === "replace" && !passwordValue.value)
    return "Enter a replacement password";
  return "";
}

function payload(): { draft: ConnectionDraft; password: PasswordChange } {
  return {
    draft: {
      ...draft.value,
      port: Number(draft.value.port),
      caCertificatePem: draft.value.caCertificatePem || null,
      connectTimeoutSeconds: Number(draft.value.connectTimeoutSeconds),
      queryTimeoutSeconds: Number(draft.value.queryTimeoutSeconds),
    },
    password:
      passwordMode.value === "replace"
        ? { action: "replace", value: passwordValue.value }
        : { action: passwordMode.value },
  };
}

async function save() {
  if (busy.value || !desktop) return;
  formError.value = validate();
  if (formError.value) return;
  busy.value = true;
  try {
    const request = payload();
    const result = await saveConnection(request.draft, request.password);
    profiles.value = [
      ...profiles.value.filter((item) => item.id !== result.profile.id),
      result.profile,
    ].sort((a, b) => a.name.localeCompare(b.name));
    notice.value =
      result.warning ?? "Connection profile saved. No SQL session is active.";
    busy.value = false;
    closeForm();
  } catch (error) {
    formError.value = errorText(error);
  } finally {
    busy.value = false;
  }
}

async function runTest() {
  if (busy.value || !desktop) return;
  formError.value = validate();
  if (formError.value) return;
  const request = payload();
  busy.value = true;
  tested.value = "";
  try {
    const result = await testConnection(request.draft, request.password);
    tested.value = `${result.message} (${result.elapsedMs} ms)`;
  } catch (error) {
    formError.value = errorText(error);
  } finally {
    busy.value = false;
  }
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
  busy.value = true;
  try {
    const result = await deleteConnection(deleting.value.id);
    profiles.value = profiles.value.filter(
      (item) => item.id !== deleting.value?.id,
    );
    notice.value = result.warning ?? "Connection profile deleted.";
    busy.value = false;
    cancelDelete();
  } catch (error) {
    listError.value = errorText(error);
    deleteDialog.value?.close();
    deleting.value = null;
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  if (!desktop) return;
  try {
    profiles.value = await listConnections();
  } catch (error) {
    listError.value = errorText(error);
  }
});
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
      <li v-for="profile in profiles" :key="profile.id" class="connection-item">
        <div class="connection-item-main">
          <strong>{{ profile.name }}</strong
          ><small
            >{{
              profile.engine === "postgresql" ? "PostgreSQL" : "ClickHouse"
            }}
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
  <dialog
    ref="formDialog"
    class="connection-dialog"
    @cancel.prevent="closeForm"
  >
    <form novalidate @submit.prevent="save">
      <h2>{{ original ? `Edit ${original.name}` : "Add connection" }}</h2>
      <p v-if="!desktop" class="connection-desktop-note">
        Connections are available in the desktop app.
      </p>
      <fieldset class="connection-fields" :disabled="busy">
        <label
          >Name<input v-model="draft.name" name="name" autocomplete="off"
        /></label>
        <label
          >Engine<select v-model="draft.engine" @change="changeEngine">
            <option value="postgresql">PostgreSQL</option>
            <option value="clickhouse">ClickHouse</option>
          </select></label
        >
        <label
          >Host<input v-model="draft.host" name="host" autocomplete="off"
        /></label>
        <label
          >Port<input
            v-model.number="draft.port"
            name="port"
            type="number"
            min="1"
            max="65535"
        /></label>
        <label
          >Database<input
            v-model="draft.database"
            name="database"
            autocomplete="off"
        /></label>
        <label
          >Username<input
            v-model="draft.username"
            name="username"
            autocomplete="off"
        /></label>
        <label
          >TLS mode<select v-model="draft.tlsMode" @change="changeTlsMode">
            <option value="verify-full">Verify certificate and hostname</option>
            <option value="disable">Plaintext (explicit)</option>
          </select></label
        >
        <label class="connection-wide"
          >Custom CA certificate (PEM)<textarea
            v-model="draft.caCertificatePem"
            rows="3"
            spellcheck="false"
            placeholder="Optional PEM certificate"
            :disabled="draft.tlsMode === 'disable'"
          ></textarea>
        </label>
        <p
          v-if="draft.tlsMode === 'disable'"
          class="connection-wide connection-transport-note"
        >
          Plaintext sends data without TLS. Custom CA is available only with
          verified TLS.
        </p>
        <label
          >Connect timeout (seconds)<input
            v-model.number="draft.connectTimeoutSeconds"
            type="number"
            min="1"
            max="120"
        /></label>
        <label
          >Query timeout (seconds)<input
            v-model.number="draft.queryTimeoutSeconds"
            type="number"
            min="1"
            max="3600"
        /></label>
        <label class="connection-wide"
          >Saved password<select v-model="passwordMode">
            <option v-if="original?.hasPassword && !targetChanged" value="keep">
              Keep saved password
            </option>
            <option value="replace">Replace password</option>
            <option value="forget">Forget password / no password</option>
          </select></label
        >
        <label
          v-if="passwordMode === 'replace' || !original"
          class="connection-wide"
          >Password<input
            v-model="passwordValue"
            type="password"
            autocomplete="new-password"
            @input="passwordMode = passwordValue ? 'replace' : 'forget'"
        /></label>
      </fieldset>
      <p v-if="original && !original.hasPassword" class="connection-help">
        No saved password
      </p>
      <p
        v-if="targetChanged && passwordMode === 'keep'"
        class="connection-help"
      >
        Replace or forget the saved password after changing the connection
        target.
      </p>
      <p v-if="formError" class="connection-form-error" role="alert">
        {{ formError }}
      </p>
      <p v-if="tested" class="connection-test-result" role="status">
        {{ tested }}
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="secondary-button"
          :disabled="busy"
          @click="closeForm"
        >
          Cancel</button
        ><button
          type="button"
          class="secondary-button"
          aria-label="Test connection"
          :disabled="busy || !desktop"
          @click="runTest"
        >
          {{ busy ? "Working…" : "Test connection" }}</button
        ><button
          type="submit"
          class="primary-button"
          aria-label="Save connection"
          :disabled="busy || !desktop"
        >
          Save connection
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
