<script setup lang="ts">
import type { useConnectionForm } from "../../connections/useConnectionForm";
const props = defineProps<{
  form: ReturnType<typeof useConnectionForm>;
  desktop: boolean;
  busy: boolean;
}>();
const {
  allDatabases,
  draft,
  databaseChoices,
  databaseFilter,
  databasesError,
  loadingDatabases,
  chooseAllDatabases,
  chooseDatabase,
  loadDatabases,
} = props.form;
const ticked = (event: Event) => (event.target as HTMLInputElement).checked;
</script>

<template>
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
    <p
      v-if="!draft.databases.length"
      class="connection-wide connection-nested connection-help"
    >
      Saving with no selection shows all databases in the explorer.
    </p>
    <p
      v-else-if="!databaseChoices.length"
      class="connection-wide connection-nested connection-help"
    >
      No databases match the filter.
    </p>
    <p
      v-if="databasesError"
      class="connection-wide connection-nested connection-form-error"
      role="alert"
    >
      {{ databasesError }}
    </p>
  </template>
</template>
