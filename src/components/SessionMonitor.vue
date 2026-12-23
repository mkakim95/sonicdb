<script setup lang="ts">
import ExpandableSql from "./ExpandableSql.vue";
import { useModalDialog } from "../platform/useModalDialog";
import { connectionLabel } from "../connections/aws";
import { writeClipboardText } from "../platform/clipboard";
import { elapsedTime } from "../platform/listNavigation";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import DatabaseDiagnostics from "./DatabaseDiagnostics.vue";
import MonitorTabs from "./MonitorTabs.vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import {
  cancelActiveQuery,
  listActiveQueries,
  type ActiveQuery,
} from "../queries/monitor";

const emit = defineEmits<{
  console: [profile: ConnectionProfile, sql: string];
}>();
const dialog = ref<HTMLDialogElement | null>(null);
const modal = useModalDialog(dialog);
const profile = ref<ConnectionProfile | null>(null);
const queries = ref<ActiveQuery[]>([]);
const loading = ref(false);
const cancelling = ref(false);
const pending = ref<ActiveQuery | null>(null);
const error = ref("");
const notice = ref("");
const view = ref("queries");
const diagnostics = ref<InstanceType<typeof DatabaseDiagnostics> | null>(null);
const automatic = ref(true),
  refreshedAt = ref(""),
  filter = ref(""),
  sort = ref("duration");
const shown = computed(() =>
  queries.value
    .filter((q) =>
      [q.user, q.database, q.query, q.application, q.client, q.id].some(
        (value) =>
          value.toLowerCase().includes(filter.value.trim().toLowerCase()),
      ),
    )
    .sort((a, b) =>
      sort.value === "user"
        ? a.user.localeCompare(b.user)
        : sort.value === "database"
          ? a.database.localeCompare(b.database)
          : b.elapsedMs - a.elapsedMs,
    ),
);
async function copySql(sql: string) {
  const token = generation;
  try {
    await writeClipboardText(Promise.resolve(sql));
    if (token === generation) notice.value = "Displayed SQL copied.";
  } catch (cause) {
    if (token === generation) error.value = errorText(cause);
  }
}
const views = [
  { id: "queries", label: "Active queries" },
  { id: "diagnostics", label: "Diagnostics" },
];
let timer: ReturnType<typeof setInterval> | undefined;
let generation = 0;

async function open(target: ConnectionProfile) {
  clearInterval(timer);
  generation++;
  view.value = "queries";
  profile.value = target;
  queries.value = [];
  automatic.value = true;
  refreshedAt.value = "";
  filter.value = "";
  sort.value = "duration";
  loading.value = false;
  cancelling.value = false;
  pending.value = null;
  error.value = "";
  notice.value = "";
  await nextTick();
  if (!dialog.value?.open) modal.open();
  void refresh();
  timer = setInterval(() => {
    if (automatic.value && document.visibilityState === "visible")
      void refresh();
  }, 3000);
}

function close() {
  clearInterval(timer);
  timer = undefined;
  generation++;
  profile.value = null;
  pending.value = null;
  loading.value = false;
  cancelling.value = false;
  modal.close();
}

/** The monitor closes first, because the console opens behind it. */
function openConsole(sql: string) {
  const target = profile.value;
  if (!target) return;
  close();
  emit("console", target, sql);
}

async function refresh() {
  const target = profile.value;
  if (
    !target ||
    view.value !== "queries" ||
    loading.value ||
    pending.value ||
    cancelling.value
  )
    return;
  const version = generation;
  loading.value = true;
  try {
    const result = await listActiveQueries(target.id, target.targetKey ?? "");
    if (version !== generation) return;
    queries.value = result;
    refreshedAt.value = new Date().toLocaleTimeString();
    error.value = "";
  } catch (cause) {
    if (version !== generation) return;
    queries.value = [];
    error.value = errorText(cause);
  } finally {
    if (version === generation) loading.value = false;
  }
}

function requestCancellation(query: ActiveQuery) {
  if (!profile.value || profile.value.readOnly) return;
  // Discard any poll already in flight so the confirmed row stays in place.
  generation++;
  loading.value = false;
  pending.value = query;
}

function escape() {
  if (cancelling.value || diagnostics.value?.escape()) return;
  if (pending.value) pending.value = null;
  else close();
}

function sameQuery(a: ActiveQuery, b: ActiveQuery) {
  return a.id === b.id && a.startedAt === b.startedAt && a.user === b.user;
}

watch(view, () => {
  generation++;
  pending.value = null;
  loading.value = false;
  cancelling.value = false;
  if (view.value === "queries") void refresh();
});

async function confirmCancellation() {
  const target = profile.value;
  const query = pending.value;
  if (!target || target.readOnly || !query || cancelling.value) return;
  const version = generation;
  cancelling.value = true;
  error.value = "";
  notice.value = "";
  try {
    const sent = await cancelActiveQuery(
      target.id,
      target.targetKey ?? "",
      query,
    );
    if (version !== generation) return;
    notice.value = sent
      ? "Cancellation requested."
      : "That query is no longer active.";
    pending.value = null;
  } catch (cause) {
    if (version !== generation) return;
    error.value = errorText(cause);
  } finally {
    if (version === generation) {
      cancelling.value = false;
      void refresh();
    }
  }
}

onBeforeUnmount(close);
defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog history-dialog session-monitor-dialog"
    aria-labelledby="session-monitor-title"
    @click.self="modal.onBackdrop($event, escape)"
    @cancel.prevent="escape"
  >
    <h2 id="session-monitor-title">Session monitor</h2>
    <button
      type="button"
      class="icon-button utility-close"
      aria-label="Dismiss dialog"
      @click="escape"
    >
      ×
    </button>
    <p class="session-monitor-target">
      {{ profile?.name }} ·
      {{ profile ? connectionLabel(profile) : "" }}
    </p>
    <MonitorTabs
      label="Monitor views"
      :selected="view"
      :options="views"
      @change="view = $event"
    />
    <DatabaseDiagnostics
      ref="diagnostics"
      v-if="view === 'diagnostics' && profile"
      :key="`${profile.id}:${profile.targetKey}`"
      :profile="profile"
      @console="openConsole"
    />
    <section v-else role="tabpanel" aria-label="Active queries">
      <p v-if="profile?.engine === 'clickhouse'" class="session-monitor-hint">
        Shows queries on this ClickHouse server.
      </p>
      <p class="session-monitor-hint">
        SQL may be truncated by the server or the monitor.
      </p>
      <div class="session-monitor-controls">
        <strong
          >{{ queries.length }} active
          {{ queries.length === 1 ? "query" : "queries" }} (up to 200)</strong
        >
        <label
          ><input type="checkbox" v-model="automatic" /> Auto-refresh every 3
          seconds</label
        >
        <span v-if="refreshedAt">Last refreshed: {{ refreshedAt }}</span>
        <label
          >Filter queries
          <input
            class="form-control"
            type="search"
            v-model="filter"
            :disabled="!!pending"
        /></label>
        <label
          >Sort by
          <select class="form-control" v-model="sort" :disabled="!!pending">
            <option value="duration">Duration</option>
            <option value="user">User</option>
            <option value="database">Database</option>
          </select></label
        >
        <button
          class="secondary-button"
          :disabled="loading || cancelling || !!pending"
          @click="refresh"
        >
          {{ loading ? "Refreshing…" : "Refresh" }}
        </button>
      </div>
      <p v-if="error" class="history-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="connection-notice" role="status">{{ notice }}</p>
      <div class="history-scroll session-monitor-scroll">
        <p v-if="loading && !queries.length && !error" class="history-empty">
          Loading active queries…
        </p>
        <p v-else-if="!queries.length && !error" class="history-empty">
          No active queries.
        </p>
        <p v-else-if="!shown.length && !error" class="history-empty">
          No matching queries.
        </p>
        <ul v-else class="session-monitor-list">
          <li
            v-for="query in shown"
            :key="`${query.id}:${query.startedAt}:${query.user}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ query.user || "Unknown user" }}</strong>
              <span v-if="query.database">{{ query.database }}</span>
              <span>{{ elapsedTime(query.elapsedMs) }}</span>
              <span v-if="query.application">{{ query.application }}</span>
              <span v-if="query.client">{{ query.client }}</span>
              <code>{{ query.id }}</code>
            </div>
            <ExpandableSql
              :sql="query.query || 'Query text unavailable'"
              :engine="profile?.engine"
              expand-label="Expand displayed SQL"
            /><button
              v-if="query.query"
              class="secondary-button"
              @click="copySql(query.query)"
            >
              Copy displayed SQL
            </button>
            <div
              v-if="!profile?.readOnly && pending && sameQuery(query, pending)"
              class="session-monitor-confirm"
            >
              <span>{{
                query.user
                  ? `Cancel this query from ${query.user}?`
                  : "Cancel this query?"
              }}</span>
              <button
                class="secondary-button"
                :disabled="cancelling"
                @click="pending = null"
              >
                Keep running
              </button>
              <button
                class="danger-button"
                :disabled="cancelling"
                @click="confirmCancellation"
              >
                {{ cancelling ? "Canceling…" : "Confirm cancellation" }}
              </button>
            </div>
            <button
              v-else-if="profile && !profile.readOnly"
              class="secondary-button"
              aria-label="Cancel query"
              :disabled="!query.id || cancelling"
              @click="requestCancellation(query)"
            >
              Cancel query
            </button>
          </li>
        </ul>
      </div>
    </section>
    <div class="dialog-actions">
      <button class="secondary-button" @click="close">Close</button>
    </div>
  </dialog>
</template>
