<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  defineAsyncComponent,
  nextTick,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import ResultOutput from "./components/ResultOutput.vue";
import { captureExecution, positionInEditor } from "./queries/errors";
import QueryControls from "./components/QueryControls.vue";
import { QuerySessions } from "./queries/sessions";
import { queryApi, queriesAvailable } from "./queries/api";
import type { ConnectionProfile } from "./connections/types";
import brandLogo from "./assets/nimbledb-logo.png";
import SqlEditor from "./components/SqlEditor.vue";
import ConnectionManager from "./components/ConnectionManager.vue";
import SchemaExplorer from "./components/SchemaExplorer.vue";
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
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
const showDiagnostics = ref(false);
const profiles = ref<ConnectionProfile[]>([]);
const sessions = new QuerySessions(queryApi);
watch(activeId, (id) => void sessions.activate(id), { immediate: true });
const session = computed(() => sessions.get(activeId.value));
const desktop = queriesAvailable();
const poller = setInterval(() => {
  for (const [id, state] of Object.entries(sessions.states))
    if (state.busy) void sessions.poll(id);
}, 250);
onBeforeUnmount(() => clearInterval(poller));
const canNavigate = computed(
  () =>
    !!session.value.outcome &&
    sessions.origin(activeId.value)?.document === activeTab.value.state.doc,
);
const errorPosition = computed(() => {
  const message = session.value.outcome?.messages?.find(
    (m) => m.kind === "error" && m.position !== null,
  );
  return positionInEditor(
    sessions.origin(activeId.value),
    activeTab.value.state.doc,
    message?.position ?? null,
  );
});
function navigateError(position: number) {
  const range = positionInEditor(
    sessions.origin(activeId.value),
    activeTab.value.state.doc,
    position,
  );
  if (range && range.from === errorPosition.value?.from)
    editor.value?.revealError();
}
function runQuery() {
  if (desktop) {
    const origin = captureExecution(activeTab.value.state);
    void sessions.run(activeId.value, origin.sql, origin);
  }
}
async function disconnect() {
  const id = activeId.value;
  const profileId = session.value.profileId;
  try {
    await sessions.close(id);
    sessions.select(id, profileId);
  } catch {
    /* Error is visible in session controls. */
  }
}

function addTab() {
  editor.value?.captureScroll();
  add();
}
function activateTab(id: string) {
  if (id === activeId.value) return;
  editor.value?.captureScroll();
  activate(id);
}
async function closeTab(id: string, discard = false) {
  editor.value?.captureScroll();
  await sessions.close(id);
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
      <div class="header-right">
        <span class="status-dot" />{{
          session.snapshot?.connected ? "Connected" : "No active connection"
        }}
      </div>
    </header>
    <div class="workspace-body">
      <aside class="sidebar" aria-label="Connections and objects">
        <ConnectionManager @profiles="profiles = $event" />
        <SchemaExplorer :profile-id="session.profileId" :profiles="profiles" />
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
          @navigate="navigateError"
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
