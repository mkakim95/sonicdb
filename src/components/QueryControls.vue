<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import DatabaseMenu from "./DatabaseMenu.vue";
import { useMenu } from "./useMenu";
import type { ConnectionProfile } from "../connections/types";
import type { QueryTab } from "../queries/sessions";
import {
  canRunQuery,
  sessionLabel,
  sessionState,
  transactionStatus,
} from "../queries/status";

const props = defineProps<{
  session: QueryTab;
  warnAfterSeconds: number;
  profiles: ConnectionProfile[];
  desktop: boolean;
  hasSql: boolean;
  hasSelection: boolean;
  exportingQuery: boolean;
  canExportLoaded?: boolean;
  editorExpanded?: boolean;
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
  /** The connection's colour, which the toolbar takes as a warning stripe. */
  color?: string;
}>();
/**
 * ClickHouse: where the open session is now, as the server confirmed it —
 * undefined when no ClickHouse session is open, null when it could not say.
 */
const confirmedDatabase = computed(() => {
  const snapshot = props.session.snapshot;
  if (!snapshot?.connected || snapshot.engine !== "clickhouse")
    return undefined;
  return snapshot.currentDatabase ?? null;
});
const emit = defineEmits<{
  select: [id: string];
  database: [name: string];
  loadDatabases: [];
  run: [];
  runMode: [mode: "current" | "selection" | "all"];
  exportQuery: [];
  exportLoaded: [format: "csv" | "json"];
  toggleEditor: [];
  cancel: [];
  disconnect: [];
  reconnect: [];
  history: [];
  savedQueries: [];
  settings: [];
  mode: [mode: "auto" | "manual"];
  transaction: [action: "commit" | "rollback"];
}>();
const exportTrigger = ref<HTMLButtonElement | null>(null);
const {
  root: exportRoot,
  menu: exportMenu,
  open: exportMenuOpen,
  openMenu: openExportMenu,
  closeMenu: closeExportMenu,
  move: moveExportMenu,
  onEscape: escapeExportMenu,
  onFocusOut: exportFocusOut,
} = useMenu(() => exportTrigger.value);
void exportRoot;
void exportMenu;
function chooseExport(format?: "csv" | "json") {
  closeExportMenu();
  if (format) emit("exportLoaded", format);
  else emit("exportQuery");
}
const disconnectDialog = ref<HTMLDialogElement | null>(null);
const switchDialog = ref<HTMLDialogElement | null>(null);
const transactionTrigger = ref<HTMLButtonElement | null>(null);
const runTrigger = ref<HTMLButtonElement | null>(null);
const {
  root: runRoot,
  menu: runMenu,
  open: runMenuOpen,
  move: moveRunMenu,
  openMenu: openRunMenu,
  closeMenu: closeRunMenu,
  onEscape: escapeRunMenu,
  onFocusOut: runFocusOut,
} = useMenu(() => runTrigger.value);
void runRoot;
void runMenu;
const {
  root: transactionRoot,
  menu: transactionMenu,
  open: transactionMenuOpen,
  move: moveTransactionMenu,
  openMenu: openTransactionMenu,
  closeMenu: closeTransactionMenu,
  onEscape: escapeTransactionMenu,
  onFocusOut: transactionFocusOut,
} = useMenu(() => transactionTrigger.value);
void transactionRoot;
void transactionMenu;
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
const readOnly = computed(() =>
  props.profiles.some(
    (profile) => profile.id === props.session.profileId && profile.readOnly,
  ),
);
const now = ref(Date.now());
// WebKit can cache missing inherited theme variables when a native select
// is created in a detached subtree. Insert it once the workbench is mounted.
const mounted = ref(false);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  mounted.value = true;
  // Only a transaction has a clock to advance. Reading `now` during render
  // makes it a dependency of this component, so ticking it with no block open
  // re-renders the toolbar once a second to draw the same text.
  timer = setInterval(() => {
    if (props.session.snapshot?.transactionStartedAt) now.value = Date.now();
  }, 1000);
});
onBeforeUnmount(() => clearInterval(timer));
const transaction = computed(() =>
  transactionStatus(props.session, now.value, props.warnAfterSeconds),
);
const transactionName = computed(() =>
  props.session.transactionMode === "manual" &&
  transaction.value.label !== "Failed"
    ? "Manual"
    : transaction.value.label === "None"
      ? "Auto"
      : transaction.value.label,
);
const activity = computed(() => sessionState(props.session));
function toggleRunMenu() {
  if (runMenuOpen.value) closeRunMenu();
  else void openRunMenu();
}
function chooseRunMode(mode: "current" | "selection" | "all") {
  closeRunMenu();
  emit("runMode", mode);
}
function toggleTransactionMenu() {
  if (transactionMenuOpen.value) closeTransactionMenu();
  else void openTransactionMenu();
}
function openTransactionSettings() {
  closeTransactionMenu();
  emit("settings");
}
function chooseTransactionMode(mode: "auto" | "manual") {
  closeTransactionMenu();
  emit("mode", mode);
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
  if (
    !props.desktop ||
    props.session.closing ||
    props.session.checking ||
    profileId === props.session.profileId
  )
    return;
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
    : engine.value === "postgresql" || engine.value === "redshift",
);
defineExpose({ chooseConnection });
</script>
<template>
  <div
    class="editor-toolbar query-controls"
    :class="{ colored: !!color }"
    :style="color ? { '--connection-color': color } : undefined"
  >
    <div
      ref="runRoot"
      class="run-group"
      @keydown.esc.prevent="escapeRunMenu()"
      @keydown.down.prevent="runMenuOpen ? moveRunMenu(1) : openRunMenu()"
      @keydown.up.prevent="runMenuOpen ? moveRunMenu(-1) : openRunMenu()"
      @focusout="runFocusOut"
    >
      <button
        class="run-button"
        aria-label="Run query"
        title="Run selection or current query (⌘/Ctrl+Enter)"
        :disabled="!canRun"
        @click="emit('run')"
      >
        ▶ Run
      </button>
      <button
        ref="runTrigger"
        class="run-options-button"
        aria-label="Run options"
        aria-haspopup="menu"
        :aria-expanded="runMenuOpen"
        :disabled="!canRun"
        @click="toggleRunMenu"
      >
        ▾
      </button>
      <div
        v-if="runMenuOpen"
        ref="runMenu"
        class="menu"
        role="menu"
        aria-label="Run options"
      >
        <button
          class="menu-item"
          role="menuitem"
          @click="chooseRunMode('current')"
        >
          Current query
          <span class="menu-hint">⌘/Ctrl+Enter · no selection</span>
        </button>
        <button
          class="menu-item"
          role="menuitem"
          :disabled="!hasSelection"
          @click="chooseRunMode('selection')"
        >
          Selection
          <span class="menu-hint">⌘/Ctrl+Enter · with selection</span>
        </button>
        <button class="menu-item" role="menuitem" @click="chooseRunMode('all')">
          Entire script <span class="menu-hint">⇧⌘/Ctrl+Enter</span>
        </button>
      </div>
    </div>
    <span class="toolbar-separator" aria-hidden="true"></span>
    <select
      v-if="mounted"
      aria-label="Query connection"
      :value="session.profileId"
      :disabled="!desktop || session.closing || session.checking"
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
    <!-- The database is chosen beside the connection, as DataGrip's console
         toolbar does: a tab can run in any database of its server, and this
         is also what says which one it is in. -->
    <DatabaseMenu
      v-if="session.profileId && database"
      :current="database"
      :confirmed="confirmedDatabase"
      :databases="databases"
      :loading="databasesLoading"
      :disabled="
        !desktop || session.busy || session.closing || session.checking
      "
      :lock="databaseLock"
      @load="emit('loadDatabases')"
      @choose="chooseDatabase"
    />
    <div
      v-if="session.profileId && manualTransactions"
      ref="transactionRoot"
      class="transaction-menu"
      @keydown.esc.prevent="escapeTransactionMenu()"
      @keydown.down.prevent="
        transactionMenuOpen ? moveTransactionMenu(1) : openTransactionMenu()
      "
      @keydown.up.prevent="
        transactionMenuOpen ? moveTransactionMenu(-1) : openTransactionMenu()
      "
      @focusout="transactionFocusOut"
    >
      <button
        ref="transactionTrigger"
        class="transaction-trigger"
        :class="{ 'transaction-warning': transaction.warn }"
        :aria-label="`Tx: ${transactionName}${transaction.elapsed ? `, ${transaction.elapsed}` : ''}${transaction.warn ? ', open too long' : ''}`"
        :title="transaction.warn ? 'Transaction open too long' : ''"
        aria-haspopup="menu"
        :aria-expanded="transactionMenuOpen"
        :disabled="
          !desktop ||
          session.busy ||
          session.closing ||
          session.snapshot?.connected === false
        "
        @click="toggleTransactionMenu"
      >
        Tx: {{ transactionName
        }}<template v-if="transaction.elapsed">
          · {{ transaction.elapsed }}</template
        ><template v-if="transaction.warn">
          <span class="transaction-warning-word" aria-hidden="true"
            ><span> · </span><span>idle too long</span></span
          >
          <span class="transaction-warning-icon" aria-hidden="true"> · !</span>
        </template>
        <span class="menu-arrow" aria-hidden="true">▾</span>
      </button>
      <div
        v-if="transactionMenuOpen"
        ref="transactionMenu"
        class="menu"
        role="menu"
        aria-label="Transaction"
      >
        <button
          class="menu-item"
          role="menuitemradio"
          :aria-checked="session.transactionMode === 'auto'"
          :disabled="
            session.transactionMode !== 'auto' &&
            session.snapshot?.connected &&
            session.snapshot?.transaction !== 'none'
          "
          @click="chooseTransactionMode('auto')"
        >
          Auto
        </button>
        <button
          class="menu-item"
          role="menuitemradio"
          :aria-checked="session.transactionMode === 'manual'"
          @click="chooseTransactionMode('manual')"
        >
          Manual
        </button>
        <button
          class="menu-item"
          role="menuitem"
          @click="openTransactionSettings"
        >
          Transaction settings…
        </button>
      </div>
    </div>
    <div
      v-if="session.profileId && manualTransactions"
      class="transaction-actions"
      role="group"
      aria-label="Transaction actions"
    >
      <button
        class="transaction-action"
        aria-label="Commit transaction"
        title="Commit transaction"
        :disabled="
          !desktop ||
          session.busy ||
          session.closing ||
          !session.snapshot?.connected ||
          session.snapshot?.transaction !== 'active'
        "
        @click="emit('transaction', 'commit')"
      >
        ✓
      </button>
      <button
        class="transaction-action"
        aria-label="Roll back transaction"
        title="Roll back transaction"
        :disabled="
          !desktop ||
          session.busy ||
          session.closing ||
          !session.snapshot?.connected ||
          session.snapshot?.transaction === 'none'
        "
        @click="emit('transaction', 'rollback')"
      >
        ↶
      </button>
    </div>
    <span
      v-if="readOnly"
      class="read-only-label"
      title="SQL writes and table editing are disabled for this connection"
      >Read only</span
    >
    <span class="dialect-label">{{
      engine === "postgresql"
        ? "PostgreSQL"
        : engine === "clickhouse"
          ? "ClickHouse"
          : engine === "redshift"
            ? "Redshift"
            : "SQL"
    }}</span>
    <span v-if="transaction.warn" class="sr-only" role="status"
      >Transaction open too long</span
    >
    <span
      v-if="activity !== 'idle' && activity !== 'disconnected'"
      role="status"
      >{{ sessionLabel(activity) }}</span
    >
    <div class="toolbar-right">
      <div
        ref="exportRoot"
        class="toolbar-export"
        @keydown.esc.prevent="escapeExportMenu()"
        @keydown.down.prevent="
          exportMenuOpen ? moveExportMenu(1) : openExportMenu()
        "
        @keydown.up.prevent="
          exportMenuOpen ? moveExportMenu(-1) : openExportMenu()
        "
        @focusout="exportFocusOut"
      >
        <button
          ref="exportTrigger"
          class="secondary-button"
          aria-label="Export"
          aria-haspopup="menu"
          :aria-expanded="exportMenuOpen"
          :disabled="(!canRun || exportingQuery) && !canExportLoaded"
          @click="exportMenuOpen ? closeExportMenu() : openExportMenu()"
        >
          Export… <span aria-hidden="true">▾</span>
        </button>
        <div
          v-if="exportMenuOpen"
          ref="exportMenu"
          class="menu"
          role="menu"
          aria-label="Export scope"
        >
          <span class="export-menu-heading">Loaded rows · no new query</span>
          <button
            class="menu-item"
            role="menuitem"
            :disabled="!canExportLoaded"
            @click="chooseExport('csv')"
          >
            Loaded rows as CSV…
          </button>
          <button
            class="menu-item"
            role="menuitem"
            :disabled="!canExportLoaded"
            @click="chooseExport('json')"
          >
            Loaded rows as JSON…
          </button>
          <hr class="menu-separator" />
          <button
            class="menu-item"
            role="menuitem"
            :disabled="!canRun || exportingQuery"
            @click="chooseExport()"
          >
            Execute query and export all rows…
          </button>
          <span class="export-menu-heading"
            >Runs again on a separate read-only connection</span
          >
        </div>
      </div>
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
      <button class="secondary-button" @click="emit('savedQueries')">
        Saved
      </button>
      <button
        v-if="session.bound && session.snapshot?.connected === false"
        class="secondary-button"
        :disabled="!desktop || session.checking || session.closing"
        @click="emit('reconnect')"
      >
        Reconnect
      </button>
      <button
        v-if="session.bound"
        class="secondary-button"
        :disabled="session.closing || session.checking"
        @click="disconnectDialog?.showModal()"
      >
        Disconnect
      </button>
      <button
        v-if="session.busy"
        class="secondary-button"
        title="Cancel query (⌘.)"
        :disabled="session.cancelling || session.closing"
        @click="emit('cancel')"
      >
        Cancel query
      </button>
      <button
        class="panel-action"
        :aria-pressed="editorExpanded"
        @click="emit('toggleEditor')"
      >
        {{ editorExpanded ? "Restore editor" : "Expand editor" }}
      </button>
    </div>
  </div>
  <p
    v-if="
      session.bound && !session.busy && session.snapshot?.connected === false
    "
    class="query-error"
    role="alert"
  >
    Session state was lost, including open transactions, temporary tables, and
    settings. Your SQL is preserved in this tab. Reconnect, then run it
    manually.
  </p>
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
