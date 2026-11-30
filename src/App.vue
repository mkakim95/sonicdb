<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "./features";
import {
  computed,
  nextTick,
  defineAsyncComponent,
  inject,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import ResultOutput from "./components/ResultOutput.vue";
import QueryControls from "./components/QueryControls.vue";
import CommandPalette, {
  type PaletteCommand,
} from "./components/CommandPalette.vue";
import QueryParametersDialog from "./components/QueryParametersDialog.vue";
import QuerySafetyDialog from "./components/QuerySafetyDialog.vue";
import { useQueryExecution } from "./queries/useQueryExecution";
import { useTableWorkspace } from "./queries/useTableWorkspace";
import { captureExecution } from "./queries/errors";
import type { ConnectionProfile } from "./connections/types";
import { tableRouteMatches } from "./queries/tableRoute";
import QueryExportDialog from "./components/QueryExportDialog.vue";
import { useQueryExport } from "./queries/useQueryExport";
import type { HistoryEntry } from "./queries/history";
import {
  canRunQuery,
  connectionState,
  type ConnectionState,
} from "./queries/status";
import SqlEditor from "./components/SqlEditor.vue";
import ConnectionManager from "./components/ConnectionManager.vue";
import QueryHistory from "./components/QueryHistory.vue";
import SavedQueries from "./components/SavedQueries.vue";
import type { SavedQuerySummary } from "./queries/savedQueries";
import SessionMonitor from "./components/SessionMonitor.vue";
import RecentTabs from "./components/RecentTabs.vue";
import type { ConsoleRequest } from "./components/SchemaExplorer.vue";
import { useConnectionColors } from "./connections/colors";
import ResizeHandle from "./components/ResizeHandle.vue";
import { createSqlState, type EditorAppearance } from "./editor/config";
import { useWorkspace } from "./editor/useWorkspace";
import { useSqlFormatting } from "./editor/useSqlFormatting";
import { useSqlFiles } from "./editor/useSqlFiles";
import { useWorkbenchLayout } from "./editor/useWorkbenchLayout";
import { consoleDatabase } from "./metadata/completion";
import { formatCount, formatRows } from "./formatCount";
import type { SelectionSummary } from "./queries/selectionSummary";
import WorkspaceTabs from "./components/WorkspaceTabs.vue";
import { useConsoleMetadata } from "./metadata/useConsoleMetadata";
import { useAppLifecycle } from "./platform/useAppLifecycle";
import SettingsDialog from "./components/SettingsDialog.vue";
import AppUpdates from "./components/AppUpdates.vue";
import { THEMES, type ThemePreference } from "./settings/preferences";
import { usePreferences } from "./settings/usePreferences";
import { resolvedThemeKey } from "./settings/theme";
import "./style.css";

const DiagnosticsPanel = import.meta.env.DEV
  ? defineAsyncComponent(() => import("./components/DiagnosticsPanel.vue"))
  : null;
const preferences = usePreferences();
const resolvedTheme = inject(resolvedThemeKey, ref("dark" as const));
const editorAppearance = computed<EditorAppearance>(() => ({
  resolvedTheme: resolvedTheme.value,
  fontSize: preferences.values.editorFontSize,
  lineWrapping: preferences.values.editorLineWrapping,
}));
// A tab is created looking as the settings say, not as the defaults do.
const workspace = useWorkspace((doc) =>
  createSqlState(doc, editorAppearance.value),
);
const {
  tabs,
  activeTab,
  activeId,
  saveError,
  recoveryNotice,
  cursor,
  add,
  activate,
  close,
  move,
  restoreClosed,
  update,
  saveScroll,
  getState,
  getBinding,
  getTable,
  setBinding,
  recent,
  rename,
  retitle,
  persist,
  getFile,
  fileDirty,
} = workspace;
const {
  open: openSqlFile,
  save: saveSqlFile,
  saveAs: saveSqlFileAs,
  error: fileError,
  notice: fileNotice,
} = useSqlFiles(workspace);
const { colorOf } = useConnectionColors();
const {
  sidebarWidth,
  resultsHeight,
  sidebarHidden,
  verticalMode,
  windowWidth,
  sidebarMax,
  resultsMax,
  toggleTree,
  toggleVertical,
} = useWorkbenchLayout();
const editor = useTemplateRef<InstanceType<typeof SqlEditor>>("editor");
const dialog = useTemplateRef<HTMLDialogElement>("discardDialog");
const pendingDialog = useTemplateRef<HTMLDialogElement>("pendingDialog");
let pendingAction: (() => void | Promise<void>) | null = null;
const pendingTab = ref("");
const pendingTitle = ref("");
const pendingCount = ref(0);
const pendingError = computed(() => edits.tabs[pendingTab.value]?.error ?? "");
async function guarded(action: () => void | Promise<void>) {
  const id = activeId.value;
  const count = edits.count(id);
  if (!count) {
    await action();
    return;
  }
  pendingAction = action;
  pendingTab.value = id;
  pendingTitle.value =
    tabs.value.find((tab) => tab.id === id)?.title ?? "this table";
  pendingCount.value = count;
  pendingDialog.value?.showModal();
}
async function resolvePending(choice: "submit" | "discard" | "cancel") {
  const action = pendingAction;
  if (choice === "submit" && !(await edits.submit(pendingTab.value))) return;
  if (choice === "discard") edits.revertAll(pendingTab.value);
  pendingDialog.value?.close();
  pendingAction = null;
  if (choice !== "cancel") await action?.();
}
const historyDialog =
  useTemplateRef<InstanceType<typeof QueryHistory>>("history");
const savedQueriesDialog =
  useTemplateRef<InstanceType<typeof SavedQueries>>("savedQueries");
const sessionMonitor =
  useTemplateRef<InstanceType<typeof SessionMonitor>>("sessionMonitor");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
const palette = useTemplateRef<InstanceType<typeof CommandPalette>>("palette");
const queryControls =
  useTemplateRef<InstanceType<typeof QueryControls>>("queryControls");
const settingsDialog =
  useTemplateRef<InstanceType<typeof SettingsDialog>>("settingsDialog");
const showDiagnostics = ref(false);
const profiles = ref<ConnectionProfile[]>([]);
const designerSafety = new Map<
  string,
  { sql: string; context: NonNullable<ConsoleRequest["dropContext"]> }
>();
const queryParametersDialog = useTemplateRef<
  InstanceType<typeof QueryParametersDialog>
>("queryParametersDialog");
const querySafetyDialog =
  useTemplateRef<InstanceType<typeof QuerySafetyDialog>>("querySafetyDialog");
const {
  sessions,
  desktop,
  session,
  canNavigate,
  errorPosition,
  navigateError,
  runQuery: executeQuery,
  disconnect,
  reconnect,
  switchDatabase,
  switchConnection,
} = useQueryExecution({
  activeId,
  activeTab,
  getState,
  engineOf: (id) =>
    profiles.value.find(
      (profile) => profile.id === sessions.states[id]?.profileId,
    )?.engine,
  revealActiveError: () => editor.value?.revealError(),
  confirmDangerous: (id, sql, warnings) => {
    const tab = sessions.get(id);
    const profile = profiles.value.find((item) => item.id === tab.profileId);
    const database =
      tab.snapshot?.currentDatabase ?? (tab.database || profile?.database);
    const target = [profile?.name, database].filter(Boolean).join(" · ");
    return (
      querySafetyDialog.value?.confirm({
        sql,
        warnings,
        target,
        dropContext:
          designerSafety.get(id)?.sql === sql
            ? designerSafety.get(id)?.context
            : undefined,
      }) ?? Promise.resolve(false)
    );
  },
});

// Restore a saved console only when its profile still points to the same
// route. A reused profile id alone is not evidence that it is the same server.
watch(profiles, (available) => {
  for (const tab of tabs.value) {
    if (sessions.states[tab.id]?.profileId) continue;
    const binding = getBinding(tab.id);
    if (!binding) continue;
    const profile = available.find((item) => item.id === binding.profileId);
    const table = getTable(tab.id);
    if (
      profile &&
      (table
        ? tableRouteMatches(profile, binding, table)
        : !!profile.targetKey && profile.targetKey === binding.targetKey)
    )
      sessions.select(tab.id, binding.profileId, binding.database);
    else if (available.length)
      sessions.note(
        tab.id,
        "The saved connection route changed or was removed. Choose a connection before running this SQL.",
      );
  }
});
watch(profiles, (available, previous) => {
  void syncConnectionModes(available, previous);
});
watch(
  () =>
    Object.entries(sessions.states).map(
      ([id, tab]) => [id, tab.profileId, tab.database] as const,
    ),
  (bindings, previous = []) => {
    const before = new Map(
      previous.map(([id, profileId, database]) => [
        id,
        { profileId, database },
      ]),
    );
    for (const [id, profileId, database] of bindings) {
      if (!profileId) continue;
      const prior = before.get(id);
      if (prior?.profileId === profileId && prior.database === database)
        continue;
      const profile = profiles.value.find((item) => item.id === profileId);
      const existing = getBinding(id);
      // Another tab's activity cannot certify a changed server as this tab's route.
      const targetKey =
        existing?.profileId === profileId
          ? existing.targetKey
          : profile?.targetKey;
      if (targetKey) setBinding(id, { profileId, database, targetKey });
    }
  },
);
async function doSelectConnection(profileId: string) {
  const id = activeId.value;
  const previousBinding = getBinding(id);
  if (!(await switchConnection(profileId))) return;
  reconcileConnection(id, profileId, previousBinding);
}
function selectConnection(profileId: string) {
  void guarded(() => doSelectConnection(profileId));
}

// Connection activity belongs beside each connection in the explorer.
const connectionStates = computed<Record<string, ConnectionState>>(() => {
  const tabs = Object.values(sessions.states);
  return Object.fromEntries(
    profiles.value.map((profile) => [
      profile.id,
      connectionState(tabs, profile.id),
    ]),
  );
});
/**
 * The database the tab in front runs in, which is the profile's own until the
 * tab names another. The toolbar offers the rest of the server's databases,
 * and the editor completes the tables and views of this one.
 */
const activeProfile = computed(() =>
  profiles.value.find(({ id }) => id === session.value.profileId),
);
const activeDatabase = computed(
  () => session.value.database || activeProfile.value?.database || "",
);
/**
 * ClickHouse: where the tab's open session is, as the server confirmed after
 * its last statement — a `USE` may have moved it off the tab's database.
 * Undefined while no ClickHouse session is open; null when it could not say.
 */
const sessionDatabase = computed(() => {
  const snapshot = session.value.snapshot;
  if (!snapshot?.connected || snapshot.engine !== "clickhouse")
    return undefined;
  return snapshot.currentDatabase ?? null;
});
/** The dialect the editor speaks, known the moment a connection is chosen. */
const activeEngine = computed(
  () =>
    activeProfile.value?.engine ??
    session.value.snapshot?.engine ??
    "postgresql",
);
const {
  databases,
  databasesLoading,
  loadDatabases,
  completion,
  completionStatus,
} = useConsoleMetadata({
  profile: activeProfile,
  database: activeDatabase,
  searchPath: computed(() => session.value.snapshot?.searchPath ?? null),
  searchPathUnknown: computed(
    () =>
      (session.value.snapshot?.engine === "postgresql" ||
        session.value.snapshot?.engine === "redshift") &&
      session.value.snapshot.connected &&
      session.value.snapshot.searchPath === null,
  ),
  sessionDatabase,
  // A connected session keeps the route it opened on until it reconnects.
  routeCurrent: computed(() => {
    const binding = getBinding(activeId.value);
    const profile = activeProfile.value;
    return (
      !binding ||
      !session.value.snapshot?.connected ||
      !profile?.targetKey ||
      binding.targetKey === profile.targetKey
    );
  }),
});
function chooseDatabase(name: string) {
  const profile = activeProfile.value;
  if (profile) {
    const snapshot = session.value.snapshot;
    const reconnect =
      snapshot?.connected &&
      snapshot.engine === "clickhouse" &&
      snapshot.currentDatabase !== undefined &&
      snapshot.currentDatabase !== name;
    void guarded(() =>
      switchDatabase(consoleDatabase(profile, name), reconnect).then(() => {}),
    );
  }
}
/**
 * What a console is called: the database it runs in when that is not the
 * one its connection names — `kartel-mob-zoo — console` — and otherwise the
 * connection, so a row of tabs says where each one would run.
 */
function consoleTitle(profile: ConnectionProfile, database: string) {
  const name =
    database && database !== profile.database ? database : profile.name;
  return `${name} — console`;
}
/** The title an untitled tab goes back to, with nothing to run on. */
const untitled = (id: string) => `Query ${id.replace(/^sql-/, "")}`;
/**
 * A tab that has not been named follows its connection and database; one
 * the user renamed, or one standing for a table, keeps its name. Two
 * consoles on the same database are told apart by a number, and a tab keeps
 * the number it has for as long as it is still free.
 */
watch(
  () =>
    tabs.value.map((tab) => {
      const state = sessions.states[tab.id];
      const profile = tab.auto
        ? profiles.value.find(({ id }) => id === state?.profileId)
        : undefined;
      return {
        id: tab.id,
        title: tab.title,
        base: profile ? consoleTitle(profile, state!.database) : "",
      };
    }),
  (entries) => {
    const taken = new Set(entries.map((entry) => entry.title));
    entries.forEach(({ id, title, base }, index) => {
      if (!base) return;
      // An earlier tab of the same name keeps it; this one moves.
      const shared = entries
        .slice(0, index)
        .some((other) => other.title === title);
      const suffix = title.startsWith(base) ? title.slice(base.length) : null;
      if (suffix !== null && /^( \d+)?$/.test(suffix) && !shared) return;
      if (!shared) taken.delete(title);
      let next = base;
      for (let number = 2; taken.has(next); number++)
        next = `${base} ${number}`;
      taken.add(next);
      retitle(id, next);
    });
  },
  { immediate: true },
);
/**
 * A query console opened from the tree: a tab already bound to the
 * connection and the database it was opened on, the way DataGrip's `Open
 * Query Console` is. It is empty unless the menu wrote a statement into it —
 * `SELECT *`, or a definition — and nothing connects until something runs.
 */
function openConsole(request: ConsoleRequest) {
  editor.value?.captureScroll();
  const tab = add(
    request.sql ?? "",
    request.title ?? consoleTitle(request.profile, request.database),
    !request.title,
  );
  sessions.select(
    tab.id,
    request.profile.id,
    consoleDatabase(request.profile, request.database),
  );
  // A designer's Execute: the whole tab, once, through the ordinary Run path
  // with its confirmation, read-only refusal, history and Messages.
  if (request.run && request.sql && request.dropContext)
    designerSafety.set(tab.id, {
      sql: request.sql,
      context: request.dropContext,
    });
  if (request.run && request.sql)
    void nextTick(async () => {
      try {
        const result = await executeQuery(tab.id, true);
        request.onExecuted?.(
          result?.outcome?.status === "completed"
            ? null
            : sessions.states[tab.id]?.error ||
                result?.outcome?.message ||
                "The script was not completed.",
        );
      } catch {
        request.onExecuted?.("The script could not be executed.");
      } finally {
        designerSafety.delete(tab.id);
      }
    });
}

function renameTab(id: string, title: string) {
  const state = sessions.states[id];
  const profile = profiles.value.find(({ id }) => id === state?.profileId);
  rename(
    id,
    title,
    profile ? consoleTitle(profile, state!.database) : untitled(id),
  );
}
/** The colour of the connection a tab runs on, if it was given one. */
const tabColor = (id: string) => colorOf(sessions.states[id]?.profileId);
const tabContext = (id: string) => {
  const state = sessions.states[id];
  const profile = profiles.value.find(
    (profile) => profile.id === state?.profileId,
  );
  return profile
    ? [profile.name, state?.database || profile.database]
        .filter(Boolean)
        .join(" · ")
    : "No connection";
};
const tabDetail = (id: string) => {
  const state = sessions.states[id];
  const profile = profiles.value.find(({ id }) => id === state?.profileId);
  if (!profile) return getFile(id)?.path ?? "No connection";
  return [getFile(id)?.path, profile.name, state?.database || profile.database]
    .filter(Boolean)
    .join(" · ");
};
const recentTabs =
  useTemplateRef<InstanceType<typeof RecentTabs>>("recentTabs");
const recentSummaries = computed(() =>
  recent.value.flatMap((id) => tabs.value.filter((tab) => tab.id === id)),
);
const connectionManager =
  useTemplateRef<InstanceType<typeof ConnectionManager>>("connectionManager");
const resultOutput =
  useTemplateRef<InstanceType<typeof ResultOutput>>("resultOutput");
const { formatting, formatActive, cancelFormatting } = useSqlFormatting({
  target: () => ({
    tabId: activeId.value,
    state: activeTab.value.state,
    engine: activeEngine.value,
  }),
  note: (id, message) => sessions.note(id, message),
  dispatch: (change) => editor.value?.dispatch(change),
});

function cancelActive() {
  if (session.value.busy && !session.value.cancelling)
    void sessions.cancel(activeId.value);
}
/** ⌘F reaches the results only from inside them. */
function findInResults(target: HTMLElement | null) {
  if (!target?.closest(".result-region")) return false;
  void resultOutput.value?.openFind();
  return true;
}

function addTab() {
  editor.value?.captureScroll();
  add();
}
const activeSql = computed(() => activeTab.value.state.doc.toString());
const saveableSql = computed(() => {
  // Keep the selection when present, otherwise the whole tab.
  const state = activeTab.value.state;
  const range = state.selection.main;
  return range.empty
    ? state.doc.toString()
    : state.sliceDoc(range.from, range.to);
});
const saveableDatabase = computed(() => {
  const snapshot = session.value.snapshot;
  if (snapshot?.connected && snapshot.engine === "clickhouse")
    return snapshot.currentDatabase ?? null;
  return activeDatabase.value;
});
const saveableTargetKey = computed(() =>
  saveableDatabase.value === null
    ? null
    : (getBinding(activeId.value)?.targetKey ?? null),
);
/**
 * The ordinary run action takes a selection or the cursor statement. Shift
 * runs the whole document explicitly; the highlight shows exactly what was
 * sent without replacing the editor selection the user was typing with.
 */
type RunMode = "default" | "current" | "selection" | "all";
async function doRun(mode: RunMode = "default") {
  const id = activeId.value;
  const { profileId, database } = session.value;
  const state = activeTab.value.state;
  const fullDocument = mode === "all";
  const selection = state.selection.main;
  if (mode === "selection" && selection.empty) return;
  const range = fullDocument
    ? { document: state.doc, from: 0, sql: state.doc.toString() }
    : captureExecution(
        state,
        activeProfile.value?.engine ?? session.value.snapshot?.engine,
        mode === "current",
      );
  if (canRunQuery(session.value, desktop, !!range.sql.trim())) {
    const request =
      activePage.value && range.sql === state.doc.toString()
        ? undefined
        : queryParametersDialog.value?.open(range, activeEngine.value);
    const parameters = request ? await request : undefined;
    if (
      parameters === null ||
      id !== activeId.value ||
      getState(id)?.doc !== state.doc ||
      profileId !== session.value.profileId ||
      database !== session.value.database
    )
      return;
    editor.value?.highlightExecution(range.from, range.from + range.sql.length);
    await runQuery(fullDocument, parameters ? { ...range, parameters } : range);
  }
}
function runFromKeyboard(fullDocument = false) {
  runWithMode(fullDocument ? "all" : "default");
}
function runWithMode(mode: RunMode) {
  if (edits.count(activeId.value)) void guarded(() => doRun(mode));
  else void doRun(mode);
}
const {
  queryExport,
  exportDialogOpen,
  openQueryExport,
  closeQueryExport,
  queryExportLabel,
  startQueryExport,
  cancelQueryExport,
} = useQueryExport({
  session,
  state: () => activeTab.value.state,
  engine: () => activeEngine.value,
  desktop,
});
// Recall binds only to the route on which the statement actually ran.
function recallIntoNewTab(sql: string, entry: HistoryEntry) {
  editor.value?.captureScroll();
  const tab = add(sql);
  const profile = profiles.value.find(({ id }) => id === entry.profileId);
  if (!profile)
    return sessions.note(
      tab.id,
      "The connection this statement ran on has been removed. Choose one before running it.",
    );
  if (!entry.targetKey || entry.targetKey !== profile.targetKey)
    return sessions.note(
      tab.id,
      "The original server and connection route could not be matched. Choose a connection before running this statement.",
    );
  sessions.select(tab.id, entry.profileId, entry.database || "");
}
function openSavedQuery(sql: string, query: SavedQuerySummary) {
  // Adding activates the new tab, so inherit the previous tab's confirmed route first.
  const previous = {
    profileId: session.value.profileId,
    database: saveableDatabase.value,
    targetKey: saveableTargetKey.value,
  };
  editor.value?.captureScroll();
  const tab = add(sql, query.name);
  const profileId = query.profileId ?? previous.profileId;
  if (!profileId) return;
  const profile = profiles.value.find(({ id }) => id === profileId);
  if (!profile)
    return sessions.note(
      tab.id,
      "The connection this query was saved for has been removed. Choose one before running it.",
    );
  const targetKey = query.profileId ? query.targetKey : previous.targetKey;
  if (!targetKey || targetKey !== profile.targetKey)
    return sessions.note(
      tab.id,
      "The original server and connection route could not be matched. Choose a connection before running this statement.",
    );
  sessions.select(
    tab.id,
    profileId,
    query.profileId ? query.database : (previous.database ?? ""),
  );
}
const {
  activePage,
  openTableRows,
  reloadPage,
  goToPage,
  resizePage,
  sortPage,
  filterPage,
  orderPage,
  stabilizeOrder,
  orderBusy,
  orderError,
  countPage,
  runQuery,
  edits,
  activeEdits,
  activeCsvTarget,
  csvImportDisabledReason,
  loadRestoredPage,
  restoreTable,
  closeTable,
  reconcileConnection,
  syncConnectionModes,
  openRelatedRow,
} = useTableWorkspace({
  workspace,
  profiles,
  activeProfile,
  session,
  sessions,
  desktop,
  openTab: (sql, title) => {
    editor.value?.captureScroll();
    return add(sql, title).id;
  },
  runQuery: executeQuery,
  defaultPageSize: () => preferences.values.defaultPageSize,
});
function activateTab(id: string) {
  if (id === activeId.value) return;
  editor.value?.captureScroll();
  activate(id);
}
async function closeTab(id: string, discard = false) {
  editor.value?.captureScroll();
  await sessions.close(id);
  closeTable(id);
  close(id, discard);
}
function restoreTab() {
  editor.value?.captureScroll();
  const tab = restoreClosed();
  if (tab) restoreTable(tab.id);
  if (!tab?.binding) return;
  const profile = profiles.value.find(
    (item) => item.id === tab.binding?.profileId,
  );
  if (profile?.targetKey && profile.targetKey === tab.binding.targetKey)
    sessions.select(tab.id, profile.id, tab.binding.database);
  else
    sessions.note(
      tab.id,
      "The saved connection route changed or was removed. Choose a connection before running this SQL.",
    );
}
const selectionSummary = ref<SelectionSummary | null>(null);
const executionStatus = computed(() => {
  if (session.value.busy) return "Running query…";
  const outcome = session.value.latestExecution;
  if (!outcome) return "No query run";
  const state = outcome.status === "completed" ? "" : `${outcome.status} · `;
  return `${state}${formatRows(outcome.rowsSeen)} · ${formatCount(outcome.elapsedMs)} ms`;
});
const selectedStatus = computed(() => {
  const summary = selectionSummary.value;
  if (!summary) return "";
  const number = (value: number) =>
    new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(
      value,
    );
  return (
    `Count ${formatCount(summary.count)}` +
    (summary.sum === null
      ? ""
      : ` · Sum ${number(summary.sum)} · Avg ${number(summary.average!)}`)
  );
});
watch(activeId, () => {
  selectionSummary.value = null;
});
const {
  pendingClose,
  platformError,
  closeError,
  requestTabClose,
  requestTabsClose,
  keepEditing,
  discard,
  submitAndClose,
  saveFileAndClose,
  saveFilesAndQuit,
  keepDraftsAndQuit,
  fileSaving,
  editorReady,
  requestAppRestart,
} = useAppLifecycle({
  tabs,
  activeId,
  saveError,
  fileError,
  fileDirty,
  saveFile: saveSqlFile,
  persistWorkspace: persist,
  dialog,
  keepButton,
  addTab,
  restoreTab,
  closeTab,
  runQuery: runFromKeyboard,
  needsProtection: (id) => sessions.needsProtection(id) || edits.count(id) > 0,
  needsTabProtection: (id) => sessions.needsProtection(id),
  submitEdits: (target) =>
    !!target?.closest(".grid-scroll") &&
    edits.count(activeId.value) > 0 &&
    (void edits.submit(activeId.value), true),
  pendingEdits: (id) => edits.count(id),
  pendingTransaction: (id) => {
    const transaction = sessions.get(id).snapshot?.transaction;
    return transaction === "active" || transaction === "failed";
  },
  submitPending: (id) => edits.submit(id),
  closeSessions: () => sessions.closeAll(),
  focusEditor: () => editor.value?.focus(),
  goToTable: () => connectionManager.value?.goToTable(),
  recentTabs: () => recentTabs.value?.open(),
  commandPalette: () => palette.value?.open(),
  cancelQuery: cancelActive,
  formatSql: () => void formatActive(),
  findInResults,
  openSqlFile: () => void openSqlFile(),
  saveSqlFile: () => void saveSqlFile(),
  saveSqlFileAs: () => void saveSqlFileAs(),
});

function transferProfiles(action: "import" | "export") {
  if (sidebarHidden.value) toggleTree();
  void connectionManager.value?.transfer(action);
}

const themeNames: Record<ThemePreference, string> = {
  dark: "Dark",
  light: "Light",
  umber: "Umber",
  system: "System",
};
const paletteCommands = computed<PaletteCommand[]>(() => [
  { label: "Saved Queries", run: () => savedQueriesDialog.value?.open() },
  ...(QUERY_HISTORY_VISIBLE
    ? [{ label: "Query History", run: () => historyDialog.value?.open() }]
    : []),
  {
    label: "Go to Table",
    keywords: "schema explorer",
    keys: "Mod+O",
    run: () => connectionManager.value?.goToTable(),
  },
  { label: "Recent Tabs", keys: "Mod+E", run: () => recentTabs.value?.open() },
  { label: "New SQL Tab", keys: "Mod+T", run: addTab },
  { label: "Reopen Closed Tab", keys: "Shift+Mod+T", run: restoreTab },
  {
    label: "Close Tab",
    keys: "Mod+W",
    run: () => requestTabClose(activeId.value),
  },
  {
    label: "Open SQL File",
    keys: "Shift+Mod+O",
    run: () => void openSqlFile(),
  },
  { label: "Save SQL File", keys: "Mod+S", run: () => void saveSqlFile() },
  {
    label: "Save SQL File As",
    keys: "Shift+Mod+S",
    run: () => void saveSqlFileAs(),
  },
  {
    label: "Run Query or Selection",
    keys: "Mod+Enter",
    run: () => runFromKeyboard(),
  },
  {
    label: "Run Entire Script",
    keys: "Shift+Mod+Enter",
    run: () => runFromKeyboard(true),
  },
  ...(session.value.busy
    ? [{ label: "Cancel Query", keys: "Mod+.", run: cancelActive }]
    : []),
  { label: "Format SQL", keys: "Alt+Mod+L", run: () => void formatActive() },
  { label: "Find in Results", run: () => void resultOutput.value?.openFind() },
  {
    label: sidebarHidden.value
      ? "Show Connection Tree"
      : "Hide Connection Tree",
    run: toggleTree,
  },
  {
    label:
      verticalMode.value === "editor"
        ? "Restore Editor Panel"
        : "Expand Editor Panel",
    run: () => toggleVertical("editor"),
  },
  {
    label:
      verticalMode.value === "results"
        ? "Restore Results Panel"
        : "Expand Results Panel",
    run: () => toggleVertical("results"),
  },
  ...(desktop
    ? [
        {
          label: "Import Connection Profiles",
          run: () => transferProfiles("import"),
        },
      ]
    : []),
  ...(profiles.value.length
    ? [
        {
          label: "Export Connection Profiles",
          run: () => transferProfiles("export"),
        },
      ]
    : []),
  { label: "Settings", run: () => settingsDialog.value?.open() },
  ...THEMES.map((theme) => ({
    label: `Theme · ${themeNames[theme]}`,
    run: () => preferences.update({ theme }),
  })),
  ...profiles.value.flatMap((profile) => [
    ...(session.value.profileId !== profile.id &&
    !session.value.checking &&
    !session.value.closing
      ? [
          {
            label: `Switch Connection · ${profile.name}`,
            detail: profile.host,
            run: () => queryControls.value?.chooseConnection(profile.id),
          },
        ]
      : []),
    {
      label: `Session Monitor · ${profile.name}`,
      detail: profile.host,
      run: () => sessionMonitor.value?.open(profile),
    },
  ]),
]);
</script>

<template>
  <main
    class="workbench"
    :style="{
      '--sidebar-width': `${sidebarWidth}px`,
      '--results-height': `${resultsHeight}px`,
    }"
  >
    <div class="workspace-body">
      <aside
        v-show="!sidebarHidden"
        class="sidebar"
        aria-label="Database explorer"
      >
        <ConnectionManager
          ref="connectionManager"
          :states="connectionStates"
          :session-profile-id="session.profileId"
          :session-active="session.bound"
          @profiles="profiles = $event"
          @open="openTableRows"
          @console="openConsole"
          @monitor="sessionMonitor?.open($event)"
        />
      </aside>
      <ResizeHandle
        v-show="!sidebarHidden"
        label="Resize sidebar"
        axis="x"
        :value="sidebarWidth"
        :min="180"
        :max="sidebarMax"
        @change="sidebarWidth = $event"
      />
      <section
        class="query-workspace"
        :class="{
          'results-expanded': verticalMode === 'results',
          'editor-expanded': verticalMode === 'editor',
        }"
        aria-label="SQL workspace"
      >
        <WorkspaceTabs
          :tabs="tabs"
          :active-id="activeId"
          :tab-color="tabColor"
          :tab-detail="tabDetail"
          :tab-context="tabContext"
          :window-width="windowWidth"
          :sidebar-width="sidebarHidden ? 0 : sidebarWidth"
          @activate="activateTab"
          @add="addTab"
          @close="requestTabClose"
          @close-many="requestTabsClose"
          @move="move"
          @rename="renameTab"
          @focus-editor="editor?.focus()"
          @open-file="openSqlFile()"
          @save-file="saveSqlFile($event)"
          @save-file-as="saveSqlFileAs($event)"
        >
          <template #actions>
            <AppUpdates @restart="requestAppRestart" />
          </template>
        </WorkspaceTabs>
        <QueryControls
          ref="queryControls"
          :session="session"
          :color="colorOf(session.profileId)"
          :warn-after-seconds="preferences.values.transactionWarningSeconds"
          :profiles="profiles"
          :desktop="desktop"
          :has-sql="!!activeSql.trim()"
          :has-selection="!activeTab.state.selection.main.empty"
          :exporting-query="!!queryExport?.busy"
          :can-export-loaded="!!resultOutput?.canExportLoaded"
          :editor-expanded="verticalMode === 'editor'"
          @toggle-editor="toggleVertical('editor')"
          @export-loaded="resultOutput?.exportLoaded($event)"
          :databases="databases"
          :databases-loading="databasesLoading"
          :database="activeDatabase"
          :database-lock="
            activePage
              ? 'This tab reads a table in this database. Edit its statement, or open a console, to query another.'
              : ''
          "
          @select="selectConnection"
          @database="chooseDatabase"
          @load-databases="loadDatabases"
          @run="runFromKeyboard()"
          @run-mode="runWithMode($event)"
          @export-query="openQueryExport()"
          @cancel="sessions.cancel(activeId)"
          @disconnect="disconnect"
          @reconnect="reconnect"
          @history="historyDialog?.open()"
          @saved-queries="savedQueriesDialog?.open()"
          @settings="settingsDialog?.open()"
          @mode="sessions.setTransactionMode(activeId, $event)"
          @transaction="sessions.transaction(activeId, $event)"
        />
        <div
          v-if="queryExport"
          class="query-export-banner"
          role="status"
          :aria-live="queryExport.busy ? 'off' : 'polite'"
        >
          <span>{{ queryExportLabel }}</span>
          <button
            v-if="queryExport.busy && queryExport.stage !== 'choosing'"
            class="secondary-button"
            aria-label="Cancel export"
            :disabled="queryExport.cancelling"
            @click="cancelQueryExport"
          >
            Cancel
          </button>
          <button
            v-else-if="!queryExport.busy"
            class="query-export-dismiss"
            aria-label="Dismiss export status"
            @click="queryExport = null"
          >
            ×
          </button>
        </div>
        <div
          v-if="formatting"
          class="query-export-banner"
          role="status"
          aria-label="SQL formatting"
        >
          <span>Formatting SQL…</span>
          <button
            class="secondary-button"
            aria-label="Cancel formatting"
            @click="cancelFormatting"
          >
            Cancel
          </button>
        </div>
        <section
          v-show="verticalMode !== 'results'"
          class="editor-region"
          aria-label="Query editor"
        >
          <SqlEditor
            ref="editor"
            :tab="activeTab"
            :error="errorPosition"
            :engine="activeEngine"
            :completion="completion"
            :profile="activeProfile"
            :database="activeDatabase"
            @open="openTableRows"
            @reveal="connectionManager?.revealTable($event)"
            :appearance="editorAppearance"
            @change="update"
            @scroll="saveScroll"
            @ready="editorReady"
          />
        </section>
        <ResizeHandle
          v-show="verticalMode === 'split'"
          label="Resize results"
          axis="y"
          :value="resultsHeight"
          :min="130"
          :max="resultsMax"
          reverse
          @change="resultsHeight = $event"
        />
        <ResultOutput
          ref="resultOutput"
          :expanded="verticalMode === 'results'"
          @toggle-expand="toggleVertical('results')"
          :key="activeId"
          :tab-id="activeId"
          :order-error="orderError"
          :outcome="session.outcome"
          :latest-execution="session.latestExecution"
          :tabs="session.results"
          :selected-set-index="session.selectedSetIndex"
          :busy="session.busy || orderBusy"
          :can-navigate="canNavigate"
          :page="
            !session.outcome ||
            session.outcome?.result?.resultId === session.latestResultId
              ? activePage
              : null
          "
          :can-load="!!session.profileId && !session.busy && !session.closing"
          :edits="session.outcome?.status === 'running' ? null : activeEdits"
          :import-target="activeCsvTarget"
          :import-disabled-reason="csvImportDisabledReason"
          @imported="guarded(() => reloadPage(activeId))"
          @selection-summary="selectionSummary = $event"
          @export-query="openQueryExport($event)"
          @navigate="navigateError"
          @goto="guarded(() => goToPage($event))"
          @resize="guarded(() => resizePage($event))"
          @count="guarded(() => countPage($event))"
          @sort="guarded(() => sortPage($event))"
          @filter="guarded(() => filterPage($event))"
          @order="guarded(() => orderPage($event))"
          @stabilize-order="guarded(stabilizeOrder)"
          @load="guarded(loadRestoredPage)"
          @open-row="openRelatedRow"
          @select-tab="
            (resultId, setIndex) =>
              sessions.selectResult(activeId, resultId, setIndex)
          "
          @pin-tab="
            (resultId, setIndex) =>
              sessions.toggleResultPin(activeId, resultId, setIndex)
          "
        />
      </section>
    </div>
    <footer class="status-bar">
      <div>
        <span class="small-dot" />{{ tabDetail(activeId) }}
        <span class="status-divider">|</span><span>{{ executionStatus }}</span>
        <span v-if="selectedStatus" class="status-divider">|</span>
        <span v-if="selectedStatus" role="status">{{ selectedStatus }}</span>
        <span v-if="completionStatus" class="status-divider">|</span>
        <span
          v-if="completionStatus"
          role="status"
          :title="completionStatus.title"
          >{{ completionStatus.label }}</span
        >
      </div>
      <div>
        <div class="panel-actions" role="group" aria-label="Workspace panels">
          <button class="panel-action" @click="toggleTree">
            {{ sidebarHidden ? "Show tree" : "Hide tree" }}
          </button>
        </div>
        <button
          class="panel-action"
          title="Command palette (⌘K or Ctrl+K)"
          @click="palette?.open()"
        >
          Commands
        </button>
        <button class="settings-toggle" @click="settingsDialog?.open()">
          Settings
        </button>
        <button
          v-if="DiagnosticsPanel"
          class="diagnostics-toggle"
          :aria-expanded="showDiagnostics"
          @click="showDiagnostics = !showDiagnostics"
        >
          Diagnostics</button
        ><span>{{ cursor }}</span>
      </div>
    </footer>
    <div
      v-if="
        platformError || saveError || fileError || fileNotice || recoveryNotice
      "
      class="platform-error"
      role="alert"
    >
      {{
        platformError || saveError || fileError || fileNotice || recoveryNotice
      }}
    </div>
    <CommandPalette ref="palette" :commands="paletteCommands" />
    <SettingsDialog ref="settingsDialog" />
    <QueryParametersDialog ref="queryParametersDialog" />
    <QuerySafetyDialog ref="querySafetyDialog" />
    <component
      :is="DiagnosticsPanel"
      v-if="DiagnosticsPanel && showDiagnostics"
      :tab-count="tabs.length"
    />
    <RecentTabs
      ref="recentTabs"
      :tabs="recentSummaries"
      :color-of="tabColor"
      :detail-of="tabDetail"
      @choose="activateTab"
    />
    <QueryHistory
      v-if="QUERY_HISTORY_VISIBLE"
      ref="history"
      :profiles="profiles"
      :profile-id="session.profileId"
      @recall="recallIntoNewTab"
      @save="
        (sql, entry) =>
          savedQueriesDialog?.openToSave(
            sql,
            entry.profileId,
            entry.database,
            entry.targetKey ?? null,
          )
      "
    />
    <SavedQueries
      ref="savedQueries"
      :profiles="profiles"
      :profile-id="session.profileId"
      :database="saveableDatabase ?? ''"
      :target-key="saveableTargetKey"
      :current-sql="saveableSql"
      @open="openSavedQuery"
    />
    <SessionMonitor ref="sessionMonitor" />
    <dialog
      ref="discardDialog"
      class="discard-dialog"
      @cancel.prevent="keepEditing"
    >
      <template v-if="pendingClose?.kind === 'file'">
        <div class="dialog-symbol" aria-hidden="true">!</div>
        <h2>Save {{ pendingClose.title }}?</h2>
        <p>This SQL file has changes that are not saved to disk.</p>
        <p v-if="closeError" role="alert" class="query-error">
          {{ closeError }}
        </p>
        <div class="dialog-actions">
          <button
            ref="keepButton"
            class="secondary-button"
            :disabled="fileSaving"
            @click="keepEditing"
          >
            Cancel
          </button>
          <button class="danger-button" :disabled="fileSaving" @click="discard">
            Don't Save
          </button>
          <button :disabled="fileSaving" @click="saveFileAndClose">Save</button>
        </div>
      </template>
      <template v-else-if="pendingClose?.kind === 'app-files'">
        <div class="dialog-symbol" aria-hidden="true">!</div>
        <h2>Save SQL files before quitting?</h2>
        <p>File changes can be saved to disk or kept as workspace drafts.</p>
        <p v-if="closeError" role="alert" class="query-error">
          {{ closeError }}
        </p>
        <div class="dialog-actions">
          <button
            ref="keepButton"
            class="secondary-button"
            :disabled="fileSaving"
            @click="keepEditing"
          >
            Cancel
          </button>
          <button
            class="secondary-button"
            :disabled="fileSaving || !!saveError"
            @click="keepDraftsAndQuit"
          >
            Keep Drafts
          </button>
          <button :disabled="fileSaving" @click="saveFilesAndQuit">
            Save to Files
          </button>
        </div>
      </template>
      <form v-else method="dialog" @submit.prevent="discard">
        <div class="dialog-symbol" aria-hidden="true">!</div>
        <h2>
          {{
            pendingClose?.kind === "tab"
              ? `Close ${pendingClose.title}?`
              : "Close SonicDB?"
          }}
        </h2>
        <p>
          {{
            pendingClose?.kind === "tab"
              ? `Active work will be cancelled and open transactions rolled back.${edits.count(pendingClose.id) ? " Unsaved changes to its table will be lost." : ""} You can restore the tab with ⌘⇧T.`
              : saveError
                ? "SQL text could not be saved. Closing now may lose it. Active work will be cancelled and open transactions rolled back."
                : "SQL tabs are saved locally. Active work will be cancelled, open transactions rolled back, and session state released."
          }}
        </p>
        <p v-if="closeError" role="alert" class="query-error">
          {{ closeError }}
        </p>
        <div class="dialog-actions">
          <button
            v-if="
              (pendingClose?.kind === 'tab' && edits.count(pendingClose.id)) ||
              (pendingClose?.kind === 'app' &&
                tabs.some((tab) => edits.count(tab.id)))
            "
            type="button"
            @click="submitAndClose"
          >
            Apply and close
          </button>
          <button
            ref="keepButton"
            type="button"
            class="secondary-button"
            @click="keepEditing"
          >
            Keep editing</button
          ><button class="danger-button" type="submit">
            {{
              pendingClose?.kind === "tab"
                ? "Discard and close"
                : "Close SonicDB"
            }}
          </button>
        </div>
      </form>
    </dialog>
    <dialog
      ref="pendingDialog"
      class="discard-dialog"
      aria-label="Unsaved changes"
      @cancel.prevent="resolvePending('cancel')"
    >
      <h2>Unsaved changes</h2>
      <p>
        You have {{ pendingCount }} unsaved
        {{ pendingCount === 1 ? "change" : "changes" }} in {{ pendingTitle }}.
      </p>
      <p v-if="pendingError" role="alert" class="query-error">
        {{ pendingError }}
      </p>
      <div class="dialog-actions">
        <button @click="resolvePending('submit')">Apply</button>
        <button class="danger-button" @click="resolvePending('discard')">
          Discard
        </button>
        <button class="secondary-button" @click="resolvePending('cancel')">
          Cancel
        </button>
      </div>
    </dialog>
    <QueryExportDialog
      v-if="exportDialogOpen"
      @close="closeQueryExport()"
      @export="startQueryExport"
    />
  </main>
</template>
