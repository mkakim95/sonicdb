<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ConnectionProfile } from "../connections/types";
import { errorText } from "../connections/errors";
import {
  cancelActiveQuery,
  databaseDiagnostics,
  terminateSession,
  type DatabaseDiagnostics,
  type DiagnosticOrder,
  type DiagnosticSection,
} from "../queries/monitor";
import { statementTime, terminable } from "../queries/postgresDiagnostics";
import type { TerminationOutcome } from "../ipc/generated/TerminationOutcome";
import { formatByteCount } from "../queries/analysis";
import { formatCount } from "../formatCount";
import MonitorTabs from "./MonitorTabs.vue";
import PostgresDiagnostics from "./PostgresDiagnostics.vue";
import RedshiftDiagnostics from "./RedshiftDiagnostics.vue";

const props = defineProps<{ profile: ConnectionProfile }>();
const emit = defineEmits<{ console: [sql: string] }>();
const options = computed<{ id: DiagnosticSection; label: string }[]>(() => {
  switch (props.profile.engine) {
    case "postgresql":
      return [
        { id: "blocking", label: "Blocking sessions" },
        { id: "transactions", label: "Long transactions" },
        { id: "slowQueries", label: "Slow queries" },
        { id: "tables", label: "Tables" },
      ];
    case "redshift":
      return [
        { id: "redshiftLocks", label: "Lock contention" },
        { id: "redshiftTableHealth", label: "Table health" },
        { id: "redshiftPerformance", label: "Query performance" },
        { id: "redshiftLoadErrors", label: "Load errors" },
      ];
    case "clickhouse":
      return [
        { id: "mutations", label: "Mutations" },
        { id: "merges", label: "Merges" },
        { id: "replicas", label: "Replicas" },
      ];
  }
});
const section = ref<DiagnosticSection>(options.value[0]!.id);
// Sections with an order are expensive to read, so they refresh on demand.
const orderOptions: Partial<
  Record<DiagnosticSection, { id: DiagnosticOrder; label: string }[]>
> = {
  slowQueries: [
    { id: "totalTime", label: "Total time" },
    { id: "meanTime", label: "Mean time" },
    { id: "calls", label: "Calls" },
  ],
  tables: [
    { id: "size", label: "Size" },
    { id: "deadRows", label: "Dead rows" },
  ],
};
const orders = ref<Partial<Record<DiagnosticSection, DiagnosticOrder>>>({
  slowQueries: "totalTime",
  tables: "size",
});
const manual = computed(() => !!orderOptions[section.value]);
const snapshot = ref<DatabaseDiagnostics | null>(null);
const loading = ref(false);
type SessionTarget = {
  pid: string;
  state: string;
  user: string;
  startedAt: string | null;
  backendStartedAt: string | null;
  transactionStartedAt: string | null;
};
type SessionAction = "cancel" | "terminate";
const pending = ref<{ action: SessionAction; session: SessionTarget } | null>(
    null,
  ),
  acting = ref(false),
  notice = ref("");
const terminationNotice: Record<TerminationOutcome, string> = {
  requested:
    "Termination requested. PostgreSQL rolls back any open transaction.",
  sessionChanged:
    "That session has ended or started another transaction. Nothing was terminated.",
  notPermitted: "This account cannot terminate that session.",
};
function eligible(s: SessionTarget) {
  return (
    !props.profile.readOnly &&
    s.state === "active" &&
    !!s.user &&
    !!s.startedAt &&
    /^[1-9]\d*$/.test(s.pid)
  );
}
function allowed(action: SessionAction, s: SessionTarget) {
  return action === "cancel"
    ? eligible(s)
    : terminable(s, props.profile.readOnly);
}
function request(action: SessionAction, session: SessionTarget) {
  if (!allowed(action, session)) return;
  generation++;
  loading.value = false;
  pending.value = { action, session };
  notice.value = "";
}
function escape() {
  if (!pending.value) return false;
  if (!acting.value) pending.value = null;
  return true;
}
defineExpose({ escape });
async function cancel(s: SessionTarget) {
  const sent = await cancelActiveQuery(
    props.profile.id,
    props.profile.targetKey ?? "",
    {
      id: s.pid,
      user: s.user,
      startedAt: s.startedAt ?? "",
      client: "",
      clientPort: 0,
    },
  );
  return sent ? "Cancellation requested." : "That query is no longer active.";
}
async function terminate(s: SessionTarget) {
  const outcome = await terminateSession(
    props.profile.id,
    props.profile.targetKey ?? "",
    {
      pid: s.pid,
      user: s.user,
      backendStartedAt: s.backendStartedAt ?? "",
      transactionStartedAt: s.transactionStartedAt,
    },
  );
  return terminationNotice[outcome];
}
async function confirm() {
  const target = pending.value;
  if (!target || !allowed(target.action, target.session) || acting.value)
    return;
  const token = generation;
  acting.value = true;
  try {
    const message = await (target.action === "cancel" ? cancel : terminate)(
      target.session,
    );
    if (token !== generation) return;
    pending.value = null;
    notice.value = message;
    void refresh();
  } catch (cause) {
    if (token === generation) notice.value = errorText(cause);
  } finally {
    acting.value = false;
  }
}
const error = ref("");
const automatic = ref(true);
const refreshedAt = ref("");
let generation = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const data = computed(() => snapshot.value?.data);
const sessions = computed(() =>
  data.value?.kind === "blocking" || data.value?.kind === "transactions"
    ? data.value.rows
    : [],
);
const emptyText: Partial<Record<DiagnosticSection, string>> = {
  blocking: "No blocked sessions visible to this account.",
  redshiftLocks: "No waiting locks visible to this account.",
  transactions:
    "No transactions older than one minute visible to this account.",
  mutations: "No unfinished mutations.",
  merges: "No running merges.",
  replicas: "No replicated tables are visible on this server.",
};
const sessionsHint =
  "Server-wide sessions visible to this account. Long transactions have been open for at least one minute.";
const statementsHint = computed(() => {
  const collected =
    data.value?.kind === "slowQueries" ? data.value.rows.collectingForMs : null;
  return (
    "Statements recorded by pg_stat_statements in this database." +
    (collected === null ? "" : ` Collected for ${statementTime(collected)}.`)
  );
});
const postgresHint = computed<Partial<Record<DiagnosticSection, string>>>(
  () => ({
    blocking: sessionsHint,
    transactions: sessionsHint,
    slowQueries: statementsHint.value,
    tables:
      "Tables and materialized views in this database. Row counts are PostgreSQL estimates.",
  }),
);
const redshiftHint: Partial<Record<DiagnosticSection, string>> = {
  redshiftLocks:
    "Shows waiting locks and visible granted locks on the same relations.",
  redshiftTableHealth:
    "Shows non-empty tables and materialized views in this database, largest first. Row counts include rows marked for deletion until vacuumed.",
  redshiftPerformance:
    "Shows query timings and optimizer alerts from the last 24 hours in this database.",
  redshiftLoadErrors:
    "Shows COPY errors from the last 24 hours in this database.",
};

async function refresh() {
  if (loading.value || pending.value) return;
  const version = ++generation;
  loading.value = true;
  error.value = "";
  try {
    const result = await databaseDiagnostics(
      props.profile.id,
      props.profile.targetKey ?? "",
      section.value,
      orders.value[section.value],
    );
    if (version !== generation) return;
    snapshot.value = result;
    refreshedAt.value = new Date().toLocaleTimeString();
  } catch (cause) {
    if (version !== generation) return;
    snapshot.value = null;
    refreshedAt.value = "";
    error.value = errorText(cause);
  } finally {
    if (version === generation) loading.value = false;
  }
}
watch([section, () => orders.value[section.value]], () => {
  generation++;
  loading.value = false;
  snapshot.value = null;
  refreshedAt.value = "";
  void refresh();
});
function select(id: string) {
  if (!acting.value) {
    pending.value = null;
    notice.value = "";
    section.value = id as DiagnosticSection;
  }
}
function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => {
    if (
      automatic.value &&
      !manual.value &&
      document.visibilityState === "visible"
    )
      void refresh();
  }, 5000);
});
onBeforeUnmount(() => {
  generation++;
  clearInterval(timer);
});
</script>
<template>
  <section role="tabpanel" aria-label="Diagnostics">
    <MonitorTabs
      label="Diagnostic sections"
      :selected="section"
      :options="options"
      @change="select"
    />
    <p class="session-monitor-hint">
      {{
        profile.engine === "postgresql"
          ? postgresHint[section]
          : profile.engine === "redshift"
            ? redshiftHint[section]
            : "Reads system tables on this server. Visibility depends on this account’s privileges; cluster-wide coverage is not implied."
      }}
    </p>
    <div class="session-monitor-controls">
      <label v-if="manual"
        >Sort by
        <select v-model="orders[section]" class="form-control">
          <option
            v-for="option in orderOptions[section]"
            :key="option.id"
            :value="option.id"
          >
            {{ option.label }}
          </option>
        </select></label
      >
      <label v-else class="monitor-auto"
        ><input v-model="automatic" type="checkbox" />Auto-refresh every 5
        seconds</label
      >
      <span v-if="refreshedAt && !loading"
        >Last refreshed: {{ refreshedAt }}</span
      >
      <button
        class="secondary-button"
        :disabled="loading || !!pending"
        @click="refresh"
      >
        {{ loading ? "Refreshing…" : "Refresh" }}
      </button>
    </div>
    <p v-if="pending && !profile.readOnly" class="history-confirm" role="alert">
      <template v-if="pending.action === 'cancel'">
        <span
          >Cancel the query from {{ pending.session.user }} (PID
          {{ pending.session.pid }})?</span
        ><button class="secondary-button" :disabled="acting" @click="escape">
          Keep running</button
        ><button class="danger-button" :disabled="acting" @click="confirm">
          {{ acting ? "Canceling…" : "Confirm cancellation" }}
        </button>
      </template>
      <template v-else>
        <span
          >Terminate the session from {{ pending.session.user }} (PID
          {{ pending.session.pid }})? Its connection closes and any open
          transaction is rolled back.</span
        ><button class="secondary-button" :disabled="acting" @click="escape">
          Keep session</button
        ><button class="danger-button" :disabled="acting" @click="confirm">
          {{ acting ? "Terminating…" : "Terminate session" }}
        </button>
      </template>
    </p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="error" class="history-error" role="alert">{{ error }}</p>
    <p
      v-if="snapshot?.limitedVisibility"
      class="session-monitor-hint"
      role="status"
    >
      {{
        section === "redshiftPerformance" || section === "redshiftLoadErrors"
          ? "Limited visibility: Redshift may hide records from other users."
          : section === "slowQueries"
            ? "Limited visibility: query text from other users is hidden."
            : "Limited visibility: other users’ sessions may be hidden. Results cover only sessions this account can inspect."
      }}
    </p>
    <p v-if="snapshot?.truncated" class="session-monitor-hint" role="status">
      More rows are available. Showing the first 100.
    </p>
    <div class="history-scroll session-monitor-scroll">
      <p v-if="loading && !snapshot" class="history-empty" role="status">
        Loading diagnostics…
      </p>
      <template v-else-if="data && !error">
        <RedshiftDiagnostics
          v-if="
            data.kind === 'redshiftTableHealth' ||
            data.kind === 'redshiftPerformance' ||
            data.kind === 'redshiftLoadErrors'
          "
          :data="data"
        />
        <PostgresDiagnostics
          v-else-if="data.kind === 'slowQueries' || data.kind === 'tables'"
          :data="data"
          @console="emit('console', $event)"
        />
        <p v-else-if="!data.rows.length" class="history-empty">
          {{ emptyText[section] }}
        </p>
        <ul
          v-else-if="data.kind === 'blocking' || data.kind === 'transactions'"
          class="session-monitor-list"
        >
          <li
            v-for="session in sessions"
            :key="session.pid"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ session.user || "Unknown user" }}</strong
              ><span>{{ session.database }}</span
              ><span>{{ session.application }}</span
              ><span>{{ session.state }}</span
              ><code>PID {{ session.pid }}</code>
            </div>
            <div class="monitor-metrics">
              <span v-if="session.transactionAgeMs !== null"
                >Transaction age: {{ duration(session.transactionAgeMs) }}</span
              >
              <span v-if="session.queryAgeMs !== null"
                >{{
                  session.state === "active" ? "Query age" : "Last query age"
                }}: {{ duration(session.queryAgeMs) }}</span
              >
              <span v-if="session.waitEventType"
                >{{ session.waitEventType
                }}<template v-if="session.waitEvent">
                  · {{ session.waitEvent }}</template
                ></span
              >
              <span v-if="session.client">{{ session.client }}</span>
            </div>
            <pre class="session-monitor-sql">{{
              session.query || "Query text unavailable"
            }}</pre>
            <div class="monitor-actions">
              <button
                v-if="eligible(session)"
                class="secondary-button"
                :disabled="!!pending"
                @click="request('cancel', session)"
              >
                Cancel query
              </button>
              <button
                v-if="
                  data.kind === 'transactions' &&
                  terminable(session, profile.readOnly)
                "
                class="secondary-button"
                :disabled="!!pending"
                @click="request('terminate', session)"
              >
                Terminate session
              </button>
            </div>
            <div
              v-for="blocker in session.blockers"
              :key="blocker.pid"
              class="monitor-blocker"
            >
              <strong
                >Blocked by PID {{ blocker.pid }} ·
                {{ blocker.user || "Unknown user" }} ·
                {{ blocker.state }}</strong
              >
              <pre v-if="blocker.query" class="session-monitor-sql">{{
                blocker.query
              }}</pre>
              <div class="monitor-actions">
                <button
                  v-if="eligible(blocker)"
                  class="secondary-button"
                  :disabled="!!pending"
                  @click="request('cancel', blocker)"
                >
                  Cancel blocking query
                </button>
                <button
                  v-if="terminable(blocker, profile.readOnly)"
                  class="secondary-button"
                  :disabled="!!pending"
                  @click="request('terminate', blocker)"
                >
                  Terminate session
                </button>
              </div>
            </div>
            <p
              v-if="session.blockerCount > session.blockers.length"
              class="session-monitor-hint"
            >
              Showing {{ session.blockers.length }} of
              {{ session.blockerCount }} blockers.
            </p>
            <p
              v-if="data.kind === 'blocking' && !session.blockerCount"
              class="session-monitor-hint"
            >
              The blocking session may have finished since this snapshot began.
            </p>
          </li>
        </ul>
        <ul
          v-else-if="data.kind === 'redshiftLocks'"
          class="session-monitor-list"
        >
          <li
            v-for="(lock, index) in data.rows"
            :key="`${lock.pid}:${lock.transactionId}:${index}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong class="lock-status" :class="{ waiting: !lock.granted }">{{
                lock.granted ? "Granted" : "Waiting"
              }}</strong>
              <span>PID {{ lock.pid }}</span>
              <span>{{ lock.user || "Unknown user" }}</span>
              <span v-if="lock.database">{{ lock.database }}</span>
            </div>
            <div class="monitor-metrics">
              <span>Transaction {{ lock.transactionId }}</span>
              <span>{{ lock.mode }}</span>
              <span v-if="lock.relationId">Relation {{ lock.relationId }}</span>
              <span v-else>{{ lock.objectType }}</span>
              <span v-if="lock.startedAt">Started {{ lock.startedAt }}</span>
            </div>
          </li>
        </ul>
        <ul v-else-if="data.kind === 'mutations'" class="session-monitor-list">
          <li
            v-for="mutation in data.rows"
            :key="`${mutation.database}:${mutation.table}:${mutation.id}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ mutation.database }}.{{ mutation.table }}</strong
              ><span>{{ mutation.createdAt }}</span
              ><code>{{ mutation.id }}</code>
            </div>
            <p class="monitor-metrics">
              Parts remaining: {{ formatCount(mutation.partsToDo) }}
            </p>
            <pre class="session-monitor-sql">{{ mutation.command }}</pre>
            <p v-if="mutation.partsToDo === '0'" class="session-monitor-hint">
              Mutation is not finished, even when no parts remain.
            </p>
            <p v-if="mutation.latestFailedPart" class="session-monitor-hint">
              Last failed part: {{ mutation.latestFailedPart }}
            </p>
            <pre v-if="mutation.latestFailReason" class="monitor-issue">{{
              mutation.latestFailReason
            }}</pre>
          </li>
        </ul>
        <ul v-else-if="data.kind === 'merges'" class="session-monitor-list">
          <li
            v-for="merge in data.rows"
            :key="`${merge.database}:${merge.table}:${merge.resultPart}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ merge.database }}.{{ merge.table }}</strong
              ><span>{{ merge.isMutation ? "Part mutation" : "Merge" }}</span
              ><span>{{ duration(merge.elapsedMs) }}</span
              ><code>{{ merge.resultPart }}</code>
            </div>
            <div class="monitor-progress">
              <progress
                :value="merge.progress"
                max="1"
                aria-label="Merge progress"
              /><span>{{ (merge.progress * 100).toFixed(1) }}%</span>
            </div>
            <div class="monitor-metrics">
              <span>Parts: {{ formatCount(merge.parts) }}</span
              ><span
                >Compressed size: {{ formatByteCount(merge.sizeBytes) }}</span
              ><span>Memory: {{ formatByteCount(merge.memoryBytes) }}</span>
            </div>
          </li>
        </ul>
        <ul v-else-if="data.kind === 'replicas'" class="session-monitor-list">
          <li
            v-for="replica in data.rows"
            :key="`${replica.database}:${replica.table}:${replica.replica}`"
            class="session-monitor-entry"
          >
            <div class="session-monitor-meta">
              <strong>{{ replica.database }}.{{ replica.table }}</strong
              ><span>{{ replica.replica }}</span
              ><span :class="{ 'monitor-issue-text': replica.readOnly }">{{
                replica.readOnly ? "Read-only replica" : "Writable replica"
              }}</span
              ><span v-if="replica.sessionExpired" class="monitor-issue-text"
                >Keeper session expired</span
              >
            </div>
            <div class="monitor-metrics">
              <span>Queue size: {{ formatCount(replica.queueSize) }}</span
              ><span
                >Replication delay:
                {{ formatCount(replica.delaySeconds) }}s</span
              ><span
                >Active replicas: {{ formatCount(replica.activeReplicas) }} /
                {{ formatCount(replica.totalReplicas) }}</span
              >
            </div>
            <pre v-if="replica.lastQueueError" class="monitor-issue">{{
              replica.lastQueueError
            }}</pre>
            <pre v-if="replica.keeperError" class="monitor-issue">{{
              replica.keeperError
            }}</pre>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>
