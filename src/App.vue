<script setup lang="ts">
import { QUERY_HISTORY_VISIBLE } from "./features";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  reactive,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import ResultOutput from "./components/ResultOutput.vue";
import QueryControls from "./components/QueryControls.vue";
import { useQueryExecution } from "./queries/useQueryExecution";
import type { ConnectionProfile } from "./connections/types";
import type { MetadataNode } from "./metadata/types";
import { tableSource } from "./metadata/tableData";
import {
  alignOffset,
  countSql,
  lastOffset,
  newPage,
  nextSort,
  pageSql,
  readCount,
  totalAfterPage,
  type ColumnSort,
  type PageState,
} from "./queries/paging";
import { resultApi } from "./queries/results";
import type { HistoryEntry } from "./queries/history";
import {
  connectionLabel,
  connectionState,
  worstConnectionState,
  type ConnectionState,
} from "./queries/status";
import brandLogo from "./assets/nimbledb-logo.png";
import SqlEditor from "./components/SqlEditor.vue";
import ConnectionManager from "./components/ConnectionManager.vue";
import QueryHistory from "./components/QueryHistory.vue";
import ResizeHandle from "./components/ResizeHandle.vue";
import { createSqlState } from "./editor/config";
import { useWorkspace } from "./editor/useWorkspace";
import { useWorkbenchLayout } from "./editor/useWorkbenchLayout";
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
  runQuery,
  disconnect,
} = useQueryExecution({
  activeId,
  activeTab,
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

function addTab() {
  editor.value?.captureScroll();
  add();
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
 * The relation each tab opened from the tree is paging through. A tab the user
 * opened themselves has no entry and never gets one: the pager owns the
 * statement it writes, and nothing may rewrite SQL somebody typed.
 */
const pages = reactive<Record<string, PageState>>({});
/**
 * The pager is drawn only while the tab still holds the statement the pager
 * wrote. Editing that text makes the tab an ordinary SQL tab, because the
 * pager can no longer claim to know what is on screen.
 */
const activePage = computed(() => {
  const page = pages[activeId.value];
  return page && page.sql === activeTab.value.state.doc.toString()
    ? page
    : null;
});

/**
 * Double-clicking a table or view opens its rows in a tab of its own, named
 * after the object, the way DataGrip's data editor does. The statement is the
 * tab's text rather than something hidden: the page is a `LIMIT` and an
 * `OFFSET` a user can read, change and run again. The tree browses a whole
 * server, so the tab binds to the database the object actually lives in rather
 * than to wherever the profile happens to connect.
 */
function openTableRows(request: {
  profile: ConnectionProfile;
  node: MetadataNode;
}) {
  const source = tableSource(request.profile, request.node);
  if (!source) return;
  editor.value?.captureScroll();
  const page = newPage(source);
  const tab = add(page.sql, source.title);
  pages[tab.id] = page;
  sessions.select(tab.id, request.profile.id, source.database);
  void runPage(tab.id, page.size, 0);
}

/** Write a page's statement into the tab, run it, and record what came back. */
async function runPage(
  id: string,
  size: number,
  offset: number,
  sort?: ColumnSort | null,
) {
  const page = pages[id];
  if (!page) return;
  page.size = size;
  page.offset = offset;
  if (sort !== undefined) page.sort = sort;
  page.sql = pageSql(page);
  editor.value?.setText(page.sql);
  await runQuery();
  if (pages[id] !== page) return;
  // A failed page leaves the pager where it was rather than claiming zero
  // rows: nothing was read, so nothing is known.
  const outcome = sessions.get(id).outcome;
  if (outcome?.status === "failed") return;
  const rows = outcome?.result?.sets?.[0]?.rowCount ?? 0;
  // A sort changes nothing about how many rows there are, so a count already
  // paid for survives it; only a short page can teach a new one.
  page.total = totalAfterPage(page, rows);
  page.rows = rows;
}

/**
 * Ask the server for the exact row count, then draw `offset`. The count is a
 * submission of its own and a submission replaces the tab's result, so the
 * page is drawn again afterwards rather than being kept — which is also why
 * this is only ever run when the user asks for it.
 */
async function countRows(id: string, offset: (total: number) => number) {
  const page = pages[id];
  if (!page) return;
  await sessions.run(id, countSql(page.source));
  if (pages[id] !== page) return;
  const outcome = sessions.get(id).outcome;
  const resultId = outcome?.result?.resultId;
  if (outcome?.status !== "failed" && resultId) {
    try {
      const view = await resultApi.viewport(resultId, 0, 0, 1, 0, 1);
      page.total = readCount(view.rows[0]?.[0]?.text);
    } catch {
      // The count is an extra, never the page: an unreadable one leaves the
      // lower bound the pager already had.
    }
  }
  if (pages[id] !== page) return;
  await runPage(
    id,
    page.size,
    page.total < 0 ? page.offset : offset(page.total),
  );
}

function goToPage(offset: number) {
  const id = activeId.value;
  const page = pages[id];
  if (page) void runPage(id, page.size, Math.max(0, offset));
}
// Resizing keeps the first row of the page in view where it can: the row a
// user is looking at should not move because the page around it grew.
function resizePage(size: number) {
  const id = activeId.value;
  const page = pages[id];
  if (page) void runPage(id, size, alignOffset(page.offset, size));
}
// Pressing the last page before anything is counted means both, in order.
/**
 * Sorting starts the relation over: the row that was on page three is not on
 * page three of a different order, so staying there would show rows the user
 * never asked to skip to.
 */
function sortPage(column: string) {
  const id = activeId.value;
  const page = pages[id];
  if (page) void runPage(id, page.size, 0, nextSort(page.sort, column));
}
function countPage(last: boolean) {
  const id = activeId.value;
  const page = pages[id];
  if (page)
    void countRows(id, (total) =>
      last ? lastOffset(total, page.size) : page.offset,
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
  delete pages[id];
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
        <strong>Nimble<span>DB</span></strong>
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
          :has-sql="!!activeTab.state.doc.toString().trim()"
          @select="sessions.select(activeId, $event)"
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
              : "Close NimbleDB?"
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
