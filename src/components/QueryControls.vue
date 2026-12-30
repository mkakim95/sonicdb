<script setup lang="ts">
import OverflowActions from "./OverflowActions.vue";
import ToolIcon from "./ToolIcon.vue";
import { isProduction } from "../connections/production";
import { useModalDialog } from "../platform/useModalDialog";
import { QUERY_HISTORY_VISIBLE } from "../features";
import { computed, onMounted, onBeforeUnmount, ref, useTemplateRef } from "vue";
import ConnectionMenu from "./ConnectionMenu.vue";
import AwsSessionStatus from "./AwsSessionStatus.vue";
import { awsSessionProfiles, REDSHIFT_WAKE_UP_HINT } from "../connections/aws";
import { shortcutLabel } from "../platform/shortcutLabels";
import DatabaseMenu from "./DatabaseMenu.vue";
import { useMenu } from "./useMenu";
import type { ConnectionProfile } from "../connections/types";
import { revivable, type QueryTab } from "../queries/sessions";
import {
  canRunQuery,
  sessionLabel,
  sessionState,
  transactionStatus,
} from "../queries/status";

const props = defineProps<{
  compact: boolean;
  session: QueryTab;
  warnAfterSeconds: number;
  profiles: ConnectionProfile[];
  desktop: boolean;
  hasSql: boolean;
  hasSelection: boolean;
  formatting?: boolean;
  exportingQuery: boolean;
  canExportLoaded?: boolean;
  canNewConsole?: boolean;
  tableTab?: boolean;
  showingSql?: boolean;
  editorExpanded?: boolean;
  /** The databases of the chosen connection's server the tab could run in. */
  databases: string[];
  databasesLoading: boolean;
  databasesError?: string;
  /** The database the tab runs in, the profile's own when it names none. */
  database: string;
  /**
   * Why the database cannot be changed here, when it cannot. A table the tree
   * opened lives in one database, and its statement names it there.
   */
  databaseLock?: string;
  /** The connection's colour, which the toolbar takes as a warning stripe. */
  color?: string;
  /** Lost tabs on this tab's connection, this one included. */
  lostTabCount?: number;
  /** Whether Run reopens a lost session that held no state. */
  autoReconnect?: boolean;
}>();
const cloudProfiles = computed(() =>
  awsSessionProfiles(
    props.profiles.find((profile) => profile.id === props.session.profileId),
  ),
);
const lost = computed(
  () =>
    props.session.bound &&
    !props.session.busy &&
    props.session.snapshot?.connected === false,
);
const reopensOnRun = computed(
  () => (props.autoReconnect ?? true) && revivable(props.session.snapshot),
);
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
  runMode: [mode: "current" | "selection" | "all" | "explain"];
  format: [];
  exportQuery: [];
  exportLoaded: [format: "csv" | "json" | "copy"];
  redshiftS3: [];
  newConsole: [];
  toggleSql: [];
  toggleEditor: [];
  cancel: [];
  disconnect: [];
  reconnect: [];
  reconnectAll: [];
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
function chooseExport(format?: "csv" | "json" | "copy") {
  closeExportMenu();
  if (format) emit("exportLoaded", format);
  else emit("exportQuery");
}
function chooseRedshiftS3() {
  closeExportMenu();
  emit("redshiftS3");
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
  canRunQuery(
    props.session,
    props.desktop,
    props.hasSql,
    props.autoReconnect ?? true,
  ),
);
const readOnly = computed(() =>
  props.profiles.some(
    (profile) => profile.id === props.session.profileId && profile.readOnly,
  ),
);
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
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
  transaction.value.label === "None"
    ? props.session.transactionMode === "manual"
      ? "Manual"
      : "Auto"
    : transaction.value.label,
);
const failedTransaction = computed(() => transaction.value.label === "Failed");
const showTransactionActions = computed(
  () =>
    props.session.transactionMode === "manual" ||
    (props.session.snapshot?.connected &&
      props.session.snapshot.transaction !== "none"),
);
const activity = computed(() => sessionState(props.session));
function toggleRunMenu() {
  if (runMenuOpen.value) closeRunMenu();
  else void openRunMenu();
}
function chooseRunMode(mode: "current" | "selection" | "all" | "explain") {
  closeRunMenu();
  emit("runMode", mode);
}
function chooseFormat() {
  closeRunMenu();
  emit("format");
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
const canOpenRedshiftS3 = computed(
  () => engine.value === "redshift" && props.desktop && !props.session.closing,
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

const switchModal = useModalDialog(switchDialog);
const disconnectModal = useModalDialog(disconnectDialog);
function requestSwitch(target: NonNullable<typeof pendingSwitch.value>) {
  const openTransaction =
    props.session.bound &&
    props.session.snapshot?.connected !== false &&
    (props.session.snapshot?.transaction ?? "none") !== "none";
  if (!openTransaction) return applySwitch(target);
  pendingSwitch.value = target;
  switchModal.open();
}
function applySwitch(target: NonNullable<typeof pendingSwitch.value>) {
  if (target.kind === "database") emit("database", target.value);
  else emit("select", target.value);
}
function confirmSwitch() {
  switchModal.close();
  const target = pendingSwitch.value;
  pendingSwitch.value = null;
  if (target) applySwitch(target);
}
function cancelSwitch() {
  switchModal.close();
  pendingSwitch.value = null;
}
const usesDataApi = computed(
  () =>
    props.profiles.find((profile) => profile.id === props.session.profileId)
      ?.redshiftDataApi,
);
const manualTransactions = computed(() =>
  established.value
    ? props.session.snapshot?.capabilities.includes("manualTransactions")
    : (engine.value === "postgresql" || engine.value === "redshift") &&
      !usesDataApi.value,
);
const databaseMenu =
  useTemplateRef<InstanceType<typeof DatabaseMenu>>("databaseMenu");
const canSwitchDatabase = computed(
  () =>
    !!props.session.profileId &&
    !!props.database &&
    props.desktop &&
    !props.session.busy &&
    !props.session.checking &&
    !props.session.closing &&
    !props.databaseLock,
);
const canExport = computed(
  () =>
    !!props.canExportLoaded ||
    canOpenRedshiftS3.value ||
    (!usesDataApi.value && canRun.value && !props.exportingQuery),
);
const canTransact = computed(
  () =>
    props.desktop &&
    !!props.session.profileId &&
    manualTransactions.value &&
    !!props.session.snapshot?.connected &&
    !props.session.busy &&
    !props.session.checking &&
    !props.session.closing,
);
const canCommit = computed(
  () => canTransact.value && props.session.snapshot?.transaction === "active",
);
const canRollBack = computed(
  () =>
    canTransact.value &&
    (props.session.snapshot?.transaction ?? "none") !== "none",
);
function transact(action: "commit" | "rollback") {
  if (action === "commit" ? canCommit.value : canRollBack.value)
    emit("transaction", action);
}
function showExport() {
  if (canExport.value && !exportMenuOpen.value) return openExportMenu();
}
defineExpose({
  chooseConnection,
  canSwitchDatabase,
  showDatabase: () => databaseMenu.value?.openSearch(),
  canExport,
  showExport,
  canCommit,
  canRollBack,
  transact,
});
</script>
<template>
  <div
    class="editor-toolbar query-controls"
    :class="{ colored: !!color, production: isProduction(session.profileId) }"
    :style="color ? { '--connection-color': color } : undefined"
  >
    <button
      v-if="tableTab"
      class="toolbar-button"
      aria-controls="sql-region"
      :aria-expanded="showingSql"
      @click="emit('toggleSql')"
    >
      {{ showingSql ? "Hide SQL" : "Show SQL" }}
    </button>
    <div
      ref="runRoot"
      class="run-group"
      @keydown.esc.prevent="escapeRunMenu()"
      @keydown.down.prevent="runMenuOpen ? moveRunMenu(1) : openRunMenu()"
      @keydown.up.prevent="runMenuOpen ? moveRunMenu(-1) : openRunMenu()"
      @focusout="runFocusOut"
    >
      <button
        v-if="session.busy"
        class="stop-button"
        aria-label="Cancel query"
        :title="shortcutLabel('cancel', 'Stop query')"
        :disabled="session.cancelling || session.closing"
        @click="emit('cancel')"
      >
        ■ Stop
      </button>
      <button
        v-else
        class="run-button"
        :aria-label="hasSelection ? 'Run selection' : 'Run query'"
        :title="
          shortcutLabel(
            'run',
            hasSelection ? 'Run selection' : 'Run current query',
          )
        "
        :disabled="!canRun"
        @click="emit('run')"
      >
        ▶ {{ hasSelection ? "Run selection" : "Run" }}
      </button>
      <button
        v-if="!session.busy"
        ref="runTrigger"
        class="run-options-button"
        aria-label="Run options"
        aria-haspopup="menu"
        :aria-expanded="runMenuOpen"
        :disabled="!canRun && (!hasSql || formatting)"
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
          :disabled="!canRun"
          @click="chooseRunMode('current')"
        >
          Current query
          <span class="menu-hint"
            >{{ shortcutLabel("run") }} · no selection</span
          >
        </button>
        <button
          class="menu-item"
          role="menuitem"
          :disabled="!canRun || !hasSelection"
          @click="chooseRunMode('selection')"
        >
          Selection
          <span class="menu-hint"
            >{{ shortcutLabel("run") }} · with selection</span
          >
        </button>
        <button
          class="menu-item"
          role="menuitem"
          :disabled="!canRun"
          @click="chooseRunMode('all')"
        >
          Entire script
          <span class="menu-hint">{{ shortcutLabel("runAll") }}</span>
        </button>
        <button
          class="menu-item"
          role="menuitem"
          :disabled="!canRun"
          @click="chooseRunMode('explain')"
        >
          EXPLAIN
          <span class="menu-hint">Plan only</span>
        </button>
        <button
          class="menu-item"
          role="menuitem"
          :disabled="!hasSql || formatting"
          @click="chooseFormat"
        >
          Format SQL
          <span class="menu-hint">{{ shortcutLabel("format") }}</span>
        </button>
      </div>
    </div>
    <span class="toolbar-separator" aria-hidden="true"></span>
    <ConnectionMenu
      :can-new-console="canNewConsole"
      @new-console="emit('newConsole')"
      :profiles="profiles"
      :current="session.profileId"
      :disabled="!desktop || session.closing || session.checking"
      @choose="chooseConnection"
    />
    <!-- The database is chosen beside the connection, as DataGrip's console
         toolbar does: a tab can run in any database of its server, and this
         is also what says which one it is in. -->
    <DatabaseMenu
      v-if="session.profileId && database"
      ref="databaseMenu"
      :current="database"
      :confirmed="confirmedDatabase"
      :databases="databases"
      :loading="databasesLoading"
      :error="databasesError"
      :disabled="!canSwitchDatabase"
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
        class="toolbar-button transaction-trigger"
        :class="{
          'transaction-warning': transaction.warn,
          'transaction-failed': failedTransaction,
        }"
        :aria-label="`Tx: ${transactionName}${transaction.elapsed ? `, ${transaction.elapsed}` : ''}${transaction.warn ? ', open too long' : ''}`"
        :title="
          failedTransaction
            ? 'Roll back the failed transaction'
            : transaction.warn
              ? 'Transaction open too long'
              : ''
        "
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
          <span
            v-if="session.transactionMode === 'auto'"
            class="tree-icon menu-glyph"
            aria-hidden="true"
            >✓</span
          >
        </button>
        <button
          class="menu-item"
          role="menuitemradio"
          :aria-checked="session.transactionMode === 'manual'"
          @click="chooseTransactionMode('manual')"
        >
          Manual
          <span
            v-if="session.transactionMode === 'manual'"
            class="tree-icon menu-glyph"
            aria-hidden="true"
            >✓</span
          >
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
      v-if="session.profileId && manualTransactions && showTransactionActions"
      class="transaction-actions"
      role="group"
      aria-label="Transaction actions"
    >
      <button
        class="toolbar-button transaction-action"
        aria-label="Commit transaction"
        title="Commit transaction"
        :disabled="!canCommit"
        @click="transact('commit')"
      >
        ✓ <span>Commit</span>
      </button>
      <button
        class="toolbar-button transaction-action"
        aria-label="Roll back transaction"
        title="Roll back transaction"
        :disabled="!canRollBack"
        @click="transact('rollback')"
      >
        ↶ <span>Roll back</span>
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
          exportMenuOpen ? moveExportMenu(1) : showExport()
        "
        @keydown.up.prevent="exportMenuOpen ? moveExportMenu(-1) : showExport()"
        @focusout="exportFocusOut"
      >
        <button
          ref="exportTrigger"
          class="toolbar-button"
          aria-label="Export"
          aria-haspopup="menu"
          :aria-expanded="exportMenuOpen"
          :disabled="!canExport"
          @click="exportMenuOpen ? closeExportMenu() : showExport()"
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
          <button
            class="menu-item"
            role="menuitem"
            :disabled="!canExportLoaded"
            @click="chooseExport('copy')"
          >
            Copy to clipboard
          </button>
          <template v-if="!usesDataApi">
            <hr class="menu-separator" />
            <span class="export-menu-heading"
              >Runs again on a separate read-only connection</span
            >
            <button
              class="menu-item"
              role="menuitem"
              :disabled="!canRun || exportingQuery"
              @click="chooseExport()"
            >
              Execute query and export all rows…
            </button>
          </template>
          <template v-if="canOpenRedshiftS3">
            <hr class="menu-separator" />
            <button class="menu-item" role="menuitem" @click="chooseRedshiftS3">
              Redshift S3…
            </button>
          </template>
        </div>
      </div>
      <span v-if="!desktop" class="connection-hint"
        >Run queries in the desktop app</span
      >
      <OverflowActions :compact="compact" label="More query actions">
        <button
          v-if="QUERY_HISTORY_VISIBLE"
          class="toolbar-button"
          :title="shortcutLabel('queryHistory', 'Query history')"
          @click="emit('history')"
        >
          History
        </button>
        <button
          class="toolbar-button"
          :title="shortcutLabel('savedQueries', 'Saved queries')"
          @click="emit('savedQueries')"
        >
          Saved
        </button>
        <button
          v-if="session.bound"
          class="toolbar-button"
          title="Disconnect"
          aria-label="Disconnect"
          :disabled="session.closing || session.checking"
          @click="disconnectModal.open()"
        >
          <ToolIcon name="disconnect" /><span v-if="compact">Disconnect</span>
        </button>
        <button
          class="toolbar-button"
          :aria-label="editorExpanded ? 'Restore editor' : 'Expand editor'"
          :title="editorExpanded ? 'Restore editor' : 'Expand editor'"
          :aria-pressed="editorExpanded"
          @click="emit('toggleEditor')"
        >
          <ToolIcon :name="editorExpanded ? 'restore' : 'expand'" /><span
            v-if="compact"
            >{{ editorExpanded ? "Restore editor" : "Expand editor" }}</span
          >
        </button>
      </OverflowActions>
      <button
        v-if="session.bound && session.snapshot?.connected === false"
        class="toolbar-button"
        :disabled="!desktop || session.checking || session.closing"
        @click="emit('reconnect')"
      >
        Reconnect
      </button>
      <button
        v-if="
          session.bound &&
          session.snapshot?.connected === false &&
          (lostTabCount ?? 0) > 1
        "
        class="toolbar-button"
        :disabled="!desktop || session.checking || session.closing"
        @click="emit('reconnectAll')"
      >
        Reconnect all ({{ lostTabCount }})
      </button>
    </div>
  </div>
  <p
    v-if="
      activity === 'connecting' &&
      engine === 'redshift' &&
      !session.snapshot?.connected &&
      !session.cancelling
    "
    class="query-notice"
    role="status"
  >
    {{ REDSHIFT_WAKE_UP_HINT }}
  </p>
  <p v-else-if="lost && reopensOnRun" class="query-notice" role="status">
    The connection dropped. This session held no transaction or session
    settings, so Run reconnects automatically.
  </p>
  <p v-else-if="lost" class="query-error" role="alert">
    Session state was lost, including open transactions, temporary tables, and
    settings. Your SQL is preserved in this tab. Reconnect, then run it
    manually.
  </p>
  <p
    v-if="session.snapshot?.connected && session.snapshot.serverWarning"
    class="query-error"
    role="alert"
  >
    {{ session.snapshot.serverWarning }} Check that this is the server you
    expect before running SQL.
  </p>
  <p v-if="session.notice" class="query-notice" role="status">
    {{ session.notice }}
  </p>
  <p v-if="session.error" class="query-error" role="alert">
    {{ session.error }}
  </p>
  <template v-if="desktop">
    <AwsSessionStatus
      v-for="profile in cloudProfiles"
      :key="profile"
      :profile="profile"
      :sign-in-required="session.error?.startsWith('AWS SSO login is required')"
      compact
    />
  </template>
  <dialog
    ref="switchDialog"
    class="modal-dialog discard-dialog"
    aria-labelledby="switch-connection-title"
    @cancel.prevent="cancelSwitch"
  >
    <h2 id="switch-connection-title">Switch to {{ pendingSwitch?.label }}?</h2>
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
  <dialog
    ref="disconnectDialog"
    class="modal-dialog discard-dialog"
    aria-labelledby="disconnect-title"
    @cancel.prevent="disconnectModal.close()"
  >
    <h2 id="disconnect-title">Disconnect this tab?</h2>
    <p>
      Cancellation will be requested, open transactions rolled back, and session
      state lost.
    </p>
    <div class="dialog-actions">
      <button class="secondary-button" @click="disconnectModal.close()">
        Keep connection</button
      ><button
        class="danger-button"
        @click="
          disconnectModal.close();
          emit('disconnect');
        "
      >
        Disconnect session
      </button>
    </div>
  </dialog>
</template>
