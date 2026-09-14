<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { errorText } from "../connections/errors";
import {
  connectionPayload,
  connectionSshTargetChanged,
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
    sshPassphrase?: PasswordChange,
  ) => Promise<SaveConnectionResult | undefined>;
  testProfile: (
    draft: ConnectionDraft,
    password: PasswordChange,
    sshPassphrase?: PasswordChange,
  ) => Promise<ConnectionTestResult | undefined>;
}>();
const formDialog = ref<HTMLDialogElement | null>(null);
const original = ref<ConnectionProfile | null>(null);
const draft = ref<ConnectionDraft>(emptyDraft("postgresql"));
const passwordMode = ref<PasswordMode>("forget");
const passwordValue = ref("");
const sshPassphraseMode = ref<PasswordMode>("forget");
const sshPassphraseValue = ref("");
const formError = ref("");
const tested = ref("");
const targetChanged = computed(() =>
  connectionTargetChanged(draft.value, original.value),
);
const sshTargetChanged = computed(() =>
  connectionSshTargetChanged(draft.value, original.value),
);
const sshEnabled = computed(() => draft.value.ssh !== null);
const keepSshPassphrase = computed(
  () =>
    Boolean(original.value?.hasSshPassphrase) &&
    !sshTargetChanged.value &&
    sshEnabled.value,
);
const sshPassphraseSectionVisible = computed(
  () => sshEnabled.value || Boolean(original.value?.hasSshPassphrase),
);
const sshKeyInput = ref<HTMLInputElement | null>(null);

watch(
  [
    draft,
    passwordMode,
    passwordValue,
    sshPassphraseMode,
    sshPassphraseValue,
    sshEnabled,
  ],
  () => {
    tested.value = "";
    formError.value = "";
  },
  { deep: true },
);
watch(passwordMode, (mode) => {
  if (mode !== "replace") passwordValue.value = "";
});
watch(sshPassphraseMode, (mode) => {
  if (mode !== "replace") sshPassphraseValue.value = "";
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

function enableSsh(enabled: boolean) {
  if (enabled) {
    if (!draft.value.ssh) {
      draft.value.ssh = {
        host: "",
        port: 22,
        username: "",
        privateKeyPath: "",
      };
    }
    if (original.value?.hasSshPassphrase) {
      sshPassphraseMode.value = "keep";
    } else {
      sshPassphraseMode.value = "forget";
    }
  } else {
    draft.value.ssh = null;
    if (original.value?.hasSshPassphrase) {
      sshPassphraseMode.value = "forget";
    }
    sshPassphraseValue.value = "";
  }
}

function openSshKeyPicker() {
  sshKeyInput.value?.click();
}

function setSshKeyPath(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!draft.value.ssh || !file) return;
  const filePath = (file as { path?: string }).path ?? file.name;
  draft.value.ssh.privateKeyPath = filePath;
  target.value = "";
}

async function open(profile?: ConnectionProfile) {
  if (props.busy) return;
  original.value = profile ?? null;
  draft.value = draftFromProfile(profile);
  passwordMode.value = profile?.hasPassword ? "keep" : "forget";
  sshPassphraseMode.value = profile?.hasSshPassphrase ? "keep" : "forget";
  passwordValue.value = "";
  sshPassphraseValue.value = "";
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
  sshPassphraseValue.value = "";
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
    sshPassphraseMode.value,
    sshPassphraseValue.value,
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
      sshPassphraseMode.value,
      sshPassphraseValue.value,
    );
    const result = await props.saveProfile(
      request.draft,
      request.password,
      request.sshPassphrase,
    );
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
    sshPassphraseMode.value,
    sshPassphraseValue.value,
  );
  tested.value = "";
  try {
    const result = await props.testProfile(
      request.draft,
      request.password,
      request.sshPassphrase,
    );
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
          ></textarea
        ></label>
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
        /></label
        >

        <label class="connection-wide">
          Use SSH tunnel
          <input
            type="checkbox"
            :checked="sshEnabled"
            @change="
              enableSsh(($event.target as HTMLInputElement | null)?.checked ?? false)
            "
          />
        </label>
        <label class="connection-wide" v-if="sshEnabled"
          >SSH host<input
            v-model="draft.ssh!.host"
            placeholder="host"
            autocomplete="off"
        /></label>
        <label v-if="sshEnabled"
          >SSH port<input
            v-model.number="draft.ssh!.port"
            name="ssh-port"
            type="number"
            min="1"
            max="65535"
        /></label>
        <label v-if="sshEnabled"
          >SSH username<input
            v-model="draft.ssh!.username"
            placeholder="root"
            autocomplete="off"
        /></label>
        <label class="connection-wide" v-if="sshEnabled"
          >SSH private key path<div class="connection-inline-input">
            <input
              v-model="draft.ssh!.privateKeyPath"
              name="ssh-key-path"
              autocomplete="off"
              placeholder="/absolute/path/to/id_ed25519"
            />
            <button
              type="button"
              class="secondary-button"
              @click="openSshKeyPicker"
              :disabled="busy"
            >
              Browse file
            </button>
          </div></label
        >
        <input
          ref="sshKeyInput"
          type="file"
          class="connection-hidden-input"
          accept="*"
          @change="setSshKeyPath"
        />
        <label
          v-if="sshPassphraseSectionVisible"
          class="connection-wide"
          >Saved SSH passphrase<select v-model="sshPassphraseMode">
            <option v-if="keepSshPassphrase" value="keep">
              Keep saved SSH passphrase
            </option>
            <option v-if="sshEnabled" value="replace">
              Replace SSH passphrase
            </option>
            <option value="forget">Forget SSH passphrase / no passphrase</option>
          </select></label
        >
        <label
          v-if="sshPassphraseMode === 'replace' && sshEnabled"
          class="connection-wide"
          >SSH passphrase<input
            v-model="sshPassphraseValue"
            type="password"
            autocomplete="new-password"
            @input="
              sshPassphraseMode = sshPassphraseValue ? 'replace' : 'forget'
            "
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
      <p
        v-if="sshTargetChanged && sshPassphraseMode === 'keep'"
        class="connection-help"
      >
        Replace or forget the saved SSH passphrase after changing SSH settings.
      </p>
      <p
        v-if="original && !sshEnabled && original.hasSshPassphrase"
        class="connection-help"
      >
        Forget the saved SSH passphrase before disabling SSH.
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
