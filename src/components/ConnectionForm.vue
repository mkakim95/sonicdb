<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { errorText } from "../connections/errors";
import {
  connectionPayload,
  connectionTargetChanged,
  draftFromProfile,
  emptyDraft,
  validateConnectionForm,
  type PasswordMode,
} from "../connections/form";
import type {
  ConnectionDraft,
  ConnectionProfile,
  ConnectionTestResult,
  PasswordChange,
  SaveConnectionResult,
} from "../connections/types";

const props = defineProps<{
  desktop: boolean;
  busy: boolean;
  saveProfile: (
    draft: ConnectionDraft,
    password: PasswordChange,
  ) => Promise<SaveConnectionResult | undefined>;
  testProfile: (
    draft: ConnectionDraft,
    password: PasswordChange,
  ) => Promise<ConnectionTestResult | undefined>;
}>();
const formDialog = ref<HTMLDialogElement | null>(null);
const original = ref<ConnectionProfile | null>(null);
const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));
const passwordMode = ref<PasswordMode>("forget");
const passwordValue = ref("");
const formError = ref("");
const tested = ref("");
const targetChanged = computed(() =>
  connectionTargetChanged(draft.value, original.value),
);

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

async function open(profile?: ConnectionProfile) {
  if (props.busy) return;
  original.value = profile ?? null;
  draft.value = draftFromProfile(profile);
  passwordMode.value = profile?.hasPassword ? "keep" : "forget";
  passwordValue.value = "";
  formError.value = "";
  tested.value = "";
  await nextTick();
  formDialog.value?.showModal();
}

function closeForm() {
  if (!props.busy) resetForm();
}

function resetForm() {
  formDialog.value?.close();
  passwordValue.value = "";
  original.value = null;
  tested.value = "";
  formError.value = "";
}

function validate() {
  formError.value = validateConnectionForm(
    draft.value,
    passwordMode.value,
    passwordValue.value,
    original.value,
  );
  return !formError.value;
}

async function save() {
  if (props.busy || !props.desktop || !validate()) return;
  try {
    const request = connectionPayload(
      draft.value,
      passwordMode.value,
      passwordValue.value,
    );
    const result = await props.saveProfile(request.draft, request.password);
    if (result) resetForm();
  } catch (error) {
    formError.value = errorText(error);
  }
}

async function runTest() {
  if (props.busy || !props.desktop || !validate()) return;
  const request = connectionPayload(
    draft.value,
    passwordMode.value,
    passwordValue.value,
  );
  tested.value = "";
  try {
    const result = await props.testProfile(request.draft, request.password);
    if (result) tested.value = `${result.message} (${result.elapsedMs} ms)`;
  } catch (error) {
    formError.value = errorText(error);
  }
}

defineExpose({ open });
</script>

<template>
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
</template>
