<script setup lang="ts">
import { invokeCommand } from "../ipc/commands";
import { navigateSqlRow, elapsedTime } from "../platform/listNavigation";
import ExpandableSql from "./ExpandableSql.vue";
import { useModalDialog } from "../platform/useModalDialog";
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import {
  QueryHistory,
  historyApi,
  historyAvailable,
  type HistoryEntry,
  type HistoryStatus,
} from "../queries/history";
import { errorText } from "../connections/errors";
import { writeClipboardText } from "../platform/clipboard";
import { formatRows } from "../formatCount";
import type { ConnectionProfile } from "../connections/types";

const props = defineProps<{
  profiles: ConnectionProfile[];
  profileId: string;
}>();
const emit = defineEmits<{
  insert: [sql: string];
  recall: [sql: string, entry: HistoryEntry];
  save: [sql: string, entry: HistoryEntry];
}>();

const desktop = historyAvailable();
const history = new QueryHistory(historyApi);
const state = history.state;
const dialog = ref<HTMLDialogElement | null>(null);
const modal = useModalDialog(dialog);
const scope = ref("");
const term = ref("");
const status = ref("");
const labels: Record<string, string> = {
  completed: "Completed",
  failed: "Failed",
  timedOut: "Timed out",
  cancelled: "Canceled",
  truncated: "Truncated",
};
const shown = computed(() =>
  state.entries.filter(
    (entry) => !status.value || status.value === entry.status,
  ),
);
const busy = ref(false);
const notice = ref("");
const confirming = ref(false);
const retention = ref<number>();
const proposed = ref<number>();
async function retentionDays(days?: number) {
  const token = lifecycle;
  if (days) busy.value = true;
  try {
    const value = await invokeCommand("query_history_retention", { days });
    if (token !== lifecycle) return;
    retention.value = value;
    proposed.value = undefined;
    if (days) await reload();
  } catch (error) {
    if (token === lifecycle) notice.value = errorText(error);
  } finally {
    if (days && token === lifecycle) busy.value = false;
  }
}
let debounce: ReturnType<typeof setTimeout> | undefined;
let lifecycle = 0;

async function open() {
  lifecycle++;
  busy.value = false;
  // The tab's own connection is the history a user is usually after; the
  // select widens it to every connection.
  scope.value = props.profileId;
  term.value = "";
  status.value = "";
  confirming.value = false;
  notice.value = "";
  await nextTick();
  modal.open();
  retention.value = proposed.value = undefined;
  if (desktop) {
    void reload();
    void retentionDays();
  }
}
function reload() {
  return history.load(
    scope.value || null,
    term.value.trim(),
    (status.value || undefined) as HistoryStatus | undefined,
  );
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
function escape() {
  if (proposed.value) proposed.value = undefined;
  else if (confirming.value) confirming.value = false;
  else close();
}
function close() {
  lifecycle++;
  busy.value = false;
  clearTimeout(debounce);
  modal.close();
}
async function recall(entry: HistoryEntry, insert = false) {
  const token = lifecycle;
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    // The preview is cut to keep a page small; a recalled statement is the
    // one that ran, read back in full. The whole entry travels with it: a
    // statement recalled against the wrong database is a trap, and the
    // connection cannot be checked against the entry from its id alone.
    const sql = await history.sql(entry.id);
    if (token !== lifecycle) return;
    close();
    if (insert) emit("insert", sql);
    else emit("recall", sql, entry);
  } catch (error) {
    if (token === lifecycle) notice.value = errorText(error);
  } finally {
    if (token === lifecycle) busy.value = false;
  }
}
async function save(entry: HistoryEntry) {
  const token = lifecycle;
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    const sql = await history.sql(entry.id);
    if (token !== lifecycle) return;
    close();
    emit("save", sql, entry);
  } catch (error) {
    if (token === lifecycle) notice.value = errorText(error);
  } finally {
    if (token === lifecycle) busy.value = false;
  }
}
async function copy(entry: HistoryEntry) {
  const token = lifecycle;
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  try {
    const text = history.sql(entry.id);
    await writeClipboardText(text);
    if (token !== lifecycle) return;
    notice.value = "Statement copied.";
  } catch (error) {
    if (token === lifecycle) notice.value = errorText(error);
  } finally {
    if (token === lifecycle) busy.value = false;
  }
}
async function clear() {
  const token = lifecycle;
  if (busy.value) return;
  busy.value = true;
  confirming.value = false;
  notice.value = "";
  try {
    await history.clear(scope.value || null);
  } finally {
    if (token === lifecycle) busy.value = false;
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
onBeforeUnmount(() => {
  lifecycle++;
  clearTimeout(debounce);
});
defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog history-dialog"
    aria-labelledby="history-title"
    @click.self="modal.onBackdrop($event, escape)"
    @cancel.prevent="escape"
  >
    <h2 id="history-title">Query history</h2>
    <button
      type="button"
      class="icon-button utility-close"
      aria-label="Dismiss dialog"
      @click="escape"
    >
      ×
    </button>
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
            autofocus
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Find text in statements"
            :value="term"
            @input="onFilter"
        /></label>
        <label v-if="retention"
          >Keep history for
          <select
            aria-label="History retention for all connections"
            :disabled="busy || confirming"
            :value="proposed ?? retention"
            @change="
              proposed =
                Number(($event.target as HTMLSelectElement).value) === retention
                  ? undefined
                  : Number(($event.target as HTMLSelectElement).value)
            "
          >
            <option
              v-for="days in [1, 7, 30, 90, 180, 365]"
              :key="days"
              :value="days"
            >
              {{ days }} {{ days === 1 ? "day" : "days" }}
            </option>
          </select>
        </label>
        <button
          class="secondary-button"
          :disabled="busy || !!proposed || !state.entries.length"
          @click="confirming = true"
        >
          Clear…
        </button>
      </div>
      <p
        v-if="proposed && proposed !== retention"
        class="history-confirm"
        role="alert"
      >
        Apply to all connections? Older entries will be permanently deleted.
        <button
          class="secondary-button"
          :disabled="busy"
          @click="proposed = undefined"
        >
          Cancel
        </button>
        <button
          class="danger-button"
          :disabled="busy"
          @click="retentionDays(proposed)"
        >
          Apply retention
        </button>
      </p>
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
      <div class="history-filters" aria-label="Filter by status">
        <button
          v-for="key in ['', ...Object.keys(labels)]"
          :key="key"
          class="secondary-button"
          :aria-pressed="status === key"
          @click="
            status = key;
            reload();
          "
        >
          {{ labels[key] ?? "All statuses" }}
        </button>
      </div>
      <div class="history-scroll">
        <ol v-if="shown.length" class="history-list">
          <li
            v-for="entry in shown"
            tabindex="0"
            @keydown="
              navigateSqlRow(
                $event,
                () => recall(entry),
                () => copy(entry),
              )
            "
            :key="entry.id"
            class="history-entry"
          >
            <div class="history-meta">
              <span :class="`history-status status-${entry.status}`">{{
                labels[entry.status] ?? entry.status
              }}</span>
              <span>{{ profileName(entry.profileId) }}</span>
              <span v-if="entry.database">{{ entry.database }}</span>
              <span>{{ when(entry.startedAtMs) }}</span>
              <span>{{ elapsedTime(entry.durationMs) }}</span>
              <span>{{ formatRows(entry.rowsSeen) }}</span>
            </div>
            <ExpandableSql
              :sql="entry.sqlPreview"
              :engine="profiles.find((p) => p.id === entry.profileId)?.engine"
              :full="
                entry.sqlTruncated ? () => history.sql(entry.id) : undefined
              "
            />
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
                @click="recall(entry, true)"
              >
                Insert in current tab</button
              ><button
                class="secondary-button"
                :disabled="busy"
                @click="copy(entry)"
              >
                Copy
              </button>
              <button
                class="secondary-button"
                :disabled="busy"
                @click="save(entry)"
              >
                Save…
              </button>
            </div>
          </li>
        </ol>
        <p v-else-if="!state.loading && !state.error" class="history-empty">
          {{
            term || status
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
