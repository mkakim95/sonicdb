<script setup lang="ts">
import type { useConnectionForm } from "../../connections/useConnectionForm";
import type { useConnectionAwsFields } from "../../connections/useConnectionAwsFields";

const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  awsFields: ReturnType<typeof useConnectionAwsFields>;
  desktop: boolean;
  busy: boolean;
}>();
const {
  original,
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
  allDatabases,
  databaseChoices,
  databaseFilter,
  databasesError,
  loadingDatabases,
  chooseAllDatabases,
  chooseDatabase,
  loadDatabases,
  changeEngine,
} = props.form;
const { iam, endpoint } = props.awsFields;

const ticked = (event: Event) =>
  (event.target as HTMLInputElement | null)?.checked ?? false;
</script>

<template>
  <div class="connection-section connection-wide">
    <h3>Connection</h3>
    <div class="connection-section-fields">
      <div v-if="!original" class="connection-wide connection-url-import">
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
            Applying a URL replaces connection settings.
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
            @click="applyConnectionUrl"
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
      <label class="connection-wide"
        >Name<input
          v-model="draft.name"
          name="name"
          :placeholder="namePlaceholder"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
      /></label>
      <label class="connection-wide"
        >Engine<select v-model="draft.engine" @change="changeEngine">
          <option value="postgresql">PostgreSQL</option>
          <option value="redshift">Redshift</option>
          <option value="clickhouse">ClickHouse</option>
        </select></label
      >
      <div class="connection-wide connection-row">
        <label class="connection-grow"
          >Host<input
            v-model="draft.host"
            name="host"
            placeholder="localhost"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
        /></label>
        <label class="connection-port"
          >Port<input
            v-model.number="draft.port"
            name="port"
            type="number"
            min="1"
            max="65535"
        /></label>
      </div>
      <label
        >{{
          iam && draft.engine === "redshift"
            ? "Database user (optional)"
            : "Username"
        }}<input
          :disabled="iam && draft.aws?.service === 'redshiftServerless'"
          v-model="draft.username"
          name="username"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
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
      <div v-if="!iam" class="connection-wide connection-row">
        <label class="connection-grow"
          >Password<input
            v-model="passwordValue"
            @input="forgetPassword = false"
            type="password"
            name="password"
            :placeholder="passwordPlaceholder"
            autocomplete="new-password"
        /></label>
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
          draft.host.toLowerCase().includes('.cluster-ro-') &&
          !draft.readOnly
        "
        class="connection-wide connection-help"
      >
        This Aurora reader endpoint serves read queries.
      </p>
      <p v-if="iam && passwordSaved" class="connection-wide connection-help">
        Saving with IAM removes the database password from Keychain.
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
        SQL writes, table editing and CSV import are disabled for this
        connection.
      </p>

      <label class="connection-wide connection-checkbox">
        <input
          type="checkbox"
          :checked="allDatabases"
          @change="chooseAllDatabases(ticked($event))"
        />
        Show all databases in the explorer
      </label>
      <template v-if="!allDatabases">
        <div class="connection-wide connection-row connection-nested">
          <label class="connection-grow"
            >Databases shown<input
              v-model="databaseFilter"
              type="search"
              name="database-filter"
              placeholder="Filter this list"
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
          /></label>
          <button
            type="button"
            class="secondary-button connection-row-button"
            :disabled="busy || !desktop || loadingDatabases"
            @click="loadDatabases"
          >
            {{ loadingDatabases ? "Loading…" : "Load from server" }}
          </button>
        </div>
        <div
          v-if="databaseChoices.length"
          class="connection-wide connection-nested connection-database-list"
          role="group"
          aria-label="Databases shown in the explorer"
        >
          <label
            v-for="choice in databaseChoices"
            :key="choice.name"
            class="connection-checkbox"
          >
            <input
              type="checkbox"
              :checked="choice.chosen"
              @change="chooseDatabase(choice.name, ticked($event))"
            />
            <span>{{ choice.name }}</span>
            <span v-if="choice.session" class="connection-database-note"
              >queries run here</span
            >
            <span v-else-if="choice.missing" class="connection-database-note"
              >not on this server</span
            >
          </label>
        </div>
        <p v-else class="connection-wide connection-nested connection-help">
          Load the list from the server, or keep all databases.
        </p>
        <p
          v-if="databasesError"
          class="connection-wide connection-nested connection-form-error"
          role="alert"
        >
          {{ databasesError }}
        </p>
      </template>
    </div>
  </div>
</template>
