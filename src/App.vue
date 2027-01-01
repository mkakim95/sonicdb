<script setup lang="ts">
import {
  shortcutLabel,
  macKeyboard as canRevealExport,
} from "./platform/shortcutLabels";
import { QUERY_HISTORY_VISIBLE } from "./features";
import {
  computed,
  nextTick,
  defineAsyncComponent,
  inject,
  reactive,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { isProduction } from "./connections/production";
import { sqlRelationName } from "./queries/resultTabPresentation";
import { currentConsoleTarget } from "./editor/consoleTarget";
import ToolIcon from "./components/ToolIcon.vue";
import ResultOutput from "./components/ResultOutput.vue";
import QueryControls from "./components/QueryControls.vue";
import CommandPalette from "./components/CommandPalette.vue";
import { workbenchCommands } from "./editor/workbenchCommands";
import PendingEditsDialog from "./components/PendingEditsDialog.vue";
import WorkspaceCloseDialog from "./components/WorkspaceCloseDialog.vue";
import QueryParametersDialog from "./components/QueryParametersDialog.vue";
import QuerySafetyDialog from "./components/QuerySafetyDialog.vue";
import { useQueryExecution } from "./queries/useQueryExecution";
import { useTableWorkspace } from "./queries/useTableWorkspace";
import { captureExecution } from "./queries/errors";
import type { ConnectionProfile } from "./connections/types";
import { kubeRouteLabel } from "./connections/kube";
import { serverLabel } from "./queries/sessions";
import { tableRouteMatches } from "./queries/tableRoute";
import QueryExportDialog from "./components/QueryExportDialog.vue";
import RedshiftS3Dialog from "./components/RedshiftS3Dialog.vue";
import type { RedshiftS3Options } from "./queries/redshiftS3";
import { useQueryExport } from "./queries/useQueryExport";
import type { HistoryEntry } from "./queries/history";
import {
  canRunQuery,
  connectionLabel,
  connectionState,
  sessionState,
  sessionLabel,
  type ConnectionState,
} from "./queries/status";
import SqlEditor from "./components/SqlEditor.vue";
import type { EditorState, Transaction } from "@codemirror/state";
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
import { workspaceStorageKey } from "./editor/workspaceStorage";
import { useSqlFormatting } from "./editor/useSqlFormatting";
import { useSqlFiles } from "./editor/useSqlFiles";
import {
  MIN_SIDEBAR_WIDTH,
  useWorkbenchLayout,
  type VerticalMode,
} from "./editor/useWorkbenchLayout";
import { consoleDatabase } from "./metadata/completion";
import { formatCount, formatRows } from "./formatCount";
import type { SelectionSummary } from "./queries/selectionSummary";
import { setWorkbenchTitle } from "./platform/desktop";
import WorkspaceTabs from "./components/WorkspaceTabs.vue";
import { useConsoleMetadata } from "./metadata/useConsoleMetadata";
import { useAppLifecycle } from "./platform/useAppLifecycle";
import SettingsDialog from "./components/SettingsDialog.vue";
import WorkbenchNotices from "./components/WorkbenchNotices.vue";
import AppUpdates from "./components/AppUpdates.vue";
import { usePreferences } from "./settings/usePreferences";
import { resolvedThemeKey } from "./settings/theme";
import type { DiagramRequest, DiagramTarget } from "./diagram/target";
import "./style.css";

const ErDiagram = defineAsyncComponent(
  () => import("./components/ErDiagram.vue"),
);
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
const workspace = useWorkspace(
  (doc) => createSqlState(doc, editorAppearance.value),
  inject(workspaceStorageKey),
);
const {
  tabs,
  activeTab,
  editorTab,
  activeId,
  hasSql,
  hasSelection,
  saveError,
  saveFailure,
  canRetrySave,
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
  flushPending,
  hasUnsavedDrafts,
  getFile,
  fileDirty,
} = workspace;
const {
  open: openSqlFile,
  save: saveSqlFile,
  saveAs: saveSqlFileAs,
  error: fileError,
  failure: fileFailure,
  notice: fileNotice,
} = useSqlFiles(workspace);
const { colorOf } = useConnectionColors();
const diagramTabs = computed(() =>
  tabs.value.flatMap(({ id, diagram }) =>
    diagram ? [{ id, target: diagram }] : [],
  ),
);
const diagramFocus = reactive(new Map<string, string>());
const {
  sidebarWidth,
  resultsHeight,
  sidebarHidden,
  verticalMode: storedMode,
  windowWidth,
  sidebarMax,
  resultsMax,
  resetSidebarWidth,
  resetResultsHeight,
  toggleTree,
} = useWorkbenchLayout(() => preferences.values.interfaceScale / 100);
const editor = useTemplateRef<InstanceType<typeof SqlEditor>>("editor");
const pendingEditsDialog =
  useTemplateRef<InstanceType<typeof PendingEditsDialog>>("pendingEditsDialog");
async function guarded(
  action: () => void | Promise<void>,
  closesSession = false,
) {
  if (
    resultOutput.value?.deferInspectorDiscard(
      () => void guarded(action, closesSession),
    )
  )
    return;
  const id = activeId.value;
  const title = tabs.value.find((tab) => tab.id === id)?.title;
  if (pendingEditsDialog.value) {
    await pendingEditsDialog.value.guarded(id, title, action, closesSession);
  } else if (!edits.count(id)) {
    await action();
  }
}
async function closeResult(resultId: string, setIndex: number) {
  const id = activeId.value;
  const close = () => sessions.closeResult(id, resultId, setIndex);
  if (resultId !== sessions.get(id).latestResultId) return close();
  resultOutput.value?.commitCellEdit();
  await guarded(close);
}
const historyDialog =
  useTemplateRef<InstanceType<typeof QueryHistory>>("history");
const savedQueriesDialog =
  useTemplateRef<InstanceType<typeof SavedQueries>>("savedQueries");
const sessionMonitor =
  useTemplateRef<InstanceType<typeof SessionMonitor>>("sessionMonitor");
const closeDialog =
  useTemplateRef<InstanceType<typeof WorkspaceCloseDialog>>("closeDialog");
const palette = useTemplateRef<InstanceType<typeof CommandPalette>>("palette");
const queryControls =
  useTemplateRef<InstanceType<typeof QueryControls>>("queryControls");
const workspaceTabs =
  useTemplateRef<InstanceType<typeof WorkspaceTabs>>("workspaceTabs");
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
  mapEditorChanges,
  errorPosition,
  navigateError,
  runQuery: executeQuery,
  disconnect,
  reconnect,
  reconnectAll,
  lostTabCount,
  switchDatabase,
  switchConnection,
} = useQueryExecution({
  isPrivate: workspace.isPrivate,
  activeId,
  activeTab,
  getState,
  routeFor: (id, profileId) =>
    getBinding(id)?.targetKey ??
    profiles.value.find((p) => p.id === profileId)?.targetKey ??
    null,
  engineOf: (id) =>
    profiles.value.find(
      (profile) => profile.id === sessions.states[id]?.profileId,
    )?.engine,
  revealActiveError: (error) => {
    if (verticalMode.value === "results") {
      toggleVertical("results");
      void nextTick(() => editor.value?.revealError(error));
    } else editor.value?.revealError(error);
  },
  autoReconnect: computed(() => preferences.values.autoReconnect),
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
  for (const tab of tabs.value) {
    const id =
      sessions.states[tab.id]?.profileId || getBinding(tab.id)?.profileId;
    if (
      available.some((profile) => profile.id === id && profile.privateSession)
    )
      workspace.makePrivate(tab.id);
  }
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
      if (profile?.privateSession) workspace.makePrivate(id);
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
  void guarded(() => doSelectConnection(profileId), true);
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
const activeConnectionState = computed(() =>
  connectionState([session.value], session.value.profileId),
);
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
  databasesError,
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
    void guarded(
      () =>
        switchDatabase(consoleDatabase(profile, name), reconnect).then(
          () => {},
        ),
      true,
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
    !!request.profile.privateSession,
  );
  sessions.select(
    tab.id,
    request.profile.id,
    consoleDatabase(request.profile, request.database),
  );
  if (!request.run) revealEditor();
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

function duplicateTab(id: string) {
  const source = namedTabs.value.find((tab) => tab.id === id);
  const state = getState(id);
  if (!source || !state) return;
  editor.value?.captureScroll();
  if (source.diagram) {
    workspace.addDiagram(source.diagram, `${source.title} (copy)`);
    return;
  }
  const copy = add(
    state.doc.toString(),
    `${source.title} (copy)`,
    false,
    source.privateSession,
  );
  const original = sessions.states[id];
  const binding = getBinding(id);
  const table = getTable(id);
  const profile = profiles.value.find(
    (item) => item.id === original?.profileId,
  );
  const database = table
    ? original?.database
    : (original?.snapshot?.currentDatabase ?? original?.database);
  if (
    !table &&
    original?.snapshot?.connected &&
    original.snapshot.engine === "clickhouse" &&
    original.snapshot.currentDatabase == null
  ) {
    sessions.note(
      copy.id,
      "Choose a connection before running this copy. The original session’s current database is unknown.",
    );
    return;
  }
  if (binding)
    setBinding(copy.id, { ...binding, database: database ?? binding.database });
  if (table) {
    workspace.setTable(copy.id, { ...table });
    restoreTable(copy.id);
  }
  if (
    profile &&
    (!binding ||
      (table
        ? tableRouteMatches(profile, binding, table)
        : profile.targetKey === binding.targetKey))
  ) {
    sessions.select(copy.id, profile.id, database);
  } else if (binding || original?.profileId) {
    sessions.note(
      copy.id,
      "Choose a connection before running this copy. The original route changed or was removed.",
    );
  }
}
const diagramForTab = (id: string) =>
  diagramTabs.value.find((tab) => tab.id === id)?.target;

function profileForTab(id: string) {
  const diagram = diagramForTab(id);
  const profileId = diagram?.profileId ?? sessions.states[id]?.profileId;
  return profiles.value.find(
    (profile) =>
      profile.id === profileId &&
      (!diagram || (profile.targetKey || null) === diagram.targetKey),
  );
}

function renameTab(id: string, title: string) {
  const diagram = diagramForTab(id);
  if (diagram) {
    rename(id, title.trim() || diagramTitle(diagram), diagramTitle(diagram));
    return;
  }
  const state = sessions.states[id];
  const profile = profiles.value.find(({ id }) => id === state?.profileId);
  rename(
    id,
    title,
    profile ? consoleTitle(profile, state!.database) : untitled(id),
  );
}
/** The colour of the connection a tab runs on, if it was given one. */
const tabColor = (id: string) =>
  colorOf(diagramForTab(id)?.profileId ?? sessions.states[id]?.profileId);
const tabReadOnly = (id: string) => !!profileForTab(id)?.readOnly;
const tabContext = (id: string, title: string) => {
  const diagram = diagramForTab(id);
  const state = sessions.states[id];
  const profile = profileForTab(id);
  if (!profile) return "No connection";
  if (diagram)
    return [profile.name, diagram.database].filter(Boolean).join(" · ");
  const titleContext = title.replace(/ — console(?: \d+)?(?: \(copy\))*$/, "");
  return [...new Set([profile.name, state?.database || profile.database])]
    .filter((name) => name && name !== titleContext)
    .join(" · ");
};
// Derive labels without renaming saved drafts or triggering autosave.
// Only scan a bounded prefix, and reuse names for inactive documents.
function documentOf(id: string) {
  return id === activeId.value
    ? workspace.activeDocument.value
    : workspace.documents.value.get(id);
}
const cachedNames = new WeakMap<
  typeof workspace.activeDocument.value,
  { engine: ConnectionProfile["engine"]; name?: string }
>();
function relationFor(id: string) {
  const doc = documentOf(id);
  if (!doc?.length) return;
  const engine = profileForTab(id)?.engine ?? "postgresql";
  const cached = cachedNames.get(doc);
  if (cached?.engine === engine) return cached.name;
  const name = sqlRelationName(doc.sliceString(0, 4096), engine)?.trim();
  cachedNames.set(doc, { engine, name });
  return name;
}
const activeRelation = computed(() =>
  activeTab.value.auto ? relationFor(activeId.value) : undefined,
);
const namedTabs = computed(() => {
  const taken = new Set(tabs.value.map((tab) => tab.title));
  return tabs.value.map((tab) => {
    if (!tab.auto || tab.table || tab.file || tab.diagram) return tab;
    const name =
      tab.id === activeId.value ? activeRelation.value : relationFor(tab.id);
    if (!name) return tab;
    let title = name;
    for (let i = 2; taken.has(title); i++) title = name + " " + i;
    taken.add(title);
    return { ...tab, title };
  });
});
watch(
  [
    () =>
      namedTabs.value.find((tab) => tab.id === activeId.value)?.title ??
      activeTab.value.title,
    () => profileForTab(activeId.value)?.name ?? "No connection",
  ],
  ([title, connection]) =>
    setWorkbenchTitle(`${title} — ${connection} — SonicDB`),
  { immediate: true },
);
const tabState = (id: string) => {
  const s = sessions.states[id];
  return {
    production: isProduction(profileForTab(id)?.id),
    running: !!s?.busy,
    transaction: !!s?.snapshot?.connected && s.snapshot.transaction !== "none",
    edits: edits.count(id) > 0,
  };
};
const tabDetail = (id: string) => {
  const state = sessions.states[id];
  const profile = profileForTab(id);
  if (!profile) return getFile(id)?.path ?? "No connection";
  const diagram = diagramForTab(id);
  // A forwarded profile's host is only `localhost`; the cluster route is what
  // tells dev, staging and prod apart.
  return [
    getFile(id)?.path,
    isProduction(profile.id) && "PROD",
    profile.name,
    profile.kube && `k8s ${kubeRouteLabel(profile.kube)}`,
    diagram
      ? (diagram.database ?? diagram.namespace)
      : state?.database || profile.database,
    // Where the open session really is: a forwarded localhost says nothing.
    state?.snapshot?.connected &&
      state.snapshot.server &&
      serverLabel(state.snapshot.server),
  ]
    .filter(Boolean)
    .join(" · ");
};
const recentTabs =
  useTemplateRef<InstanceType<typeof RecentTabs>>("recentTabs");
const recentSummaries = computed(() => {
  const byId = new Map(namedTabs.value.map((tab) => [tab.id, tab]));
  return recent.value.flatMap((id) => byId.get(id) ?? []);
});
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
const inspectors = new Map<string, { open: boolean; width: number }>();
const inspector = computed(() => {
  const tab = activeId.value;
  let state = inspectors.get(tab);
  if (!state) {
    state = reactive({ open: false, width: 350 });
    inspectors.set(tab, state);
  }
  return state;
});
function findInResults(target: HTMLElement | null) {
  if (!target?.closest(".result-region")) return false;
  void resultOutput.value?.openFind();
  return true;
}

function addPrivateTab() {
  editor.value?.captureScroll();
  add("", undefined, true, true);
  revealEditor();
}
function addTab() {
  editor.value?.captureScroll();
  add();
  revealEditor();
}
const diagramTitle = (target: DiagramTarget) =>
  `${target.namespace} — ER Diagram`;
function openDiagram({ target, tableId }: DiagramRequest) {
  const existing = diagramTabs.value.find(
    ({ target: current }) =>
      current.profileId === target.profileId &&
      current.targetKey === target.targetKey &&
      current.database === target.database &&
      current.namespace === target.namespace,
  );
  if (!existing) editor.value?.captureScroll();
  const tab = existing ?? workspace.addDiagram(target, diagramTitle(target));
  if (tableId) diagramFocus.set(tab.id, tableId);
  if (existing) activateTab(tab.id);
}
function readSaveableSql() {
  // Keep the selection when present, otherwise the whole tab.
  const state = activeTab.value.state;
  const range = state.selection.main;
  return range.empty
    ? state.doc.toString()
    : state.sliceDoc(range.from, range.to);
}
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
function insertSql(sql: string) {
  revealEditor();
  editor.value?.dispatch(activeTab.value.state.replaceSelection(sql));
}
async function insertExplorerSql(sql: string) {
  if (activeTab.value.diagram) {
    const diagrams = new Set(diagramTabs.value.map((tab) => tab.id));
    const target = recent.value.find((id) => !diagrams.has(id));
    if (target) activateTab(target);
    else addTab();
    await nextTick();
  }
  if (verticalMode.value === "results") {
    toggleVertical("results");
    await nextTick();
  }
  insertSql(sql);
}
type RunMode = "default" | "current" | "selection" | "all" | "explain";
async function doRun(mode: RunMode = "default") {
  if (activeTab.value.diagram) return;
  const id = activeId.value;
  const { profileId, database } = session.value;
  const state = activeTab.value.state;
  const fullDocument = mode === "all";
  const engine = activeProfile.value?.engine ?? session.value.snapshot?.engine;
  const selection = state.selection.main;
  if (mode === "selection" && selection.empty) return;
  const range = fullDocument
    ? { document: state.doc, from: 0, sql: state.doc.toString(), engine }
    : captureExecution(state, engine, mode === "current");
  if (
    canRunQuery(
      session.value,
      desktop,
      !!range.sql.trim(),
      preferences.values.autoReconnect,
    )
  ) {
    const request =
      mode !== "explain" &&
      activePage.value &&
      range.sql === state.doc.toString()
        ? undefined
        : queryParametersDialog.value?.open(range, activeEngine.value, id);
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
    if (
      activeProfile.value?.redshiftDataApi &&
      session.value.transactionMode === "manual"
    )
      sessions.setTransactionMode(id, "auto");
    try {
      const origin = parameters ? { ...range, parameters } : range;
      await runQuery(
        fullDocument,
        mode === "explain" ? { ...origin, explain: true } : origin,
      );
    } finally {
      if (id === activeId.value && !session.value.busy)
        editor.value?.finishExecution();
    }
  }
}
function runFromKeyboard(fullDocument = false) {
  runWithMode(fullDocument ? "all" : "default");
}
function runWithMode(mode: RunMode) {
  void guarded(() => doRun(mode));
}
function updateEditor(
  state: EditorState,
  id: string,
  transactions: readonly Transaction[],
) {
  mapEditorChanges(id, transactions);
  if (id === activeId.value) update(state);
}
const {
  queryExport,
  exportDialogOpen,
  openQueryExport,
  closeQueryExport,
  queryExportLabel,
  exportPreview,
  exportProblem,
  revealExport,
  startQueryExport,
  cancelQueryExport,
} = useQueryExport({
  session,
  state: () => activeTab.value.state,
  engine: () => activeEngine.value,
  targetKey: () => getBinding(activeId.value)?.targetKey ?? null,
  currentKey: (id) =>
    profiles.value.find((p) => p.id === id)?.targetKey ?? null,
  usesDataApi: (id) =>
    Boolean(
      profiles.value.find((profile) => profile.id === id)?.redshiftDataApi,
    ),
  desktop,
});
const redshiftS3 = ref<{
  query: string;
  profileId: string;
  targetKey: string;
  database: string;
  target: string;
  readOnly: boolean;
} | null>(null);
function openRedshiftS3() {
  const profile = activeProfile.value;
  if (profile?.engine !== "redshift") return;
  const database = activeDatabase.value;
  const binding = getBinding(activeId.value);
  redshiftS3.value = {
    query: captureExecution(activeTab.value.state, "redshift").sql,
    profileId: profile.id,
    targetKey: binding?.targetKey ?? profile.targetKey ?? "",
    database,
    target: [profile.name, database].filter(Boolean).join(" · "),
    readOnly: profile.readOnly,
  };
}
function openRedshiftS3Sql(sql: string, command: RedshiftS3Options["command"]) {
  const request = redshiftS3.value;
  if (!request) return;
  redshiftS3.value = null;
  const profile = profiles.value.find((item) => item.id === request.profileId);
  const title = command === "unload" ? "UNLOAD to S3" : "COPY from S3";
  if (
    profile?.engine === "redshift" &&
    request.targetKey &&
    profile.targetKey === request.targetKey
  ) {
    openConsole({ profile, database: request.database, sql, title });
  } else {
    editor.value?.captureScroll();
    const tab = add(sql, title);
    sessions.note(tab.id, "Choose the Redshift connection for this statement.");
  }
  if (verticalMode.value === "results") toggleVertical("results");
  void nextTick(() => editor.value?.focus());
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
  applyClauses,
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
const modes = reactive(new Map<string, VerticalMode>());
const verticalMode = computed<VerticalMode>(
  () => modes.get(activeId.value) ?? (activePage.value ? "results" : "split"),
);
function toggleVertical(mode: Exclude<VerticalMode, "split">) {
  modes.set(activeId.value, verticalMode.value === mode ? "split" : mode);
}
function revealEditor() {
  if (verticalMode.value === "results") modes.set(activeId.value, "split");
  void nextTick(() => editor.value?.focus());
}

const tableTab = computed(() => !!getTable(activeId.value));
// Measure the space below the toolbar, including when controls wrap at high zoom.
const split = useTemplateRef<HTMLElement>("split");
const available = ref(0);
const compact = ref(false);
watch(
  split,
  (el, _, cleanup) => {
    if (!el) return;
    const measure = () => {
      available.value = el.clientHeight - 1;
      compact.value = el.clientWidth < 800;
    };
    // Switching the toolbar layout can change the space being observed.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(el);
    measure();
    cleanup(() => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    });
  },
  { flush: "post" },
);
const tableHeights = reactive(new WeakMap<object, number>());
const splitMax = computed(() =>
  activePage.value ? Math.max(130, available.value - 56) : resultsMax.value,
);
const splitHeight = computed(() => {
  const page = activePage.value;
  if (!page) return resultsHeight.value;
  const lines = Math.min(5, workspace.activeDocument.value.lines);
  const desired = Math.max(
    70,
    36 + lines * preferences.values.editorFontSize * 1.6,
  );
  return Math.min(
    splitMax.value,
    Math.max(130, tableHeights.get(page) ?? available.value - desired),
  );
});
function resizeSplit(height?: number) {
  const page = activePage.value;
  if (page) {
    if (height === undefined) tableHeights.delete(page);
    else tableHeights.set(page, height);
  } else if (height === undefined) resetResultsHeight();
  else resultsHeight.value = height;
}
if (!tableTab.value && !activeTab.value.diagram)
  modes.set(activeId.value, storedMode.value);
watch(
  [activeId, tableTab, verticalMode],
  ([id, table, mode], previous) => {
    if (previous?.[0] === id && previous[1] && !table) modes.delete(id);
    storedMode.value = table || activeTab.value.diagram ? "split" : mode;
  },
  { immediate: true },
);
function consoleDestination() {
  const id = activeId.value;
  const state = session.value;
  if (
    !desktop ||
    activeTab.value.diagram ||
    state.closing ||
    state.checking ||
    state.busy
  )
    return null;
  const table = activePage.value?.source;
  if (getTable(id) && !table) return null;
  return currentConsoleTarget(
    activeProfile.value,
    getBinding(id),
    activeDatabase.value,
    sessionDatabase.value,
    table,
  );
}
function newConsole() {
  const target = consoleDestination();
  if (!target) return;
  openConsole(target);
  revealEditor();
}
function activateTab(id: string) {
  if (id === activeId.value) return;
  editor.value?.captureScroll();
  activate(id);
}
async function closeTab(id: string, discard = false) {
  editor.value?.captureScroll();
  await sessions.close(id);
  closeTable(id);
  modes.delete(id);
  inspectors.delete(id);
  diagramFocus.delete(id);
  queryParametersDialog.value?.forget(id);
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
const shortcuts = {
  settings: () => settingsDialog.value?.open(),
  queryHistory: () => historyDialog.value?.open(),
  savedQueries: () => savedQueriesDialog.value?.open(),
  toggleTree,
  selectTab: (index: number) => {
    const tab = tabs.value[index];
    if (tab) activateTab(tab.id);
  },
  stepTab: (step: number) => {
    const list = tabs.value;
    const index = list.findIndex((tab) => tab.id === activeId.value);
    const next = list[(index + step + list.length) % list.length];
    if (next) activateTab(next.id);
  },
  addTab,
  restoreTab,
  runQuery: runFromKeyboard,
  submitEdits: (target: HTMLElement | null) =>
    !!target?.closest(".grid-scroll") &&
    edits.count(activeId.value) > 0 &&
    (void edits.submit(activeId.value), true),
  goToTable: () => connectionManager.value?.goToTable(),
  focusSidebarSearch: async () => {
    if (sidebarHidden.value) {
      toggleTree();
      await nextTick();
    }
    void connectionManager.value?.focusSearch();
  },
  recentTabs: () => recentTabs.value?.open(),
  commandPalette: () => palette.value?.open(),
  cancelQuery: cancelActive,
  formatSql: () => void formatActive(),
  findInResults,
  openSqlFile: () => void openSqlFile(),
  saveSqlFile: () => void saveSqlFile(),
  saveSqlFileAs: () => void saveSqlFileAs(),
};
const {
  pendingClose,
  platformFailure,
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
  applyingClose,
  closingApp,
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
  flushWorkspace: flushPending,
  hasUnsavedDrafts,
  commitCellEdit: () => resultOutput.value?.commitCellEdit(),
  dialog: computed(() => closeDialog.value?.dialog ?? null),
  keepButton: computed(() => closeDialog.value?.keepButton ?? null),
  closeTab,
  needsProtection: (id) =>
    sessions.needsProtection(id) ||
    edits.count(id) > 0 ||
    (workspace.isPrivate(id) && !getFile(id) && !!getState(id)?.doc.length),
  pendingEdits: (id) => edits.count(id),
  pendingTransaction: (id) => {
    const state = sessions.get(id);
    const transaction = state.snapshot?.transaction;
    return (
      state.transactionMode === "manual" ||
      transaction === "active" ||
      transaction === "failed"
    );
  },
  submitPending: (id) => edits.submit(id),
  closeSessions: () => sessions.closeAll(),
  focusEditor: revealEditor,
  shortcuts,
});

const hasCloseEdits = computed(() => {
  const pending = pendingClose.value;
  if (pending?.kind === "tab") return edits.count(pending.id) > 0;
  return (
    pending?.kind === "app" && tabs.value.some((tab) => edits.count(tab.id))
  );
});

function transferProfiles(action: "import" | "export") {
  if (sidebarHidden.value) toggleTree();
  void connectionManager.value?.transfer(action);
}

const paletteCommands = computed(() =>
  workbenchCommands({
    session: session.value,
    profiles: profiles.value,
    desktop,
    theme: preferences.values.theme,
    sidebarHidden: sidebarHidden.value,
    verticalMode: verticalMode.value,
    lineWrapping: preferences.values.editorLineWrapping,
    actions: {
      ...shortcuts,
      expandWildcard:
        tableTab.value || activeTab.value.diagram
          ? undefined
          : () => {
              const id = activeId.value;
              revealEditor();
              void nextTick(() => {
                if (id === activeId.value) void editor.value?.expandWildcard();
              });
            },
      newConsole: consoleDestination() ? newConsole : undefined,
      savedQueries: () => savedQueriesDialog.value?.open(),
      queryHistory: () => historyDialog.value?.open(),
      closeTab: () => requestTabClose(activeId.value),
      duplicateTab: () => duplicateTab(activeId.value),
      renameTab: () => workspaceTabs.value?.startRename(activeId.value),
      findInResults: () => void resultOutput.value?.openFind(),
      exportResults: queryControls.value?.canExport
        ? () => void queryControls.value?.showExport()
        : undefined,
      commitTransaction: queryControls.value?.canCommit
        ? () => queryControls.value?.transact("commit")
        : undefined,
      rollBackTransaction: queryControls.value?.canRollBack
        ? () => queryControls.value?.transact("rollback")
        : undefined,
      switchDatabase: queryControls.value?.canSwitchDatabase
        ? () => void queryControls.value?.showDatabase()
        : undefined,
      toggleWrap: () =>
        preferences.update({
          editorLineWrapping: !preferences.values.editorLineWrapping,
        }),
      toggleTree,
      toggleVertical,
      transferProfiles,
      settings: () => settingsDialog.value?.open(),
      setTheme: (theme) => preferences.update({ theme }),
      chooseConnection: (id) => queryControls.value?.chooseConnection(id),
      openMonitor: (profile) => sessionMonitor.value?.open(profile),
    },
  }),
);
</script>

<template>
  <main
    class="workbench"
    :inert="closingApp"
    :style="{
      '--sidebar-width': `${sidebarWidth}px`,
      '--results-height': `${splitHeight}px`,
    }"
  >
    <div class="workspace-body">
      <aside v-show="!sidebarHidden" class="sidebar" aria-label="Connections">
        <ConnectionManager
          ref="connectionManager"
          :states="connectionStates"
          :session-profile-id="
            activeTab.diagram?.profileId ?? session.profileId
          "
          :session-database="
            activeTab.diagram?.database ?? sessionDatabase ?? activeDatabase
          "
          :session-active="session.bound"
          @profiles="profiles = $event"
          @open="openTableRows"
          @diagram="openDiagram"
          @console="openConsole"
          @insert="insertExplorerSql"
          @monitor="sessionMonitor?.open($event)"
        />
      </aside>
      <ResizeHandle
        v-show="!sidebarHidden"
        label="Resize sidebar"
        axis="x"
        :value="sidebarWidth"
        :min="MIN_SIDEBAR_WIDTH"
        :max="sidebarMax"
        @change="sidebarWidth = $event"
        @dblclick="resetSidebarWidth"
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
          ref="workspaceTabs"
          :tabs="namedTabs"
          :active-id="activeId"
          :tab-color="tabColor"
          :tab-read-only="tabReadOnly"
          :tab-state="tabState"
          :tab-detail="tabDetail"
          :tab-context="tabContext"
          :window-width="windowWidth"
          :sidebar-width="sidebarHidden ? 0 : sidebarWidth"
          @activate="activateTab"
          @add="addTab"
          @add-private="addPrivateTab"
          @close="requestTabClose"
          @close-many="requestTabsClose"
          @move="move"
          @rename="renameTab"
          @duplicate="duplicateTab"
          @focus-editor="editor?.focus()"
          @open-file="openSqlFile()"
          @save-file="saveSqlFile($event)"
          @save-file-as="saveSqlFileAs($event)"
        >
          <template #actions>
            <span id="available-update-action" />
          </template>
        </WorkspaceTabs>
        <ErDiagram
          v-for="tab in diagramTabs"
          v-show="activeId === tab.id"
          :key="tab.id"
          :active="activeId === tab.id"
          :target="tab.target"
          :focus-table="diagramFocus.get(tab.id)"
          :profile="
            profiles.find((profile) => profile.id === tab.target.profileId)
          "
          @ready="editorReady"
          @table-focused="diagramFocus.delete(tab.id)"
          @console="openConsole"
        />
        <QueryControls
          v-if="!activeTab.diagram"
          ref="queryControls"
          :compact="compact"
          :can-new-console="!!consoleDestination()"
          @new-console="newConsole"
          :session="session"
          :color="colorOf(session.profileId)"
          :warn-after-seconds="preferences.values.transactionWarningSeconds"
          :lost-tab-count="lostTabCount"
          :auto-reconnect="preferences.values.autoReconnect"
          :profiles="profiles"
          :desktop="desktop"
          :has-sql="hasSql"
          :has-selection="hasSelection"
          :formatting="formatting"
          :exporting-query="!!queryExport?.busy"
          :can-export-loaded="!!resultOutput?.canExportLoaded"
          :table-tab="tableTab"
          :showing-sql="verticalMode !== 'results'"
          @toggle-sql="
            verticalMode === 'results'
              ? revealEditor()
              : modes.set(activeId, 'results')
          "
          :editor-expanded="verticalMode === 'editor'"
          @toggle-editor="toggleVertical('editor')"
          @export-loaded="resultOutput?.exportLoaded($event)"
          :databases="databases"
          :databases-loading="databasesLoading"
          :databases-error="databasesError"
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
          @format="formatActive()"
          @export-query="openQueryExport()"
          @redshift-s3="openRedshiftS3"
          @cancel="sessions.cancel(activeId)"
          @disconnect="disconnect"
          @reconnect="reconnect"
          @reconnect-all="reconnectAll"
          @history="historyDialog?.open()"
          @saved-queries="savedQueriesDialog?.open()"
          @settings="settingsDialog?.open()"
          @mode="sessions.setTransactionMode(activeId, $event)"
          @transaction="sessions.transaction(activeId, $event)"
        />
        <div
          v-if="!activeTab.diagram && queryExport"
          class="query-export-banner"
          role="status"
          :aria-live="queryExport.busy ? 'off' : 'polite'"
        >
          <span>{{ queryExportLabel }}</span
          ><button
            v-if="queryExport.saved && canRevealExport()"
            class="secondary-button"
            @click="revealExport"
          >
            Reveal in Finder
          </button>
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
          v-if="!activeTab.diagram && formatting"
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
        <div class="sql-split" ref="split" v-if="!activeTab.diagram">
          <section
            v-show="verticalMode !== 'results'"
            id="sql-region"
            class="editor-region"
            aria-label="Query editor"
          >
            <SqlEditor
              ref="editor"
              :tab="editorTab"
              :table-tab="tableTab"
              :busy="session.busy"
              :error="errorPosition"
              :engine="activeEngine"
              :completion="completion"
              :profile="activeProfile"
              :database="activeDatabase"
              @open="openTableRows"
              @reveal="connectionManager?.revealTable($event)"
              :appearance="editorAppearance"
              @change="updateEditor"
              @scroll="saveScroll"
              @ready="editorReady"
            />
          </section>
          <ResizeHandle
            v-show="verticalMode === 'split'"
            label="Resize results"
            axis="y"
            :value="splitHeight"
            :min="130"
            :max="splitMax"
            reverse
            @change="resizeSplit($event)"
            @dblclick="resizeSplit()"
          />
          <ResultOutput
            ref="resultOutput"
            :compact="compact"
            v-model:inspector-open="inspector.open"
            v-model:inspector-width="inspector.width"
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
            @clauses="guarded(() => applyClauses($event))"
            @filter="guarded(() => filterPage($event))"
            @order="guarded(() => orderPage($event))"
            @stabilize-order="guarded(stabilizeOrder)"
            @load="guarded(loadRestoredPage)"
            @open-row="openRelatedRow"
            @select-tab="
              (resultId, setIndex) =>
                sessions.selectResult(activeId, resultId, setIndex)
            "
            @close-tab="closeResult"
            @pin-tab="
              (resultId, setIndex) =>
                sessions.toggleResultPin(activeId, resultId, setIndex)
            "
          />
        </div>
      </section>
    </div>
    <footer class="status-bar">
      <div v-if="activeTab.diagram">
        <span class="status-detail"
          >{{ activeTab.diagram.database ?? activeTab.diagram.namespace }} · ER
          Diagram</span
        >
      </div>
      <div v-else>
        <span
          class="connection-status"
          role="status"
          aria-label="Connection status"
          :title="sessionLabel(sessionState(session))"
        >
          <span
            class="status-dot"
            :data-state="activeConnectionState"
            aria-hidden="true"
          ></span>
          {{ connectionLabel(activeConnectionState) }}
        </span>
        <span class="status-detail" :title="tabDetail(activeId)">{{
          tabDetail(activeId)
        }}</span>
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
          <button
            class="panel-action"
            :title="shortcutLabel('toggleTree', 'Toggle connections')"
            @click="toggleTree"
          >
            <ToolIcon name="sidebar" /><span class="sr-only">{{
              sidebarHidden ? "Show connections" : "Hide connections"
            }}</span>
          </button>
        </div>
        <button
          class="panel-action"
          :title="shortcutLabel('palette', 'Command palette')"
          @click="palette?.open()"
        >
          <ToolIcon name="commands" /><span class="sr-only">Commands</span>
        </button>
        <button
          class="settings-toggle"
          :title="shortcutLabel('settings', 'Settings')"
          @click="settingsDialog?.open()"
        >
          Settings
        </button>
        <AppUpdates @restart="requestAppRestart" />
        <button
          v-if="DiagnosticsPanel"
          class="diagnostics-toggle"
          :aria-expanded="showDiagnostics"
          @click="showDiagnostics = !showDiagnostics"
        >
          Diagnostics</button
        ><span v-if="!activeTab.diagram" class="status-cursor">{{
          cursor
        }}</span>
      </div>
    </footer>
    <WorkbenchNotices
      :sources="[
        {
          key: 'platform',
          text: platformFailure?.text,
          severity: 'error',
          occurrence: platformFailure,
        },
        {
          key: 'workspace',
          text: saveError,
          severity: 'error',
          occurrence: saveFailure,
          action: canRetrySave
            ? { label: 'Retry Save', run: persist }
            : undefined,
        },
        {
          key: 'file-error',
          text: fileError,
          severity: 'error',
          occurrence: fileFailure,
        },
        { key: 'file-notice', text: fileNotice, severity: 'info' },
        { key: 'recovery', text: recoveryNotice, severity: 'info' },
      ]"
    />
    <CommandPalette ref="palette" :commands="paletteCommands" />
    <SettingsDialog
      ref="settingsDialog"
      :clear-drafts="workspace.clearDrafts"
    />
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
      :document-of="documentOf"
      :color-of="tabColor"
      :detail-of="tabDetail"
      @choose="activateTab"
    />
    <QueryHistory
      v-if="QUERY_HISTORY_VISIBLE"
      ref="history"
      :profiles="profiles"
      :profile-id="session.profileId"
      @insert="insertSql"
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
      :read-current-sql="readSaveableSql"
      @insert="insertSql"
      @open="openSavedQuery"
    />
    <SessionMonitor
      ref="sessionMonitor"
      @console="
        (profile, sql) =>
          openConsole({
            profile,
            database: profile.database,
            sql,
            title: 'Slow query',
          })
      "
    />
    <WorkspaceCloseDialog
      ref="closeDialog"
      :pending-close="pendingClose"
      :has-pending-edits="hasCloseEdits"
      :private-drafts="
        tabs.some(
          (tab) =>
            tab.privateSession &&
            tab.hasText &&
            (!tab.file || tab.fileDirty) &&
            (pendingClose?.kind !== 'tab' || pendingClose.id === tab.id),
        )
      "
      :private-files="tabs.some((tab) => tab.privateSession && tab.fileDirty)"
      :file-saving="fileSaving"
      :applying-close="applyingClose"
      :close-error="closeError"
      :save-error="saveError"
      @keep-editing="keepEditing"
      @discard="discard"
      @save-file-and-close="saveFileAndClose"
      @keep-drafts-and-quit="keepDraftsAndQuit"
      @save-files-and-quit="saveFilesAndQuit"
      @submit-and-close="submitAndClose"
    />
    <PendingEditsDialog
      ref="pendingEditsDialog"
      :edits="edits"
      :manual-transaction="
        (id) => {
          const state = sessions.get(id);
          const transaction = state.snapshot?.transaction;
          return (
            state.transactionMode === 'manual' ||
            transaction === 'active' ||
            transaction === 'failed'
          );
        }
      "
    />
    <QueryExportDialog
      v-if="exportDialogOpen"
      :route-problem="exportProblem"
      :sql="exportPreview.sql"
      :target="
        [
          profiles.find((p) => p.id === exportPreview.profileId)?.name,
          exportPreview.database ?? 'Unknown database',
        ]
          .filter(Boolean)
          .join(' · ')
      "
      @close="closeQueryExport()"
      @export="startQueryExport"
    />
    <RedshiftS3Dialog
      v-if="redshiftS3"
      :initial-query="redshiftS3.query"
      :target="redshiftS3.target"
      :read-only="redshiftS3.readOnly"
      @open="openRedshiftS3Sql"
      @close="redshiftS3 = null"
    />
  </main>
</template>
