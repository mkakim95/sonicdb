<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { toRef } from "vue";
import { useConnectionForm } from "../connections/useConnectionForm";
import type {
  ConnectionDraft,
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
const {
  formDialog,
  original,
  draft,
  passwordMode,
  passwordValue,
  sshPassphraseMode,
  sshPassphraseValue,
  formError,
  tested,
  targetChanged,
  sshTargetChanged,
  sshEnabled,
  keepSshPassphrase,
  sshPassphraseSectionVisible,
  clearHistoryOffered,
  clearHistoryOnSave,
  changeEngine,
  changeTlsMode,
  enableSsh,
  enableHistory,
  openSshKeyPicker,
  open,
  closeForm,
  save,
  runTest,
} = useConnectionForm({
  desktop: toRef(props, "desktop"),
  busy: toRef(props, "busy"),
  saveProfile: props.saveProfile,
  testProfile: props.testProfile,
});
void formDialog;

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
          >Name<input
            v-model="draft.name"
            name="name"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></label>
        <label
          >Engine<select v-model="draft.engine" @change="changeEngine">
            <option value="postgresql">PostgreSQL</option>
            <option value="clickhouse">ClickHouse</option>
          </select></label
        >
        <label
          >Host<input
            v-model="draft.host"
            name="host"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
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
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></label>
        <label
          >Username<input
            v-model="draft.username"
            name="username"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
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
            autocapitalize="off"
            autocorrect="off"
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

        <label class="connection-wide connection-checkbox">
          <input
            type="checkbox"
            :checked="sshEnabled"
            @change="
              enableSsh(
                ($event.target as HTMLInputElement | null)?.checked ?? false,
              )
            "
          />
          Use SSH tunnel
        </label>
        <label class="connection-wide" v-if="sshEnabled"
          >SSH host<input
            v-model="draft.ssh!.host"
            placeholder="host"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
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
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></label>
        <label class="connection-wide" v-if="sshEnabled"
          >SSH private key path
          <div class="connection-inline-input">
            <input
              v-model="draft.ssh!.privateKeyPath"
              name="ssh-key-path"
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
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
        <label v-if="sshPassphraseSectionVisible" class="connection-wide"
          >Saved SSH passphrase<select v-model="sshPassphraseMode">
            <option v-if="keepSshPassphrase" value="keep">
              Keep saved SSH passphrase
            </option>
            <option v-if="sshEnabled" value="replace">
              Replace SSH passphrase
            </option>
            <option value="forget">
              Forget SSH passphrase / no passphrase
            </option>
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

        <label
          v-if="QUERY_HISTORY_VISIBLE"
          class="connection-wide connection-checkbox"
        >
          <input
            type="checkbox"
            :checked="draft.historyEnabled"
            @change="
              enableHistory(
                ($event.target as HTMLInputElement | null)?.checked ?? false,
              )
            "
          />
          Record query history for this connection
        </label>
        <label
          v-if="QUERY_HISTORY_VISIBLE && clearHistoryOffered"
          class="connection-wide connection-checkbox"
        >
          <input type="checkbox" v-model="clearHistoryOnSave" />
          Also delete the statements already recorded for it
        </label>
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
        Saving without the tunnel removes the saved SSH passphrase.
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
