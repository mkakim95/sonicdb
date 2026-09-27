<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from "vue";
import {
  QueryHistory,
  historyApi,
  historyAvailable,
  type HistoryEntry,
} from "../queries/history";
import { errorText } from "../connections/errors";
import { formatRows } from "../formatCount";
import type { ConnectionProfile } from "../connections/types";

const props = defineProps<{
  profiles: ConnectionProfile[];
  profileId: string;
}>();
const emit = defineEmits<{ recall: [sql: string, entry: HistoryEntry] }>();

const desktop = historyAvailable();
const history = new QueryHistory(historyApi);
const state = history.state;
const dialog = ref<HTMLDialogElement | null>(null);
const scope = ref("");
const term = ref("");
const busy = ref(false);
const notice = ref("");
const confirming = ref(false);
let debounce: ReturnType<typeof setTimeout> | undefined;

async function open() {
  // The tab's own connection is the history a user is usually after; the
  // select widens it to every connection.
  scope.value = props.profileId;
  term.value = "";
  confirming.value = false;
  notice.value = "";
  await nextTick();
  dialog.value?.showModal();
  if (desktop) void reload();
}
function reload() {
  return history.load(scope.value || null, term.value.trim());
}
function changeScope(event: Event) {
  scope.value = (event.target as HTMLSelectElement).value;
  confirming.value = false;
  void reload();
}
function onFilter(event: Event) {
  term.value = (event.target as HTMLInputElement).value;
  clearTimeout(debounce);
  debounce = setTimeout(() => void reload(), 180);
}
function close() {
  clearTimeout(debounce);
  dialog.value?.close();
}
async function recall(entry: HistoryEntry) {
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    // The preview is cut to keep a page small; a recalled statement is the
    // one that ran, read back in full. The whole entry travels with it: a
    // statement recalled against the wrong database is a trap, and the
    // connection cannot be checked against the entry from its id alone.
    emit("recall", await history.sql(entry.id), entry);
    close();
  } catch (error) {
    notice.value = errorText(error);
  } finally {
    busy.value = false;
  }
}
async function copy(entry: HistoryEntry) {
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    // Started inside the click handler, as the value inspector does: WebKit
    // keeps the gesture's clipboard authorization while the text resolves.
    const text = history.sql(entry.id);
    if (typeof ClipboardItem !== "undefined")
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": text.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        }),
      ]);
    else await navigator.clipboard.writeText(await text);
    notice.value = "Statement copied.";
  } catch (error) {
    notice.value = errorText(error);
  } finally {
    busy.value = false;
  }
}
async function clear() {
  if (busy.value) return;
  busy.value = true;
  confirming.value = false;
  notice.value = "";
  try {
    await history.clear(scope.value || null);
  } finally {
    busy.value = false;
  }
}
function profileName(id: string) {
  return (
    props.profiles.find((profile) => profile.id === id)?.name ??
    "Removed connection"
  );
}
function when(ms: number) {
  return new Date(ms).toLocaleString();
}
onBeforeUnmount(() => clearTimeout(debounce));
defineExpose({ open });
</script>

<template>
  <dialog ref="dialog" class="history-dialog" @cancel.prevent="close">
    <h2>Query history</h2>
    <p v-if="!desktop" class="connection-desktop-note">
      Query history is available in the desktop app.
    </p>
    <template v-else>
      <div class="history-controls">
        <label
          >Connection<select
            aria-label="History connection"
            :value="scope"
            @change="changeScope"
          >
            <option value="">All connections</option>
            <option
              v-for="profile in profiles"
              :key="profile.id"
              :value="profile.id"
            >
              {{ profile.name }}
            </option>
          </select></label
        >
        <label class="history-search"
          >Search<input
            type="search"
            aria-label="Search query history"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Find text in statements"
            :value="term"
            @input="onFilter"
        /></label>
        <button
          class="secondary-button"
          :disabled="busy || !state.entries.length"
          @click="confirming = true"
        >
          Clear…
        </button>
      </div>
      <p v-if="confirming" class="history-confirm" role="alert">
        <span>{{
          scope
            ? `Delete every statement recorded for ${profileName(scope)}?`
            : "Delete every statement recorded for all connections?"
        }}</span>
        <button class="secondary-button" @click="confirming = false">
          Keep history</button
        ><button class="danger-button" @click="clear">Delete</button>
      </p>
      <p v-if="state.error" class="connection-form-error" role="alert">
        {{ state.error }}
      </p>
      <p v-if="notice" class="connection-test-result" role="status">
        {{ notice }}
      </p>
      <div class="history-scroll">
        <ol v-if="state.entries.length" class="history-list">
          <li
            v-for="entry in state.entries"
            :key="entry.id"
            class="history-entry"
          >
            <div class="history-meta">
              <span :class="`history-status status-${entry.status}`">{{
                entry.status
              }}</span>
              <span>{{ profileName(entry.profileId) }}</span>
              <span v-if="entry.database">{{ entry.database }}</span>
              <span>{{ when(entry.startedAtMs) }}</span>
              <span>{{ entry.durationMs }} ms</span>
              <span>{{ formatRows(entry.rowsSeen) }}</span>
            </div>
            <pre class="history-sql">{{ entry.sqlPreview }}</pre>
            <small v-if="entry.sqlTruncated"
              >Statement shortened for this list. Open or copy it for the whole
              text.</small
            >
            <p v-if="entry.errorSummary" class="history-error">
              {{ entry.errorSummary }}
            </p>
            <div class="history-actions">
              <button
                class="secondary-button"
                :disabled="busy"
                @click="recall(entry)"
              >
                Open in new tab</button
              ><button
                class="secondary-button"
                :disabled="busy"
                @click="copy(entry)"
              >
                Copy
              </button>
            </div>
          </li>
        </ol>
        <p v-else-if="!state.loading && !state.error" class="history-empty">
          {{
            term
              ? "No statement here matches that search."
              : "Nothing has been recorded for this connection yet."
          }}
        </p>
        <button
          v-if="state.nextCursor !== null"
          class="secondary-button history-more"
          :disabled="state.loading"
          @click="history.more()"
        >
          {{ state.loading ? "Loading…" : "Load older" }}
        </button>
      </div>
    </template>
    <div class="dialog-actions">
      <button class="secondary-button" @click="close">Close</button>
    </div>
  </dialog>
</template>
