<script setup lang="ts">
import { navigateSqlRow } from "../platform/listNavigation";
import SqlPreview from "./SqlPreview.vue";
import ExpandableSql from "./ExpandableSql.vue";
import { useModalDialog } from "../platform/useModalDialog";
import { nextTick, onBeforeUnmount, ref } from "vue";
import {
  savedQueriesApi,
  savedQueriesAvailable,
  type SavedQuerySummary,
} from "../queries/savedQueries";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import { writeClipboardText } from "../platform/clipboard";

const props = defineProps<{
  profiles: ConnectionProfile[];
  profileId: string;
  database: string;
  targetKey: string | null;
  readCurrentSql: () => string;
}>();
const emit = defineEmits<{
  insert: [sql: string];
  open: [sql: string, query: SavedQuerySummary];
}>();
const desktop = savedQueriesAvailable();
const dialog = ref<HTMLDialogElement | null>(null);
const modal = useModalDialog(dialog);
const nameInput = ref<HTMLInputElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const name = ref("");
const savingForm = ref(false);
const updating = ref("");
const only = ref(false);
const source = ref({
  sql: "",
  profileId: "",
  database: "",
  targetKey: null as string | null,
});
const scope = ref("");
const term = ref("");
const entries = ref<SavedQuerySummary[]>([]);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const renaming = ref("");
const newName = ref("");
const confirming = ref("");
let debounce: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let lifecycle = 0;

async function openToSave(
  sql: string,
  profileId: string,
  database: string,
  targetKey: string | null,
  showForm = true,
) {
  savingForm.value = showForm;
  updating.value = "";
  clearTimeout(debounce);
  lifecycle++;
  generation++;
  busy.value = false;
  // Keep the source route fixed while profiles or the active tab change.
  source.value = { sql, profileId, database, targetKey };
  name.value = "";
  only.value = !!profileId;
  scope.value = profileId;
  term.value = "";
  notice.value = "";
  error.value = "";
  renaming.value = "";
  confirming.value = "";
  await nextTick();
  modal.open();
  if (desktop) {
    (showForm ? nameInput.value : searchInput.value)?.focus();
    void reload();
  }
}
function open() {
  return openToSave(
    props.readCurrentSql(),
    props.profileId,
    props.database,
    props.targetKey,
    false,
  );
}
async function reload() {
  const token = ++generation;
  loading.value = true;
  try {
    const rows = await savedQueriesApi.list(
      scope.value || null,
      term.value.trim(),
    );
    if (token !== generation) return;
    entries.value = rows;
    error.value = "";
  } catch (reason) {
    if (token !== generation) return;
    entries.value = [];
    error.value = errorText(reason);
  } finally {
    if (token === generation) loading.value = false;
  }
}
function changeScope(event: Event) {
  scope.value = (event.target as HTMLSelectElement).value;
  confirming.value = "";
  clearTimeout(debounce);
  void reload();
}
function onFilter(event: Event) {
  term.value = (event.target as HTMLInputElement).value;
  clearTimeout(debounce);
  debounce = setTimeout(() => void reload(), 180);
}
function escape() {
  if (updating.value) {
    updating.value = "";
    return;
  }
  if (renaming.value) renaming.value = "";
  else if (confirming.value) confirming.value = "";
  else close();
}
function close() {
  clearTimeout(debounce);
  generation++;
  lifecycle++;
  busy.value = false;
  modal.close();
}
async function act(action: (current: () => boolean) => Promise<void>) {
  const token = lifecycle;
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    await action(() => token === lifecycle);
  } catch (reason) {
    if (token === lifecycle) notice.value = errorText(reason);
  } finally {
    if (token === lifecycle) busy.value = false;
  }
}
function save() {
  return act(async (current) => {
    const captured = source.value;
    await savedQueriesApi.save({
      id: null,
      name: name.value,
      sql: captured.sql,
      profileId: only.value ? captured.profileId : null,
      targetKey: only.value ? captured.targetKey : null,
      database: only.value ? captured.database : "",
    });
    if (!current()) return;
    name.value = "";
    notice.value = "Saved.";
    await reload();
  });
}
function openQuery(query: SavedQuerySummary, insert = false) {
  return act(async (current) => {
    const sql = await savedQueriesApi.sql(query.id);
    if (!current()) return;
    close();
    if (insert) emit("insert", sql);
    else emit("open", sql, query);
  });
}
function copy(query: SavedQuerySummary) {
  return act(async (current) => {
    await writeClipboardText(savedQueriesApi.sql(query.id));
    if (current()) notice.value = "Statement copied.";
  });
}
function updateSql(query: SavedQuerySummary) {
  return act(async (current) => {
    await savedQueriesApi.save({
      id: query.id,
      name: query.name,
      sql: source.value.sql,
      profileId: query.profileId,
      targetKey: query.targetKey,
      database: query.database,
    });
    if (!current()) return;
    updating.value = "";
    notice.value = "SQL updated.";
    await reload();
  });
}
function showForm() {
  savingForm.value = true;
  void nextTick(() => nameInput.value?.focus());
}
function startRename(query: SavedQuerySummary) {
  renaming.value = query.id;
  newName.value = query.name;
  confirming.value = "";
  updating.value = "";
}
function rename(query: SavedQuerySummary) {
  return act(async (current) => {
    const name = newName.value;
    const sql = await savedQueriesApi.sql(query.id);
    if (!current()) return;
    await savedQueriesApi.save({
      id: query.id,
      name,
      sql,
      profileId: query.profileId,
      targetKey: query.targetKey,
      database: query.database,
    });
    if (!current()) return;
    renaming.value = "";
    notice.value = "Renamed.";
    await reload();
  });
}
function remove(query: SavedQuerySummary) {
  return act(async (current) => {
    await savedQueriesApi.delete(query.id);
    if (!current()) return;
    confirming.value = "";
    notice.value = "Deleted.";
    await reload();
  });
}
function profileName(id: string | null) {
  return id === null
    ? "Any connection"
    : (props.profiles.find((profile) => profile.id === id)?.name ??
        "Removed connection");
}
onBeforeUnmount(() => {
  clearTimeout(debounce);
  generation++;
  lifecycle++;
});
defineExpose({ open, openToSave });
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog history-dialog saved-queries-dialog"
    aria-labelledby="saved-queries-title"
    @click.self="modal.onBackdrop($event, escape)"
    @cancel.prevent="escape"
  >
    <h2 id="saved-queries-title">Saved queries</h2>
    <button
      type="button"
      class="icon-button utility-close"
      aria-label="Dismiss dialog"
      @click="escape"
    >
      ×
    </button>
    <p v-if="!desktop" class="connection-desktop-note">
      Saved queries are available in the desktop app.
    </p>
    <template v-else>
      <button v-if="!savingForm" class="secondary-button" @click="showForm">
        Save current query…
      </button>
      <form v-else class="saved-query-form" @submit.prevent="save">
        <h3>Save current query</h3>
        <SqlPreview
          class="history-sql clamped saved-source"
          :sql="source.sql"
        />
        <label class="saved-query-name"
          >Name<input
            ref="nameInput"
            v-model="name"
            :disabled="busy"
            autocomplete="off"
        /></label>
        <label v-if="source.profileId" class="saved-query-only"
          ><input v-model="only" type="checkbox" :disabled="busy" />Only for
          this connection</label
        >
        <button
          class="primary-button"
          :disabled="busy || !source.sql.trim() || !name.trim()"
          type="submit"
        >
          Save
        </button>
      </form>
      <div class="history-controls">
        <label
          >Connection<select
            aria-label="Saved queries connection"
            :value="scope"
            @change="changeScope"
          >
            <option value="">All connections</option>
            <option v-for="p in profiles" :key="p.id" :value="p.id">
              {{ p.name }}
            </option>
          </select></label
        >
        <label class="history-search"
          >Search<input
            ref="searchInput"
            type="search"
            aria-label="Search saved queries"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Find names or SQL"
            :value="term"
            @input="onFilter"
        /></label>
      </div>
      <p v-if="error" class="connection-form-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="connection-test-result" role="status">
        {{ notice }}
      </p>
      <div class="history-scroll">
        <ol v-if="entries.length" class="history-list">
          <li
            v-for="query in entries"
            :key="query.id"
            class="history-entry"
            tabindex="0"
            @keydown="
              navigateSqlRow(
                $event,
                () => openQuery(query),
                () => copy(query),
              )
            "
          >
            <h3 class="saved-query-title">{{ query.name }}</h3>
            <div class="history-meta">
              <span
                >Updated
                {{ new Date(query.updatedAtMs).toLocaleString() }}</span
              ><span>{{ profileName(query.profileId) }}</span
              ><span v-if="query.database">{{ query.database }}</span>
            </div>
            <ExpandableSql
              :key="query.updatedAtMs"
              :sql="query.sqlPreview"
              :engine="profiles.find((p) => p.id === query.profileId)?.engine"
              :full="
                query.sqlTruncated
                  ? () => savedQueriesApi.sql(query.id)
                  : undefined
              "
            />
            <form
              v-if="renaming === query.id"
              class="history-actions"
              @submit.prevent="rename(query)"
            >
              <label
                >New name<input v-model="newName" :disabled="busy"
              /></label>
              <button
                class="secondary-button"
                type="submit"
                :disabled="busy || !newName.trim()"
              >
                Save name
              </button>
              <button
                class="secondary-button"
                type="button"
                :disabled="busy"
                @click="renaming = ''"
              >
                Cancel rename
              </button>
            </form>
            <p
              v-if="confirming === query.id"
              class="history-confirm"
              role="alert"
            >
              <span>Delete this saved query?</span>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="confirming = ''"
              >
                Keep query
              </button>
              <button
                class="danger-button"
                :disabled="busy"
                @click="remove(query)"
              >
                Confirm delete
              </button>
            </p>
            <p v-if="updating === query.id" class="history-confirm">
              <span>Replace the saved SQL with the current SQL?</span
              ><button class="secondary-button" @click="updating = ''">
                Keep saved SQL</button
              ><button
                class="primary-button"
                :disabled="busy"
                @click="updateSql(query)"
              >
                Replace SQL
              </button>
            </p>
            <div class="history-actions">
              <button
                class="secondary-button"
                :disabled="busy"
                @click="openQuery(query, true)"
              >
                Insert in current tab</button
              ><button
                class="secondary-button"
                :disabled="busy || !source.sql.trim()"
                @click="
                  updating = query.id;
                  renaming = '';
                  confirming = '';
                "
              >
                Update SQL
              </button>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="openQuery(query)"
              >
                Open in new tab
              </button>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="copy(query)"
              >
                Copy
              </button>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="startRename(query)"
              >
                Rename
              </button>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="
                  confirming = query.id;
                  renaming = '';
                  updating = '';
                "
              >
                Delete
              </button>
            </div>
          </li>
        </ol>
        <p v-else-if="!loading && !error" class="history-empty">
          {{
            term
              ? "No saved query matches that search."
              : "No saved queries yet."
          }}
        </p>
        <p v-if="loading" class="history-empty">Loading…</p>
      </div>
    </template>
    <div class="dialog-actions">
      <button class="secondary-button" @click="close">Close</button>
    </div>
  </dialog>
</template>

<style scoped>
.saved-query-form {
  display: flex;
  align-items: end;
  gap: 10px;
  flex-wrap: wrap;
  padding: 0 0 12px;
}
.saved-source {
  flex-basis: 100%;
}
.saved-query-form h3 {
  flex: 0 0 100%;
  margin: 0;
  font-size: 13px;
}
.saved-query-name {
  flex: 1 1 160px;
  min-width: 0;
  display: grid;
  gap: 5px;
}
.saved-query-name input {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}
.saved-query-only {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  padding-bottom: 6px;
}
.saved-query-title {
  margin: 0 0 6px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.history-actions {
  flex-wrap: wrap;
}
.history-actions label {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.history-actions input {
  min-width: 0;
  max-width: 100%;
}
</style>
