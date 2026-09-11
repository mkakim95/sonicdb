<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import brandLogo from "./assets/nimbledb-logo.png";
import SqlEditor from "./components/SqlEditor.vue";
import ResizeHandle from "./components/ResizeHandle.vue";
import { Workspace } from "./editor/workspace";
import { createSqlState } from "./editor/config";
import {
  confirmAppClose,
  markEditorReady,
  registerCloseGuard,
} from "./platform/desktop";
import "./style.css";

const DiagnosticsPanel = import.meta.env.DEV
  ? defineAsyncComponent(() => import("./components/DiagnosticsPanel.vue"))
  : null;
const workspace = new Workspace(createSqlState);
const revision = ref(0);
const tabs = computed(() => {
  void revision.value;
  return workspace.tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    hasText: tab.state.doc.length > 0,
  }));
});
const activeId = computed(() => {
  void revision.value;
  return workspace.active.id;
});
const cursor = computed(() => {
  void revision.value;
  const state = workspace.active.state;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  return `Ln ${line.number}, Col ${pos - line.from + 1}`;
});
const editor = useTemplateRef<InstanceType<typeof SqlEditor>>("editor");
const tabStrip = useTemplateRef<HTMLElement>("tabStrip");
const dialog = useTemplateRef<HTMLDialogElement>("discardDialog");
const keepButton = useTemplateRef<HTMLButtonElement>("keepButton");
const pendingClose = ref<
  { kind: "tab"; id: string; title: string } | { kind: "app" } | null
>(null);
const bottomPanel = ref<"results" | "messages">("results");
const sidebarWidth = ref(236);
const resultsHeight = ref(232);
const windowWidth = ref(window.innerWidth);
const windowHeight = ref(window.innerHeight);
const sidebarMax = computed(() =>
  Math.max(220, Math.min(440, windowWidth.value - 580)),
);
const resultsMax = computed(() => Math.max(130, windowHeight.value - 330));
const showDiagnostics = ref(false);
const platformError = ref("");
const nativeCloseReady = ref(false);
let stopClose: (() => void) | undefined;
let alive = true;
let editorMounted = false;
let readySent = false;
const refresh = () => {
  revision.value++;
};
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

function addTab() {
  editor.value?.captureScroll();
  workspace.add();
  refresh();
}
function activateTab(id: string) {
  if (id === workspace.active.id) return;
  editor.value?.captureScroll();
  workspace.activate(id);
  refresh();
}
async function showCloseDialog(value: NonNullable<typeof pendingClose.value>) {
  if (pendingClose.value) return;
  pendingClose.value = value;
  await nextTick();
  dialog.value?.showModal();
  keepButton.value?.focus();
}
function requestTabClose(id: string) {
  const tab = workspace.tabs.find((item) => item.id === id);
  if (!tab) return;
  if (tab.state.doc.length)
    void showCloseDialog({ kind: "tab", id, title: tab.title });
  else {
    editor.value?.captureScroll();
    workspace.close(id);
    refresh();
  }
}
async function requestAppClose() {
  if (workspace.hasText) await showCloseDialog({ kind: "app" });
  else await finishAppClose();
}
async function finishAppClose() {
  try {
    await confirmAppClose();
  } catch (error) {
    platformError.value = `Could not close the app: ${error}`;
  }
}
function keepEditing() {
  dialog.value?.close();
  pendingClose.value = null;
  editor.value?.focus();
}
async function discard() {
  const pending = pendingClose.value;
  dialog.value?.close();
  pendingClose.value = null;
  if (pending?.kind === "tab") {
    editor.value?.captureScroll();
    workspace.close(pending.id, true);
    refresh();
    await nextTick();
    editor.value?.focus();
  } else if (pending?.kind === "app") await finishAppClose();
}
function shortcuts(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.shiftKey) return;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  if (!(mac ? event.metaKey : event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key !== "t" && key !== "w") return;
  event.preventDefault();
  event.stopPropagation();
  if (pendingClose.value) return;
  if (key === "t") addTab();
  else requestTabClose(workspace.active.id);
}
function beforeUnload(event: BeforeUnloadEvent) {
  if (workspace.hasText) {
    event.preventDefault();
    event.returnValue = "";
  }
}
function resize() {
  windowWidth.value = window.innerWidth;
  windowHeight.value = window.innerHeight;
  sidebarWidth.value = Math.min(sidebarWidth.value, sidebarMax.value);
  resultsHeight.value = Math.min(resultsHeight.value, resultsMax.value);
}
function editorReady() {
  editorMounted = true;
  void sendReady();
}
async function sendReady() {
  if (!editorMounted || !nativeCloseReady.value || readySent) return;
  readySent = true;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  if (!alive) return;
  try {
    await markEditorReady(workspace.tabs.length);
  } catch (error) {
    platformError.value = `Startup diagnostics unavailable: ${error}`;
  }
}
onMounted(async () => {
  window.addEventListener("keydown", shortcuts, true);
  window.addEventListener("beforeunload", beforeUnload);
  window.addEventListener("resize", resize);
  try {
    const stop = await registerCloseGuard(() => {
      void requestAppClose();
    });
    if (!alive) {
      stop();
      return;
    }
    stopClose = stop;
    nativeCloseReady.value = true;
    void sendReady();
  } catch (error) {
    platformError.value = `Close protection could not be initialized: ${error}`;
  }
});
onBeforeUnmount(() => {
  alive = false;
  stopClose?.();
  window.removeEventListener("keydown", shortcuts, true);
  window.removeEventListener("beforeunload", beforeUnload);
  window.removeEventListener("resize", resize);
});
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
        <span class="status-dot" />No active connection
      </div>
    </header>
    <div class="workspace-body">
      <aside class="sidebar" aria-label="Connections and objects">
        <div class="sidebar-heading">
          <span>CONNECTIONS</span
          ><button
            class="icon-button"
            disabled
            title="Connections will be available in M1"
            aria-label="Add connection"
          >
            +
          </button>
        </div>
        <div class="connection-empty">
          <svg
            class="database-icon"
            width="36"
            height="40"
            viewBox="0 0 36 40"
            fill="none"
            aria-hidden="true"
          >
            <ellipse cx="18" cy="9" rx="12" ry="5" />
            <path
              d="M6 9v20c0 3 5.4 5 12 5s12-2 12-5V9M6 19c0 3 5.4 5 12 5s12-2 12-5"
            />
          </svg>
          <h2>No connections yet</h2>
          <p>Your PostgreSQL and ClickHouse connections will live here.</p>
          <span class="coming-label">Coming in M1</span>
        </div>
        <div class="sidebar-note">
          <span class="small-dot" />A lighter way to work with data.
        </div>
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
        <div class="editor-toolbar">
          <span class="connection-chip"
            ><span class="status-dot" />No connection</span
          >
          <span class="toolbar-separator" />
          <span class="dialect-label">SQL</span>
          <div class="toolbar-right">
            <span class="connection-hint">Connect a database to run SQL</span
            ><button
              class="run-button"
              aria-label="Run query"
              title="No connection. Query execution will be available in M1."
              disabled
            >
              <span aria-hidden="true">▶</span> Run
            </button>
          </div>
        </div>
        <section class="editor-region" aria-label="Query editor">
          <SqlEditor
            ref="editor"
            :workspace="workspace"
            :active-id="activeId"
            @change="refresh"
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
        <section class="result-region" aria-label="Query output">
          <div class="output-header">
            <div role="tablist" aria-label="Output panels">
              <button
                role="tab"
                :aria-selected="bottomPanel === 'results'"
                @click="bottomPanel = 'results'"
              >
                Results
              </button>
              <button
                role="tab"
                :aria-selected="bottomPanel === 'messages'"
                @click="bottomPanel = 'messages'"
              >
                Messages
              </button>
            </div>
            <span class="output-status">No query executed</span>
          </div>
          <div
            v-if="bottomPanel === 'results'"
            class="output-empty"
            role="tabpanel"
            aria-label="Results"
          >
            <svg
              width="32"
              height="28"
              viewBox="0 0 32 28"
              fill="none"
              aria-hidden="true"
            >
              <rect x="2" y="2" width="28" height="24" rx="4" />
              <path d="M2 10h28M12 10v16M2 18h28" />
            </svg>
            <h2>Your results will appear here</h2>
            <p>Write a query. Connect a database. Explore your data.</p>
          </div>
          <div
            v-else
            class="output-empty"
            role="tabpanel"
            aria-label="Messages"
          >
            <span class="message-icon" aria-hidden="true">≡</span>
            <h2>No messages yet</h2>
            <p>Query status, timing and database messages will appear here.</p>
          </div>
        </section>
      </section>
    </div>
    <footer class="status-bar">
      <div>
        <span class="small-dot" />Local workspace<span class="status-divider"
          >|</span
        >Not saved between sessions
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
          Your SQL text is only stored in this session. Closing will discard it.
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
