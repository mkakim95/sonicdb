<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import DatabaseMenu from "./DatabaseMenu.vue";
import type { ConnectionProfile } from "../connections/types";
import type { QueryTab } from "../queries/sessions";
import {
  canRunQuery,
  DEFAULT_WARN_AFTER_SECONDS,
  sessionLabel,
  sessionState,
  transactionStatus,
  warnAfterSeconds,
} from "../queries/status";

const WARN_AFTER_KEY = "transaction-warning-seconds";
const props = defineProps<{
  session: QueryTab;
  profiles: ConnectionProfile[];
  desktop: boolean;
  hasSql: boolean;
  /** The databases of the chosen connection's server the tab could run in. */
  databases: string[];
  databasesLoading: boolean;
  /** The database the tab runs in, the profile's own when it names none. */
  database: string;
  /**
   * Why the database cannot be changed here, when it cannot. A table the tree
   * opened lives in one database, and its statement names it there.
   */
  databaseLock?: string;
}>();
const emit = defineEmits<{
  select: [id: string];
  database: [name: string];
  loadDatabases: [];
  run: [];
  cancel: [];
  disconnect: [];
  history: [];
}>();
const disconnectDialog = ref<HTMLDialogElement | null>(null);
const switchDialog = ref<HTMLDialogElement | null>(null);
/** The requested connection or database waiting on an open transaction. */
const pendingSwitch = ref<{
  kind: "connection" | "database";
  value: string;
  label: string;
  current: string;
} | null>(null);
// The same predicate the keyboard runs on, so the shortcut and the button are
// available at exactly the same moments.
const canRun = computed(() =>
  canRunQuery(props.session, props.desktop, props.hasSql),
);
const now = ref(Date.now());
// WebKit can cache missing inherited theme variables when a native select
// is created in a detached subtree. Insert it once the workbench is mounted.
const mounted = ref(false);
const warning = ref(DEFAULT_WARN_AFTER_SECONDS);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  mounted.value = true;
  warning.value = warnAfterSeconds(localStorage.getItem(WARN_AFTER_KEY));
  // Only a transaction has a clock to advance. Reading `now` during render
  // makes it a dependency of this component, so ticking it with no block open
  // re-renders the toolbar once a second to draw the same text.
  timer = setInterval(() => {
    if (props.session.snapshot?.transactionStartedAt) now.value = Date.now();
  }, 1000);
});
onBeforeUnmount(() => clearInterval(timer));
const transaction = computed(() =>
  transactionStatus(props.session, now.value, warning.value),
);
function saveWarning(event: Event) {
  warning.value = warnAfterSeconds((event.target as HTMLInputElement).value);
  localStorage.setItem(WARN_AFTER_KEY, String(warning.value));
}
// Connecting reservations carry no capabilities yet; their engine is a placeholder.
const established = computed(
  () => props.session.bound && !!props.session.snapshot?.capabilities.length,
);
const engine = computed(() =>
  established.value
    ? props.session.snapshot?.engine
    : (props.profiles.find((p) => p.id === props.session.profileId)?.engine ??
      props.session.snapshot?.engine),
);
/**
 * Choosing another database reconnects a bound tab, which rolls back whatever
 * its session holds open — so that, and only that, is asked about first.
 */
function chooseDatabase(name: string) {
  requestSwitch({
    kind: "database",
    value: name,
    label: name,
    current: props.database,
  });
}
function chooseConnection(profileId: string) {
  const currentProfile = props.profiles.find(
    (profile) => profile.id === props.session.profileId,
  );
  const targetProfile = props.profiles.find(
    (profile) => profile.id === profileId,
  );
  requestSwitch({
    kind: "connection",
    value: profileId,
    label: targetProfile?.name ?? "no connection",
    current: currentProfile?.name ?? "this connection",
  });
}
function changeConnection(event: Event) {
  const select = event.target as HTMLSelectElement;
  chooseConnection(select.value);
  // Keep the current profile selected while a transaction confirmation or
  // the asynchronous session close is in progress.
  select.value = props.session.profileId;
}
function requestSwitch(target: NonNullable<typeof pendingSwitch.value>) {
  const openTransaction =
    props.session.bound &&
    props.session.snapshot?.connected !== false &&
    (props.session.snapshot?.transaction ?? "none") !== "none";
  if (!openTransaction) return applySwitch(target);
  pendingSwitch.value = target;
  switchDialog.value?.showModal();
}
function applySwitch(target: NonNullable<typeof pendingSwitch.value>) {
  if (target.kind === "database") emit("database", target.value);
  else emit("select", target.value);
}
function confirmSwitch() {
  switchDialog.value?.close();
  const target = pendingSwitch.value;
  pendingSwitch.value = null;
  if (target) applySwitch(target);
}
function cancelSwitch() {
  switchDialog.value?.close();
  pendingSwitch.value = null;
}
const manualTransactions = computed(() =>
  established.value
    ? props.session.snapshot?.capabilities.includes("manualTransactions")
    : engine.value === "postgresql",
);
</script>
<template>
  <div class="editor-toolbar query-controls">
    <select
      v-if="mounted"
      aria-label="Query connection"
      :value="session.profileId"
      :disabled="!desktop || session.closing"
      @change="changeConnection"
    >
      <option value="">Select connection</option>
      <option
        v-if="
          session.profileId && !profiles.some((p) => p.id === session.profileId)
        "
        :value="session.profileId"
      >
        Removed profile
      </option>
      <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
        {{ profile.name }}
      </option>
    </select>
    <span class="dialect-label">{{
      engine === "postgresql"
        ? "PostgreSQL"
        : engine === "clickhouse"
          ? "ClickHouse"
          : "SQL"
    }}</span>
    <!-- The database is chosen beside the connection, as DataGrip's console
         toolbar does: a tab can run in any database of its server, and this
         is also what says which one it is in. -->
    <DatabaseMenu
      v-if="session.profileId && database"
      :current="database"
      :databases="databases"
      :loading="databasesLoading"
      :disabled="!desktop || session.busy || session.closing"
      :lock="databaseLock"
      @load="emit('loadDatabases')"
      @choose="chooseDatabase"
    />
    <span role="status">{{ sessionLabel(sessionState(session)) }}</span>
    <div class="toolbar-right">
      <span v-if="!desktop" class="connection-hint"
        >Run queries in the desktop app</span
      >
      <button
        v-if="QUERY_HISTORY_VISIBLE"
        class="secondary-button"
        @click="emit('history')"
      >
        History
      </button>
      <button
        v-if="session.bound"
        class="secondary-button"
        :disabled="session.closing"
        @click="disconnectDialog?.showModal()"
      >
        Disconnect
      </button>
      <button
        v-if="session.busy"
        class="secondary-button"
        :disabled="session.cancelling || session.closing"
        @click="emit('cancel')"
      >
        Cancel query
      </button>
      <button
        class="run-button"
        aria-label="Run query"
        title="Run statement (⌘/Ctrl+Enter); run all (⇧⌘/Ctrl+Enter)"
        :disabled="!canRun"
        @click="emit('run')"
      >
        ▶ Run
      </button>
    </div>
  </div>
  <div
    v-if="
      session.bound &&
      (manualTransactions ||
        (!session.busy && session.snapshot?.connected === false))
    "
    class="session-details"
  >
    <span v-if="!session.busy && session.snapshot?.connected === false"
      >Session state was lost. Disconnect before running again.</span
    >
    <template v-if="manualTransactions">
      <span :class="{ 'transaction-warning': transaction.warn }"
        >Transaction: {{ transaction.label
        }}<template v-if="transaction.elapsed">
          · {{ transaction.elapsed }}</template
        ></span
      >
      <!-- The ticking duration above is not a live region: it would be read
           out every second. This says the one thing worth announcing, and
           says it only when it becomes true. -->
      <span v-if="transaction.warn" class="transaction-warning" role="status"
        >idle too long</span
      >
      <label
        >Warn after
        <input
          aria-label="Transaction warning seconds"
          type="number"
          min="1"
          :value="warning"
          @change="saveWarning"
        />
        s</label
      >
    </template>
  </div>
  <p v-if="session.notice" class="query-notice" role="status">
    {{ session.notice }}
  </p>
  <p v-if="session.error" class="query-error" role="alert">
    {{ session.error }}
  </p>
  <dialog
    ref="switchDialog"
    class="discard-dialog"
    :aria-label="`Switch to ${pendingSwitch?.label}?`"
  >
    <h2>Switch to {{ pendingSwitch?.label }}?</h2>
    <p>
      This tab has an open transaction. Switching connections or databases
      closes the current session and rolls back the transaction.
    </p>
    <div class="dialog-actions">
      <button class="secondary-button" @click="cancelSwitch">
        Stay {{ pendingSwitch?.kind === "database" ? "in" : "on" }}
        {{ pendingSwitch?.current }}</button
      ><button class="danger-button" @click="confirmSwitch">
        Roll back and switch
      </button>
    </div>
  </dialog>
  <dialog ref="disconnectDialog" class="discard-dialog">
    <h2>Disconnect this tab?</h2>
    <p>
      Cancellation will be requested, open transactions rolled back, and session
      state lost.
    </p>
    <div class="dialog-actions">
      <button class="secondary-button" @click="disconnectDialog?.close()">
        Keep connection</button
      ><button
        class="danger-button"
        @click="
          disconnectDialog?.close();
          emit('disconnect');
        "
      >
        Disconnect session
      </button>
    </div>
  </dialog>
</template>
