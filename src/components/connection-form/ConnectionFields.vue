<script setup lang="ts">
import ConnectionField from "./ConnectionField.vue";
import { ref, nextTick, watch } from "vue";
import type { useConnectionForm } from "../../connections/useConnectionForm";
import type { useConnectionAwsFields } from "../../connections/useConnectionAwsFields";

const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  awsFields: ReturnType<typeof useConnectionAwsFields>;
}>();
const {
  draft,
  passwordValue,
  forgetPassword,
  passwordMode,
  passwordSaved,
  passwordPlaceholder,
  namePlaceholder,
  connectionUrl,
  urlExpanded,
  urlError,
  urlNotices,
  canImportUrl,
  applyConnectionUrl,
  targetChanged,
  changeEngine,
} = props.form;
const { iam, secretsManager, endpoint, endpointHostname } = props.awsFields;

const showPassword = ref(false);
watch(passwordValue, (value) => {
  if (!value) showPassword.value = false;
});
function applyUrl() {
  if (applyConnectionUrl()) {
    props.awsFields.resetCa(false);
    showPassword.value = false;
    void nextTick(() =>
      props.form.formDialog.value
        ?.querySelector<HTMLInputElement>('[name="host"]')
        ?.focus(),
    );
  }
}
function pasteHost(event: ClipboardEvent) {
  const url = event.clipboardData?.getData("text/plain").trim();
  if (!url || !/^[a-z][a-z0-9+.\-]*:\/\//i.test(url)) return;
  event.preventDefault();
  if (!canImportUrl.value) return;
  connectionUrl.value = url;
  urlExpanded.value = true;
  applyUrl();
}
</script>

<template>
  <div class="connection-wide connection-url-import">
    <button
      type="button"
      class="secondary-button"
      :aria-expanded="urlExpanded"
      @click="urlExpanded = !urlExpanded"
    >
      Import URL
    </button>
    <template v-if="urlExpanded">
      <p class="connection-help">
        {{
          form.original.value
            ? "Applying a URL replaces the endpoint, TLS settings and database login. It keeps the connection route."
            : "Applying a URL replaces connection settings."
        }}
      </p>
      <label class="connection-wide"
        >Connection URL
        <textarea
          v-model="connectionUrl"
          rows="2"
          autocomplete="off"
          spellcheck="false"
          autocapitalize="off"
          autocorrect="off"
          placeholder="postgresql://user:password@host/database"
        ></textarea>
      </label>
      <button
        type="button"
        class="secondary-button"
        :disabled="!canImportUrl || !connectionUrl.trim()"
        @click="applyUrl"
      >
        Apply URL
      </button>
      <p
        v-if="urlError"
        class="connection-url-error connection-form-error"
        role="alert"
      >
        {{ urlError }}
      </p>
    </template>
    <p
      v-for="notice in urlNotices"
      :key="notice"
      class="connection-help"
      role="status"
    >
      {{ notice }}
    </p>
  </div>
  <ConnectionField
    class="connection-wide"
    field="name"
    :issues="form.fieldIssues.value"
    v-slot="{ inputAttrs }"
    >Name<input
      v-model="draft.name"
      v-bind="inputAttrs"
      name="name"
      :placeholder="namePlaceholder"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
  /></ConnectionField>
  <label class="connection-wide"
    >Engine<select v-model="draft.engine" @change="changeEngine">
      <option value="postgresql">PostgreSQL</option>
      <option value="redshift">Redshift</option>
      <option value="clickhouse">ClickHouse</option>
    </select></label
  >
  <slot name="before-endpoint" />
  <div v-if="!draft.redshiftDataApi" class="connection-wide connection-row">
    <ConnectionField
      class="connection-grow"
      field="host"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
      >Host<input
        v-model="draft.host"
        v-bind="inputAttrs"
        name="host"
        @paste="pasteHost"
        placeholder="localhost"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
    /></ConnectionField>
    <ConnectionField
      class="connection-port"
      field="port"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
      >Port<input
        v-model.number="draft.port"
        v-bind="inputAttrs"
        name="port"
        type="number"
        min="1"
        max="65535"
    /></ConnectionField>
  </div>
  <ConnectionField
    field="username"
    :issues="form.fieldIssues.value"
    v-slot="{ inputAttrs }"
    >{{
      secretsManager || (iam && draft.engine === "redshift")
        ? "Database user (optional)"
        : "Username"
    }}<input
      :disabled="iam && draft.aws?.service === 'redshiftServerless'"
      v-model="draft.username"
      v-bind="inputAttrs"
      name="username"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
  /></ConnectionField>
  <ConnectionField
    field="database"
    :issues="form.fieldIssues.value"
    v-slot="{ inputAttrs }"
    >Database<input
      v-model="draft.database"
      v-bind="inputAttrs"
      name="database"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
  /></ConnectionField>
  <div v-if="!iam && !secretsManager" class="connection-wide connection-row">
    <ConnectionField
      class="connection-grow"
      field="password"
      :issues="form.fieldIssues.value"
      v-slot="{ inputAttrs }"
      >Password<input
        v-model="passwordValue"
        @input="forgetPassword = false"
        :type="showPassword ? 'text' : 'password'"
        v-bind="inputAttrs"
        name="password"
        :placeholder="passwordPlaceholder"
        spellcheck="false"
        autocorrect="off"
        autocapitalize="off"
        autocomplete="new-password"
    /></ConnectionField>
    <button
      type="button"
      class="secondary-button connection-row-button"
      :aria-label="showPassword ? 'Hide password' : 'Show password'"
      :disabled="!passwordValue"
      :aria-pressed="showPassword"
      @click="showPassword = !showPassword"
    >
      {{ showPassword ? "Hide" : "Show" }}
    </button>
    <button
      v-if="passwordSaved"
      type="button"
      class="secondary-button connection-row-button"
      @click="
        passwordValue = '';
        forgetPassword = !forgetPassword;
      "
    >
      {{ forgetPassword ? "Keep it" : "Forget it" }}
    </button>
  </div>
  <p
    v-if="
      endpoint?.service === 'auroraPostgres' &&
      endpointHostname.toLowerCase().includes('.cluster-ro-') &&
      !draft.readOnly
    "
    class="connection-wide connection-help"
  >
    This Aurora reader endpoint serves read queries.
  </p>
  <p
    v-if="(iam || secretsManager) && passwordSaved"
    class="connection-wide connection-help"
  >
    Saving removes the saved database password from Keychain.
  </p>
  <p
    v-if="targetChanged && passwordMode === 'keep'"
    class="connection-wide connection-help"
  >
    Enter the password again — the connection target changed.
  </p>

  <label class="connection-wide connection-checkbox">
    <input type="checkbox" v-model="draft.readOnly" />
    Read-only connection
  </label>
  <p v-if="draft.readOnly" class="connection-wide connection-help">
    SQL writes, table editing and CSV import are disabled for this connection.
  </p>
</template>
