<script setup lang="ts">
import { connectionLabel } from "../connections/aws";
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import DatabaseDiagnostics from "./DatabaseDiagnostics.vue";
import MonitorTabs from "./MonitorTabs.vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import {
  cancelActiveQuery,
  listActiveQueries,
  type ActiveQuery,
} from "../queries/monitor";

const dialog = ref<HTMLDialogElement | null>(null);
const profile = ref<ConnectionProfile | null>(null);
const queries = ref<ActiveQuery[]>([]);
const loading = ref(false);
const cancelling = ref(false);
const pending = ref<ActiveQuery | null>(null);
const error = ref("");
const notice = ref("");
const view = ref("queries");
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
  loading.value = false;
  cancelling.value = false;
  pending.value = null;
  error.value = "";
  notice.value = "";
  await nextTick();
  if (!dialog.value?.open) dialog.value?.showModal();
  void refresh();
  timer = setInterval(() => void refresh(), 3000);
}

function close() {
  clearInterval(timer);
  timer = undefined;
  generation++;
  profile.value = null;
  pending.value = null;
  loading.value = false;
  cancelling.value = false;
  dialog.value?.close();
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
  // Discard any poll already in flight so the confirmed row stays in place.
  generation++;
  loading.value = false;
  pending.value = query;
}

function escape() {
  if (cancelling.value) return;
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
  if (!target || !query || cancelling.value) return;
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

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

onBeforeUnmount(close);
defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="history-dialog session-monitor-dialog"
    aria-labelledby="session-monitor-title"
    @cancel.prevent="escape"
  >
    <h2 id="session-monitor-title">Database monitor</h2>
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
      v-if="view === 'diagnostics' && profile"
      :key="`${profile.id}:${profile.targetKey}`"
      :profile="profile"
    />
    <section v-else role="tabpanel" aria-label="Active queries">
      <p v-if="profile?.engine === 'clickhouse'" class="session-monitor-hint">
        Shows queries on this ClickHouse server.
      </p>
      <div class="session-monitor-controls">
        <span>Up to 200 running queries</span>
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
        <ul v-else class="session-monitor-list">
          <li
            v-for="query in queries"
            :key="`${query.id}:${query.startedAt}:${query.user}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ query.user || "Unknown user" }}</strong>
              <span v-if="query.database">{{ query.database }}</span>
              <span>{{ duration(query.elapsedMs) }}</span>
              <span v-if="query.application">{{ query.application }}</span>
              <span v-if="query.client">{{ query.client }}</span>
              <code>{{ query.id }}</code>
            </div>
            <pre class="session-monitor-sql">{{
              query.query || "Query text unavailable"
            }}</pre>
            <div
              v-if="pending && sameQuery(query, pending)"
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
                {{ cancelling ? "Cancelling…" : "Confirm cancellation" }}
              </button>
            </div>
            <button
              v-else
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
