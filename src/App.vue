<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "./features";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import ResultOutput from "./components/ResultOutput.vue";
import QueryControls from "./components/QueryControls.vue";
import { useQueryExecution } from "./queries/useQueryExecution";
import type { ConnectionProfile } from "./connections/types";
import { useTableBrowser } from "./queries/useTableBrowser";
import type { HistoryEntry } from "./queries/history";
import {
  canRunQuery,
  connectionLabel,
  connectionState,
  worstConnectionState,
  type ConnectionState,
} from "./queries/status";
import brandLogo from "./assets/sonicdb-header-mark.png";
import SqlEditor from "./components/SqlEditor.vue";
import ConnectionManager from "./components/ConnectionManager.vue";
import QueryHistory from "./components/QueryHistory.vue";
import ResizeHandle from "./components/ResizeHandle.vue";
import { createSqlState } from "./editor/config";
import { useWorkspace } from "./editor/useWorkspace";
import { useWorkbenchLayout } from "./editor/useWorkbenchLayout";
import { consoleDatabase } from "./metadata/completion";
import { useConsoleMetadata } from "./metadata/useConsoleMetadata";
import { useAppLifecycle } from "./platform/useAppLifecycle";
import "./style.css";

const DiagnosticsPanel = import.meta.env.DEV
  ? defineAsyncComponent(() => import("./components/DiagnosticsPanel.vue"))
  : null;
const {
  tabs,
  activeTab,
  activeId,
  hasText,
  cursor,
  add,
  activate,
  close,
  update,
  saveScroll,
  getState,
  setText,
} = useWorkspace(createSqlState);
const { sidebarWidth, resultsHeight, windowWidth, sidebarMax, resultsMax } =
  useWorkbenchLayout();
const editor = useTemplateRef<InstanceType<typeof SqlEditor>>("editor");
const tabStrip = useTemplateRef<HTMLElement>("tabStrip");
const dialog = useTemplateRef<HTMLDialogElement>("discardDialog");
const historyDialog =
  useTemplateRef<InstanceType<typeof QueryHistory>>("history");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
const showDiagnostics = ref(false);
const profiles = ref<ConnectionProfile[]>([]);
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
} = useQueryExecution({
  activeId,
  activeTab,
  getState,
  revealActiveError: () => editor.value?.revealError(),
});

// One derivation feeds the sidebar and the header, so the two can never
// disagree about a connection. Neither view holds state of its own.
const connectionStates = computed<Record<string, ConnectionState>>(() => {
  const tabs = Object.values(sessions.states);
  return Object.fromEntries(
    profiles.value.map((profile) => [
      profile.id,
      connectionState(tabs, profile.id),
    ]),
  );
});
const workspaceStatus = computed(() => {
  const states = Object.values(connectionStates.value);
  const live = states.filter((state) => state !== "none").length;
  const state = worstConnectionState(states);
  // The header speaks for the workspace, never for whichever tab is in front.
  return {
    state,
    label: live
      ? `${connectionLabel(state)} · ${live} connection${live === 1 ? "" : "s"}`
      : "No active connections",
  };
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
const { databases, databasesLoading, loadDatabases, completion } =
  useConsoleMetadata({
    profile: activeProfile,
    database: activeDatabase,
  });
function chooseDatabase(name: string) {
  const profile = activeProfile.value;
  if (profile) void switchDatabase(consoleDatabase(profile, name));
}
/**
 * A query console opened from the tree: an empty tab already bound to the
 * connection and the database it was opened on, the way DataGrip's `Open
 * Query Console` is. Nothing connects until the first statement runs.
 */
function openConsole(request: {
  profile: ConnectionProfile;
  database: string;
}) {
  editor.value?.captureScroll();
  const tab = add("", `${request.profile.name} console`);
  sessions.select(
    tab.id,
    request.profile.id,
    consoleDatabase(request.profile, request.database),
  );
}

function addTab() {
  editor.value?.captureScroll();
  add();
}
const activeSql = computed(() => activeTab.value.state.doc.toString());
/**
 * ⌘/Ctrl+Enter runs what the tab in front holds, which is how a statement is
 * submitted in DataGrip. It answers to the same predicate as the `▶ Run`
 * button, so the keyboard can never reach a session the button refuses.
 */
function runFromKeyboard() {
  if (canRunQuery(session.value, desktop, !!activeSql.value.trim()))
    void runQuery();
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
  if (entry.database && profile.database !== entry.database)
    return sessions.note(
      tab.id,
      `This statement ran on ${entry.database}, and ${profile.name} connects to ${profile.database}. Running it here would reach a different database, so choose a connection to ${entry.database} first.`,
    );
  if (!entry.targetKey || entry.targetKey !== profile.targetKey)
    return sessions.note(
      tab.id,
      "The original server and connection route could not be matched. Choose a connection before running this statement.",
    );
  sessions.select(tab.id, entry.profileId);
}
/**
 * Paging through a relation the tree opened. The pager owns the statement in
 * those tabs and everything behind it; the workbench only hands it the editor
 * it writes through and the sessions it runs on.
 */
const {
  activePage,
  openTableRows,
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
  runQuery: executeQuery,
});
function activateTab(id: string) {
  if (id === activeId.value) return;
  editor.value?.captureScroll();
  activate(id);
}
async function closeTab(id: string, discard = false) {
  editor.value?.captureScroll();
  await sessions.close(id);
  closePage(id);
  close(id, discard);
}
const {
  pendingClose,
  platformError,
  requestTabClose,
  keepEditing,
  discard,
  editorReady,
} = useAppLifecycle({
  tabs,
  activeId,
  hasText,
  dialog,
  keepButton,
  addTab,
  closeTab,
  runQuery: runFromKeyboard,
  needsProtection: (id) => sessions.needsProtection(id),
  closeSessions: () => sessions.closeAll(),
  focusEditor: () => editor.value?.focus(),
});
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
    <header class="app-header">
      <div class="brand">
        <img class="brand-mark" :src="brandLogo" alt="" />
        <strong>Sonic<span>DB</span></strong>
      </div>
      <div class="workspace-label">
        Workspace <span class="tag">LOCAL</span>
      </div>
      <div class="header-right" data-status-row>
        <span class="status-dot" :data-state="workspaceStatus.state" />{{
          workspaceStatus.label
        }}
      </div>
    </header>
    <div class="workspace-body">
      <aside class="sidebar" aria-label="Database explorer">
        <ConnectionManager
          :states="connectionStates"
          :session-profile-id="session.profileId"
          :session-active="session.bound"
          @profiles="profiles = $event"
          @open="openTableRows"
          @console="openConsole"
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
              :class="['tab-item', { active: tab.id === activeId }]"
            >
              <button
                role="tab"
                :aria-selected="tab.id === activeId"
                :aria-label="tab.title"
                @click="activateTab(tab.id)"
              >
                <span class="sql-glyph" aria-hidden="true">SQL</span
                >{{ tab.title
                }}<span
                  v-if="tab.hasText"
                  class="unsaved-dot"
                  aria-hidden="true"
                />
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
          :profiles="profiles"
          :desktop="desktop"
          :has-sql="!!activeSql.trim()"
          :databases="databases"
          :databases-loading="databasesLoading"
          :database="activeDatabase"
          :database-lock="
            activePage
              ? 'This tab reads a table in this database. Edit its statement, or open a console, to query another.'
              : ''
          "
          @select="sessions.select(activeId, $event)"
          @database="chooseDatabase"
          @load-databases="loadDatabases"
          @run="runQuery"
          @cancel="sessions.cancel(activeId)"
          @disconnect="disconnect"
          @history="historyDialog?.open()"
        />
        <section class="editor-region" aria-label="Query editor">
          <SqlEditor
            ref="editor"
            :tab="activeTab"
            :error="errorPosition"
            :completion="completion"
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
          :key="activeId"
          :outcome="session.outcome"
          :busy="session.busy"
          :can-navigate="canNavigate"
          :page="activePage"
          @navigate="navigateError"
          @goto="goToPage"
          @resize="resizePage"
          @count="countPage"
          @sort="sortPage"
          @filter="filterPage"
          @order="orderPage"
        />
      </section>
    </div>
    <footer class="status-bar">
      <div>
        <span class="small-dot" />Local workspace<span class="status-divider"
          >|</span
        >SQL text not saved between sessions
      </div>
      <div>
        <button
          v-if="DiagnosticsPanel"
          class="diagnostics-toggle"
          :aria-expanded="showDiagnostics"
          @click="showDiagnostics = !showDiagnostics"
        >
          Diagnostics</button
        ><span>{{ cursor }}</span
        ><span class="status-divider">|</span><span>UTF-8</span
        ><span class="status-divider">|</span><span>SQL</span>
      </div>
    </footer>
    <div v-if="platformError" class="platform-error" role="alert">
      {{ platformError }}
    </div>
    <component
      :is="DiagnosticsPanel"
      v-if="DiagnosticsPanel && showDiagnostics"
      :tab-count="tabs.length"
    />
    <QueryHistory
      v-if="QUERY_HISTORY_VISIBLE"
      ref="history"
      :profiles="profiles"
      :profile-id="session.profileId"
      @recall="recallIntoNewTab"
    />
    <dialog
      ref="discardDialog"
      class="discard-dialog"
      @cancel.prevent="keepEditing"
    >
      <form method="dialog" @submit.prevent="discard">
        <div class="dialog-symbol" aria-hidden="true">!</div>
        <h2>
          {{
            pendingClose?.kind === "tab"
              ? `Close ${pendingClose.title}?`
              : "Close SonicDB?"
          }}
        </h2>
        <p>
          Closing discards SQL text, cancels active work, rolls back open
          transactions, and releases session state.
        </p>
        <div class="dialog-actions">
          <button
            ref="keepButton"
            type="button"
            class="secondary-button"
            @click="keepEditing"
          >
            Keep editing</button
          ><button class="danger-button" type="submit">
            Discard and close
          </button>
        </div>
      </form>
    </dialog>
  </main>
</template>
