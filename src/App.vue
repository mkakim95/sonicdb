<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "./features";
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onBeforeUnmount,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import ResultOutput from "./components/ResultOutput.vue";
import QueryControls from "./components/QueryControls.vue";
import QuerySafetyDialog from "./components/QuerySafetyDialog.vue";
import { useQueryExecution } from "./queries/useQueryExecution";
import { captureExecution } from "./queries/errors";
import type { ConnectionProfile } from "./connections/types";
import { useTableBrowser } from "./queries/useTableBrowser";
import { useTableEdits, type GridEdits } from "./queries/useTableEdits";
import type { CsvImportTarget } from "./queries/csvImport";
import { metadataApi } from "./metadata/api";
import { parseRelationId } from "./metadata/tableData";
import { restoreTablePage } from "./queries/tableTabSnapshot";
import { relationId } from "./metadata/tree";
import type { RowTarget } from "./queries/references";
import { resultApi } from "./queries/results";
import QueryExportDialog from "./components/QueryExportDialog.vue";
import {
  fullExportApi,
  exportFormatLabels,
  type ExportOptions,
  type FullExportProgress,
} from "./queries/fullExport";
import { resultErrorText } from "./queries/resultError";
import type { HistoryEntry } from "./queries/history";
import {
  canRunQuery,
  connectionState,
  type ConnectionState,
} from "./queries/status";
import SqlEditor from "./components/SqlEditor.vue";
import ConnectionManager from "./components/ConnectionManager.vue";
import QueryHistory from "./components/QueryHistory.vue";
import SessionMonitor from "./components/SessionMonitor.vue";
import RecentTabs from "./components/RecentTabs.vue";
import type { ConsoleRequest } from "./components/SchemaExplorer.vue";
import { useConnectionColors } from "./connections/colors";
import ResizeHandle from "./components/ResizeHandle.vue";
import { createSqlState, type EditorAppearance } from "./editor/config";
import { useWorkspace } from "./editor/useWorkspace";
import {
  createSqlFormatter,
  sameFormatTarget,
  type FormatTarget,
} from "./editor/formatClient";
import { useSqlFiles } from "./editor/useSqlFiles";
import { useWorkbenchLayout } from "./editor/useWorkbenchLayout";
import { consoleDatabase } from "./metadata/completion";
import { formatCount, formatRows } from "./formatCount";
import type { SelectionSummary } from "./queries/selectionSummary";
import { useMenu } from "./components/useMenu";
import { useConsoleMetadata } from "./metadata/useConsoleMetadata";
import { useAppLifecycle } from "./platform/useAppLifecycle";
import SettingsDialog from "./components/SettingsDialog.vue";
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
  setText,
  setPage,
  setTable,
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
const { sidebarWidth, resultsHeight, windowWidth, sidebarMax, resultsMax } =
  useWorkbenchLayout();
const editor = useTemplateRef<InstanceType<typeof SqlEditor>>("editor");
const tabStrip = useTemplateRef<HTMLElement>("tabStrip");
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
const sessionMonitor =
  useTemplateRef<InstanceType<typeof SessionMonitor>>("sessionMonitor");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
const settingsDialog =
  useTemplateRef<InstanceType<typeof SettingsDialog>>("settingsDialog");
const showDiagnostics = ref(false);
const profiles = ref<ConnectionProfile[]>([]);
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
      querySafetyDialog.value?.confirm({ sql, warnings, target }) ??
      Promise.resolve(false)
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
    const relation = table ? parseRelationId(table.nodeId) : null;
    const tableMatches =
      !table ||
      (profile?.engine === table.engine &&
        (table.engine !== "postgresql" ||
          relation?.database === (binding.database || profile?.database)));
    if (
      profile?.targetKey &&
      profile.targetKey === binding.targetKey &&
      tableMatches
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
  for (const profile of available) {
    const before = previous.find((item) => item.id === profile.id);
    if (!before || !!before.readOnly === !!profile.readOnly) continue;
    for (const [id, state] of Object.entries(sessions.states)) {
      if (state.profileId !== profile.id) continue;
      void sessions
        .rebind(id, profile.id, state.database)
        .then(() => {
          if (profile.readOnly) return;
          // A draft staged before read-only was enabled belongs to its old
          // result. Keep it until the user submits or reverts it explicitly.
          if (edits.tabs[id]?.state === "editable" && edits.count(id)) return;
          const table = getTable(id);
          const page = table
            ? restoreTablePage(
                table,
                getState(id)?.doc.toString() ?? "",
                getBinding(id),
              )
            : null;
          if (page)
            void edits.load(
              id,
              profile.id,
              page.source.nodeId,
              page.source.from,
            );
          else edits.forget(id);
        })
        .catch(() => {
          // Session cleanup reports its own error beside the toolbar.
        });
    }
  }
});
watch(
  () =>
    Object.entries(sessions.states).map(
      ([id, tab]) => [id, tab.profileId, tab.database] as const,
    ),
  (bindings) => {
    for (const [id, profileId, database] of bindings) {
      if (!profileId) continue;
      const profile = profiles.value.find((item) => item.id === profileId);
      if (profile?.targetKey)
        setBinding(id, { profileId, database, targetKey: profile.targetKey });
    }
  },
);
async function doSelectConnection(profileId: string) {
  const id = activeId.value;
  const previousBinding = getBinding(id);
  if (!(await switchConnection(profileId))) return;
  const table = getTable(id);
  const chosen = profiles.value.find((profile) => profile.id === profileId);
  if (
    table &&
    (!chosen ||
      chosen.engine !== table.engine ||
      chosen.targetKey !== previousBinding?.targetKey)
  ) {
    closePage(id);
    setTable(id, null);
    edits.forget(id);
  }
  if (
    !profileId ||
    !profiles.value.find((profile) => profile.id === profileId)?.targetKey
  )
    setBinding(id, null);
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
}

/** Double-clicking a tab names it; Enter keeps the name, Escape does not. */
const renaming = ref("");
const renameInput = useTemplateRef<HTMLInputElement[]>("renameInput");
async function startRename(id: string) {
  renaming.value = id;
  await nextTick();
  renameInput.value?.[0]?.focus();
  renameInput.value?.[0]?.select();
}
function finishRename(event: Event, keep = true) {
  const id = renaming.value;
  if (!id) return;
  renaming.value = "";
  if (keep) {
    const state = sessions.states[id];
    const profile = profiles.value.find(({ id }) => id === state?.profileId);
    rename(
      id,
      (event.target as HTMLInputElement).value,
      profile ? consoleTitle(profile, state!.database) : untitled(id),
    );
  }
  editor.value?.focus();
}
/** The colour of the connection a tab runs on, if it was given one. */
const tabColor = (id: string) => colorOf(sessions.states[id]?.profileId);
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
const formatter = createSqlFormatter();
const formatting = ref(false);
let formatTarget: FormatTarget | null = null;
function currentFormatTarget(): FormatTarget {
  return {
    tabId: activeId.value,
    state: activeTab.value.state,
    engine: activeEngine.value,
  };
}
function cancelFormatting() {
  formatTarget = null;
  formatting.value = false;
  formatter.cancel();
}
/** ⌥⌘L parses in a lazy worker; only an unchanged target receives its edit. */
async function formatActive() {
  if (formatTarget) cancelFormatting();
  const target = currentFormatTarget();
  formatTarget = target;
  formatting.value = true;
  const outcome = await formatter.format(target.state, target.engine);
  if (formatTarget !== target) return;
  formatTarget = null;
  formatting.value = false;
  if (!sameFormatTarget(target, currentFormatTarget()) || !outcome) return;
  if ("error" in outcome) sessions.note(target.tabId, outcome.error);
  else {
    sessions.note(target.tabId, "");
    editor.value?.dispatch(outcome.change);
  }
}
// Synchronous invalidation also catches changing away and back before a reply.
watch(
  currentFormatTarget,
  (target) => {
    if (formatTarget && !sameFormatTarget(formatTarget, target))
      cancelFormatting();
  },
  { flush: "sync" },
);
onBeforeUnmount(cancelFormatting);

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
/**
 * The ordinary run action takes a selection or the cursor statement. Shift
 * runs the whole document explicitly; the highlight shows exactly what was
 * sent without replacing the editor selection the user was typing with.
 */
function doRunFromKeyboard(fullDocument = false) {
  const state = activeTab.value.state;
  const range = fullDocument
    ? { from: 0, sql: state.doc.toString() }
    : captureExecution(
        state,
        activeProfile.value?.engine ?? session.value.snapshot?.engine,
      );
  if (canRunQuery(session.value, desktop, !!range.sql.trim())) {
    editor.value?.highlightExecution(range.from, range.from + range.sql.length);
    void runQuery(fullDocument);
  }
}
function runFromKeyboard(fullDocument = false) {
  if (activePage.value && edits.count(activeId.value))
    void guarded(() => doRunFromKeyboard(fullDocument));
  else doRunFromKeyboard(fullDocument);
}
type QueryExportState = FullExportProgress & {
  id: string;
  formatLabel: string;
  busy: boolean;
  message: string;
};
const queryExport = ref<QueryExportState | null>(null);
const exportDialogOpen = ref(false);
const queryExportLabel = computed(() => {
  const current = queryExport.value;
  if (!current) return "";
  if (!current.busy) return current.message;
  if (current.message) return current.message;
  if (current.cancelling)
    return `Cancelling export… ${formatRows(current.rows)} written.`;
  if (current.stage === "choosing")
    return `Choose a ${current.formatLabel} destination…`;
  if (current.stage === "connecting") return "Connecting for full export…";
  if (current.stage === "finishing")
    return `Finishing ${current.formatLabel}… ${formatRows(current.rows)} written.`;
  return `${formatRows(current.rows)} written · ${formatCount(current.bytes)} bytes`;
});
async function startQueryExport(options: ExportOptions) {
  exportDialogOpen.value = false;
  if (queryExport.value?.busy) return;
  const current = session.value;
  const sql = captureExecution(activeTab.value.state, activeEngine.value).sql;
  if (!current.profileId || !canRunQuery(current, desktop, !!sql.trim()))
    return;
  const database =
    current.snapshot?.connected && current.snapshot.engine === "clickhouse"
      ? current.snapshot.currentDatabase || current.database
      : current.database;
  const id = crypto.randomUUID();
  queryExport.value = {
    id,
    busy: true,
    formatLabel: exportFormatLabels[options.format],
    stage: "choosing",
    rows: 0,
    bytes: 0,
    cancelling: false,
    message: "",
  };
  const refresh = async () => {
    try {
      const progress = await fullExportApi.progress(id);
      if (progress && queryExport.value?.id === id && queryExport.value.busy)
        Object.assign(queryExport.value, progress);
    } catch {
      // The command's final response supplies the actionable error.
    }
  };
  const poll = setInterval(() => void refresh(), 250);
  try {
    const outcome = await fullExportApi.start(
      id,
      current.profileId,
      database,
      sql,
      options,
    );
    if (queryExport.value?.id === id)
      queryExport.value.message =
        outcome.status === "saved"
          ? `Exported ${formatRows(outcome.rowsExported)} to ${exportFormatLabels[options.format]}.`
          : "Export cancelled.";
  } catch (error) {
    if (queryExport.value?.id === id)
      queryExport.value.message = resultErrorText(
        error,
        "Could not export this query.",
      );
  } finally {
    clearInterval(poll);
    if (queryExport.value?.id === id) queryExport.value.busy = false;
  }
}
async function cancelQueryExport() {
  const current = queryExport.value;
  if (!current?.busy || current.stage === "choosing" || current.cancelling)
    return;
  current.message = "";
  current.cancelling = true;
  try {
    await fullExportApi.cancel(current.id);
  } catch (error) {
    if (queryExport.value?.id === current.id) {
      current.cancelling = false;
      queryExport.value.message = resultErrorText(
        error,
        "Could not cancel export.",
      );
    }
  }
}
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
/**
 * Paging through a relation the tree opened. The pager owns the statement in
 * those tabs and everything behind it; the workbench only hands it the editor
 * it writes through and the sessions it runs on.
 */
const {
  activePage,
  openTableRows,
  restorePage,
  loadPage,
  reloadPage,
  goToPage,
  resizePage,
  sortPage,
  filterPage,
  orderPage,
  countPage,
  closePage,
  runQuery,
} = useTableBrowser({
  activeId,
  text: (id) => getState(id)?.doc.toString(),
  sessions,
  openTab: (sql, title) => {
    editor.value?.captureScroll();
    return add(sql, title).id;
  },
  setText,
  setPage,
  runQuery: executeQuery,
  defaultPageSize: () => preferences.values.defaultPageSize,
  onOpened: (id, source, profile) => {
    if (profile.targetKey)
      setBinding(id, {
        profileId: profile.id,
        database: source.database,
        targetKey: profile.targetKey,
      });
    if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
    else if (profile.engine === "postgresql")
      void edits.load(id, profile.id, source.nodeId, source.from);
    else edits.readonly(id, "ClickHouse tables are read-only here.");
  },
});
for (const tab of tabs.value) {
  const table = getTable(tab.id);
  const binding = getBinding(tab.id);
  const page = table
    ? restoreTablePage(table, getState(tab.id)?.doc.toString() ?? "", binding)
    : null;
  if (page) restorePage(tab.id, page);
}
async function loadRestoredPage() {
  const id = activeId.value;
  const page = activePage.value;
  const profile = profiles.value.find(
    (item) => item.id === sessions.get(id).profileId,
  );
  const binding = getBinding(id);
  if (
    !page ||
    !profile ||
    !binding ||
    profile.targetKey !== binding.targetKey ||
    profile.engine !== page.source.engine ||
    (profile.engine === "postgresql" &&
      parseRelationId(page.source.nodeId)?.database !==
        (binding.database || profile.database)) ||
    !canRunQuery(sessions.get(id), desktop, !!getState(id)?.doc.length)
  )
    return;
  await loadPage();
  const state = sessions.get(id);
  if (
    activeId.value !== id ||
    activePage.value !== page ||
    state.outcome?.result?.resultId !== state.latestResultId ||
    state.outcome?.status !== "completed"
  )
    return;
  if (!edits.tabs[id]) {
    if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
    else if (profile.engine === "postgresql")
      await edits.load(id, profile.id, page.source.nodeId, page.source.from);
    else edits.readonly(id, "ClickHouse tables are read-only here.");
  }
}
const edits = useTableEdits({
  canEdit: (id) =>
    !profiles.value.find((profile) => profile.id === sessions.get(id).profileId)
      ?.readOnly,
  relation: metadataApi.relation,
  copyRange: resultApi.copyRange,
  readVersion: resultApi.rowVersion,
  currentResult: (id) => {
    const state = sessions.get(id);
    return state.outcome?.result?.resultId === state.latestResultId
      ? state.latestResultId
      : "__no_current_table_result__";
  },
  run: (id, sql) => sessions.run(id, sql),
  session: (id) => ({
    outcome: sessions.get(id).latestExecution,
    snapshot: sessions.get(id).snapshot,
    error: sessions.get(id).error,
  }),
  reloadPage,
});
watch(
  [
    () => session.value.outcome?.result?.resultId,
    () => session.value.outcome?.status,
    () => session.value.outcome?.result?.status,
  ],
  ([resultId, outcomeStatus, resultStatus]) => {
    const id = activeId.value;
    const page = activePage.value;
    const result = session.value.outcome?.result;
    if (
      !resultId ||
      resultId !== session.value.latestResultId ||
      !result ||
      !page ||
      outcomeStatus !== "completed" ||
      resultStatus !== "completed"
    )
      return;
    if (edits.count(id) > 0) {
      void edits.relocate(
        id,
        resultId,
        result.sets[0]?.rowCount ?? 0,
        result.sets[0]?.columns.map((column) => column.name) ?? [],
      );
      return;
    }
    // A restored tab also supports the ordinary Run action. It must first
    // finish reading the page before fetching keys and enabling edits.
    if (edits.tabs[id]) return;
    const profile = profiles.value.find(
      (item) => item.id === sessions.get(id).profileId,
    );
    const binding = getBinding(id);
    if (
      !profile ||
      !binding ||
      profile.targetKey !== binding.targetKey ||
      profile.engine !== page.source.engine ||
      (profile.engine === "postgresql" &&
        parseRelationId(page.source.nodeId)?.database !==
          (binding.database || profile.database))
    )
      return;
    if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
    else if (profile.engine === "postgresql")
      void edits.load(id, profile.id, page.source.nodeId, page.source.from);
    else edits.readonly(id, "ClickHouse tables are read-only here.");
  },
);
const activeEdits = computed<GridEdits | null>(() => {
  if (!activePage.value) return null;
  const id = activeId.value;
  const tab = edits.tabs[id];
  if (!tab) return null;
  const result = session.value.outcome?.result;
  const versioned =
    session.value.outcome?.status === "completed" &&
    result?.status === "completed" &&
    result.resultId === session.value.latestResultId &&
    result.tableNodeId === activePage.value.source.nodeId &&
    result.sets[0]?.rowVersions === true;
  const readOnly = !!activeProfile.value?.readOnly;
  const guardedState = versioned && !readOnly ? tab.state : "readonly";
  const guardedReason = readOnly
    ? ""
    : versioned || tab.state === "readonly"
      ? tab.reason
      : "This result has no reliable row versions. Load the table again to edit.";
  return {
    state: tab.relocating ? "loading" : guardedState,
    reason: guardedReason,
    error: tab.error,
    submitting: tab.submitting,
    count: edits.count(id),
    summary: edits.summary(id),
    info: tab.info,
    inserts: edits.inserts(id),
    deleted: (row) => edits.deleted(id, row),
    addRow: () => edits.addRow(id),
    duplicate: async (row) => {
      const result = sessions.get(id).outcome?.result;
      return result?.resultId
        ? edits.duplicateRow(
            id,
            result.resultId,
            row,
            result.sets[0]?.columns.map((item) => item.name) ?? [],
          )
        : null;
    },
    deleteRows: async (rows) => {
      const result = sessions.get(id).outcome?.result;
      if (result?.resultId)
        await edits.deleteRows(
          id,
          result.resultId,
          rows,
          result.sets[0]?.columns.map((item) => item.name) ?? [],
        );
    },
    restoreRow: (row) => edits.restoreRow(id, row),
    setNew: (insertId, column, value) =>
      edits.setNew(id, insertId, column, value),
    removeInsert: (insertId) => edits.removeInsert(id, insertId),
    editable: (column) =>
      versioned && !readOnly && !tab.relocating && edits.editable(id, column),
    value: (row, column) => edits.value(id, row, column),
    begin: async (row, column) => {
      if (!versioned || readOnly) return undefined;
      const result = sessions.get(id).outcome?.result;
      if (!result?.resultId) return undefined;
      const pending = await edits.begin(
        id,
        result.resultId,
        row,
        result.sets[0]?.columns.map((item) => item.name) ?? [],
        [column],
      );
      return pending?.original[column];
    },
    prepareRow: async (row, wanted) => {
      if (!versioned || readOnly)
        return "This result is no longer editable. Reload the table.";
      const result = sessions.get(id).outcome?.result;
      if (!result?.resultId) return "The table result is no longer available.";
      const pending = await edits.begin(
        id,
        result.resultId,
        row,
        result.sets[0]?.columns.map((item) => item.name) ?? [],
        wanted,
      );
      return pending
        ? null
        : edits.tabs[id]?.error ||
            `Could not prepare row ${row + 1} for editing.`;
    },
    release: (row) => edits.release(id, row),
    set: (row, column, value) => edits.set(id, row, column, value),
    revertCell: (row, column) => edits.revertCell(id, row, column),
    revertAll: () => edits.revertAll(id),
    submit: () => edits.submit(id),
    script: () => edits.script(id),
  };
});
const activeCsvTarget = computed<CsvImportTarget | null>(() => {
  const page = activePage.value;
  const profile = activeProfile.value;
  const binding = getBinding(activeId.value);
  if (
    !page ||
    !profile ||
    !binding ||
    profile.engine !== "postgresql" ||
    profile.readOnly ||
    !profile.targetKey ||
    binding.targetKey !== profile.targetKey ||
    binding.profileId !== profile.id ||
    parseRelationId(page.source.nodeId)?.database !==
      (binding.database || profile.database)
  )
    return null;
  return {
    profileId: profile.id,
    expectedTargetKey: profile.targetKey,
    nodeId: page.source.nodeId,
  };
});
const csvImportDisabledReason = computed(() => {
  if (session.value.busy) return "Wait for the current query to finish.";
  if (session.value.snapshot?.transaction !== "none")
    return "Finish the current transaction before importing CSV.";
  if (activeEdits.value?.count)
    return "Submit or revert pending changes before importing CSV.";
  return "";
});
function openRelatedRow(target: RowTarget) {
  const page = activePage.value;
  const profile = activeProfile.value;
  if (!page || !profile) return;
  const database = parseRelationId(page.source.nodeId)?.database ?? null;
  void openTableRows(
    {
      profile,
      node: {
        id: relationId(database, target.namespace, target.relation),
        kind: "table",
        name: target.relation,
        detail: "",
        expandable: true,
      },
    },
    target.filter,
  );
}
function activateTab(id: string) {
  if (id === activeId.value) return;
  editor.value?.captureScroll();
  activate(id);
}
async function closeTab(id: string, discard = false) {
  editor.value?.captureScroll();
  await sessions.close(id);
  closePage(id);
  edits.forget(id);
  close(id, discard);
}
function restoreTab() {
  editor.value?.captureScroll();
  const tab = restoreClosed();
  if (tab?.table) {
    const page = restoreTablePage(
      tab.table,
      tab.state.doc.toString(),
      tab.binding,
    );
    if (page) restorePage(tab.id, page);
  }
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
const tabMenuId = ref("");
const tabMenuPoint = ref({ x: 0, y: 0 });
const {
  root: tabMenuRoot,
  menu: tabMenuItems,
  open: tabMenuOpen,
  openMenu: showTabMenu,
  closeMenu: hideTabMenu,
  move: moveTabMenu,
  onEscape: escapeTabMenu,
  onFocusOut: tabMenuFocusOut,
} = useMenu(() =>
  tabStrip.value?.querySelector<HTMLElement>(
    `.tab-item[data-tab-id="${tabMenuId.value}"] [role="tab"]`,
  ),
);
void tabMenuRoot;
void tabMenuItems;
function openTabMenu(event: MouseEvent, id: string) {
  tabMenuId.value = id;
  tabMenuPoint.value = {
    x: Math.min(event.clientX, window.innerWidth - 180),
    y: Math.min(event.clientY, window.innerHeight - 245),
  };
  void showTabMenu();
}
function closeOnAuxClick(event: MouseEvent, id: string) {
  if (event.button === 1) requestTabClose(id);
}
let draggedTab = "";
function startTabDrag(event: DragEvent, id: string) {
  draggedTab = id;
  event.dataTransfer?.setData("text/plain", id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}
function dropTab(event: DragEvent, target: string) {
  if (!draggedTab || draggedTab === target) return;
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  move(draggedTab, target, event.clientX > (box.left + box.right) / 2);
  draggedTab = "";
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
  cancelQuery: cancelActive,
  formatSql: () => void formatActive(),
  findInResults,
  openSqlFile: () => void openSqlFile(),
  saveSqlFile: () => void saveSqlFile(),
  saveSqlFileAs: () => void saveSqlFileAs(),
});
function fileTabMenu(action: "open" | "save" | "saveAs") {
  const id = tabMenuId.value;
  hideTabMenu(false);
  if (action === "open") void openSqlFile();
  else if (action === "save") void saveSqlFile(id);
  else void saveSqlFileAs(id);
}
function closeTabMenu(action: "one" | "others" | "all" | "right") {
  const id = tabMenuId.value;
  const index = tabs.value.findIndex((tab) => tab.id === id);
  hideTabMenu(false);
  if (index < 0) return;
  const ids =
    action === "one"
      ? [id]
      : action === "others"
        ? tabs.value.filter((tab) => tab.id !== id).map((tab) => tab.id)
        : action === "right"
          ? tabs.value.slice(index + 1).map((tab) => tab.id)
          : tabs.value.map((tab) => tab.id);
  requestTabsClose(ids);
}
/**
 * Keep the active tab inside the visible strip. Tabs do not shrink, so once
 * they overflow a newly opened one sits past the right edge with nothing to
 * show the user where it went. Only the strip's own scroll position is
 * touched, never an ancestor's.
 */
function revealActiveTab() {
  const strip = tabStrip.value;
  const active = strip?.querySelector<HTMLElement>(".tab-item.active");
  if (!strip || !active) return;
  const stripBox = strip.getBoundingClientRect();
  const tabBox = active.getBoundingClientRect();
  if (tabBox.left < stripBox.left)
    strip.scrollLeft -= stripBox.left - tabBox.left;
  else if (tabBox.right > stripBox.right)
    strip.scrollLeft += tabBox.right - stripBox.right;
}

// Opening, switching and closing all move the active tab, and the strip also
// narrows when the window or the sidebar is resized.
watch(
  () => [
    activeId.value,
    tabs.value.length,
    windowWidth.value,
    sidebarWidth.value,
  ],
  async () => {
    await nextTick();
    revealActiveTab();
  },
);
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
      <aside class="sidebar" aria-label="Database explorer">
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
        label="Resize sidebar"
        axis="x"
        :value="sidebarWidth"
        :min="180"
        :max="sidebarMax"
        @change="sidebarWidth = $event"
      />
      <section class="query-workspace" aria-label="SQL workspace">
        <div class="tab-bar">
          <div
            ref="tabStrip"
            class="sql-tabs"
            role="tablist"
            aria-label="SQL tabs"
          >
            <div
              v-for="tab in tabs"
              :key="tab.id"
              :data-tab-id="tab.id"
              draggable="true"
              :class="[
                'tab-item',
                { active: tab.id === activeId, colored: !!tabColor(tab.id) },
              ]"
              :style="
                tabColor(tab.id)
                  ? { '--connection-color': tabColor(tab.id) }
                  : undefined
              "
              @contextmenu.prevent="openTabMenu($event, tab.id)"
              @auxclick="closeOnAuxClick($event, tab.id)"
              @dragstart="startTabDrag($event, tab.id)"
              @dragend="draggedTab = ''"
              @dragover.prevent
              @drop.prevent="dropTab($event, tab.id)"
            >
              <input
                v-if="renaming === tab.id"
                ref="renameInput"
                class="tab-rename"
                aria-label="Tab name"
                :value="tab.title"
                maxlength="200"
                spellcheck="false"
                @keydown.enter.prevent="finishRename($event)"
                @keydown.esc.prevent="finishRename($event, false)"
                @blur="finishRename($event)"
              />
              <button
                v-else
                role="tab"
                :aria-selected="tab.id === activeId"
                :aria-label="tab.title"
                :title="`${tabDetail(tab.id)} — double-click to rename`"
                @click="activateTab(tab.id)"
                @dblclick="startRename(tab.id)"
              >
                <span class="sql-glyph" aria-hidden="true">SQL</span
                >{{ tab.title
                }}<span
                  v-if="tab.fileDirty"
                  class="file-dirty"
                  aria-label="Unsaved file changes"
                  title="Unsaved file changes"
                  >•</span
                >
              </button>
              <button
                class="tab-close"
                :aria-label="`Close ${tab.title}`"
                @click="requestTabClose(tab.id)"
              >
                ×
              </button>
            </div>
          </div>
          <button
            class="new-tab icon-button"
            aria-label="New SQL tab"
            title="New SQL tab (⌘/Ctrl+T)"
            @click="addTab"
          >
            +
          </button>
        </div>
        <QueryControls
          :session="session"
          :color="colorOf(session.profileId)"
          :warn-after-seconds="preferences.values.transactionWarningSeconds"
          :profiles="profiles"
          :desktop="desktop"
          :has-sql="!!activeSql.trim()"
          :exporting-query="!!queryExport?.busy"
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
          @export-query="exportDialogOpen = true"
          @cancel="sessions.cancel(activeId)"
          @disconnect="disconnect"
          @history="historyDialog?.open()"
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
        <section class="editor-region" aria-label="Query editor">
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
          :key="activeId"
          :tab-id="activeId"
          :outcome="session.outcome"
          :latest-execution="session.latestExecution"
          :tabs="session.results"
          :selected-set-index="session.selectedSetIndex"
          :busy="session.busy"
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
          @navigate="navigateError"
          @goto="guarded(() => goToPage($event))"
          @resize="guarded(() => resizePage($event))"
          @count="guarded(() => countPage($event))"
          @sort="guarded(() => sortPage($event))"
          @filter="guarded(() => filterPage($event))"
          @order="guarded(() => orderPage($event))"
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
    <div
      v-if="tabMenuOpen"
      ref="tabMenuRoot"
      class="tab-context-menu"
      :style="{ left: `${tabMenuPoint.x}px`, top: `${tabMenuPoint.y}px` }"
      @keydown.esc.stop.prevent="escapeTabMenu()"
      @keydown.down.stop.prevent="moveTabMenu(1)"
      @keydown.up.stop.prevent="moveTabMenu(-1)"
      @focusout="tabMenuFocusOut"
    >
      <div ref="tabMenuItems" role="menu" aria-label="SQL tab actions">
        <button role="menuitem" @click="fileTabMenu('open')">
          Open SQL File…
        </button>
        <button role="menuitem" @click="fileTabMenu('save')">
          Save SQL File
        </button>
        <button role="menuitem" @click="fileTabMenu('saveAs')">
          Save SQL File As…
        </button>
        <hr />
        <button role="menuitem" @click="closeTabMenu('one')">Close</button>
        <button role="menuitem" @click="closeTabMenu('others')">
          Close Others
        </button>
        <button role="menuitem" @click="closeTabMenu('right')">
          Close to the Right
        </button>
        <button role="menuitem" @click="closeTabMenu('all')">Close All</button>
      </div>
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
      v-if="platformError || saveError || fileError || fileNotice"
      class="platform-error"
      role="alert"
    >
      {{ platformError || saveError || fileError || fileNotice }}
    </div>
    <SettingsDialog ref="settingsDialog" />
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
            Submit and close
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
        <button @click="resolvePending('submit')">Submit</button>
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
      @close="exportDialogOpen = false"
      @export="startQueryExport"
    />
  </main>
</template>
