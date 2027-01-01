<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onBeforeUnmount,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import type { TabSummary } from "../editor/useWorkspace";
import { shortcutLabel } from "../platform/shortcutLabels";
import { contextPosition, useMenu } from "./useMenu";

const props = defineProps<{
  tabs: TabSummary[];
  activeId: string;
  tabReadOnly: (id: string) => boolean;
  tabColor: (id: string) => string | undefined;
  tabDetail: (id: string) => string;
  tabState: (id: string) => {
    production: boolean;
    running: boolean;
    transaction: boolean;
    edits: boolean;
  };
  tabContext: (id: string, title: string) => string;
  windowWidth: number;
  sidebarWidth: number;
}>();
const emit = defineEmits<{
  activate: [id: string];
  add: [];
  addPrivate: [];
  close: [id: string];
  closeMany: [ids: string[]];
  move: [id: string, target: string, after: boolean];
  duplicate: [id: string];
  rename: [id: string, title: string];
  focusEditor: [];
  openFile: [];
  saveFile: [id: string];
  saveFileAs: [id: string];
}>();
const tabStrip = useTemplateRef<HTMLElement>("tabStrip");
/** Double-clicking a tab names it; Enter keeps the name, Escape does not. */
const renaming = ref("");
const renameInput = useTemplateRef<HTMLInputElement[]>("renameInput");
async function startRename(id: string) {
  renaming.value = id;
  await nextTick();
  renameInput.value?.[0]?.focus();
  renameInput.value?.[0]?.select();
}
defineExpose({ startRename });
function finishRename(event: Event, keep = true) {
  const id = renaming.value;
  if (!id) return;
  renaming.value = "";
  if (keep) {
    emit("rename", id, (event.target as HTMLInputElement).value);
  }
  emit("focusEditor");
}
const tabMenuId = ref("");
const diagramMenu = computed(() =>
  props.tabs.some((tab) => tab.id === tabMenuId.value && tab.diagram),
);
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
void tabMenuItems;
function viewportScale() {
  const width = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(
      "--ui-viewport-width",
    ),
  );
  return width > 0 ? window.innerWidth / width : 1;
}
async function openTabMenu(event: MouseEvent | KeyboardEvent, id: string) {
  tabMenuId.value = id;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const anchor = { x: rect.left, y: rect.bottom };
  await showTabMenu();
  if (tabMenuRoot.value)
    tabMenuPoint.value = contextPosition(tabMenuRoot.value, anchor, 0);
}
function editTab(action: "duplicate" | "rename") {
  const id = tabMenuId.value;
  hideTabMenu(false);
  if (action === "rename") void startRename(id);
  else emit("duplicate", id);
}
async function tabKey(event: KeyboardEvent, id: string) {
  const at = props.tabs.findIndex((tab) => tab.id === id);
  if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
    event.preventDefault();
    void openTabMenu(event, id);
    return;
  }
  if (event.key === "Delete") {
    event.preventDefault();
    emit("close", id);
    return;
  }
  const target =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? props.tabs.length - 1
        : event.key === "ArrowRight"
          ? (at + 1) % props.tabs.length
          : event.key === "ArrowLeft"
            ? (at + props.tabs.length - 1) % props.tabs.length
            : -1;
  const next = props.tabs[target];
  if (!next) return;
  event.preventDefault();
  emit("activate", next.id);
  await nextTick();
  tabStrip.value
    ?.querySelector<HTMLElement>(".tab-item.active [role=tab]")
    ?.focus();
}
const listTrigger = ref<HTMLElement | null>(null);
const {
  root: listRoot,
  menu: listMenu,
  open: listOpen,
  openMenu: showList,
  closeMenu: hideList,
  move: moveList,
  onFocusOut: listFocusOut,
} = useMenu(() => listTrigger.value);
void listRoot;
void listMenu;
function chooseListed(id: string) {
  hideList();
  emit("activate", id);
}
const displayTabs = computed(() =>
  props.tabs.map((tab) => {
    const state = props.tabState(tab.id);
    const readOnly = props.tabReadOnly(tab.id);
    const context = props.tabContext(tab.id, tab.title);
    const description = [
      context,
      tab.diagram
        ? "ER Diagram"
        : tab.table
          ? "Table data"
          : tab.file
            ? "SQL file"
            : "SQL console",
      tab.privateSession && "Private tab. Drafts and history are off.",
      state.production && "Production connection",
      readOnly && "Read-only connection",
      state.running && "Running query",
      state.transaction && "Open transaction",
      state.edits && "Pending grid edits",
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      ...tab,
      state,
      readOnly,
      context,
      description,
      color: props.tabColor(tab.id),
    };
  }),
);
const hiddenLeft = ref(false),
  hiddenRight = ref(false);
function updateEdges() {
  const strip = tabStrip.value;
  if (strip) {
    hiddenLeft.value = strip.scrollLeft > 1;
    hiddenRight.value =
      strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
  }
}
function wheel(event: WheelEvent) {
  const strip = tabStrip.value;
  if (!strip || !event.deltaY || event.deltaX || event.ctrlKey) return;
  const previous = strip.scrollLeft;
  strip.scrollLeft +=
    event.deltaY *
    (event.deltaMode === 1
      ? 16
      : event.deltaMode === 2
        ? strip.clientWidth
        : 1);
  if (strip.scrollLeft !== previous) event.preventDefault();
}
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (tabStrip.value) {
    observer = new ResizeObserver(() => {
      revealActiveTab();
      updateEdges();
    });
    observer.observe(tabStrip.value);
    updateEdges();
  }
});
onBeforeUnmount(() => observer?.disconnect());
function closeOnAuxClick(event: MouseEvent, id: string) {
  if (event.button === 1) emit("close", id);
}
let draggedTab = "";
const draggingId = ref("");
const insertion = ref({ id: "", after: false });
function dragOver(event: DragEvent, id: string) {
  if (!draggedTab || draggedTab === id) {
    insertion.value.id = "";
    return;
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const after = event.clientX > (rect.left + rect.right) / 2;
  if (insertion.value.id !== id || insertion.value.after !== after)
    insertion.value = { id, after };
}
function dragLeave(event: DragEvent, id: string) {
  if (insertion.value.id !== id) return;
  const tab = event.currentTarget as HTMLElement;
  const next = event.relatedTarget;
  if (next instanceof Node && tab.contains(next)) return;
  if (next === null) {
    const { left, right, top, bottom } = tab.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x >= left && x < right && y >= top && y < bottom) return;
  }
  insertion.value.id = "";
}
function endDrag() {
  draggedTab = "";
  draggingId.value = "";
  insertion.value.id = "";
}
function startTabDrag(event: DragEvent, id: string) {
  draggedTab = id;
  draggingId.value = id;
  event.dataTransfer?.setData("text/plain", id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}
function dropTab(event: DragEvent, target: string) {
  if (!draggedTab || draggedTab === target) return;
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  emit("move", draggedTab, target, event.clientX > (box.left + box.right) / 2);
  endDrag();
}
function fileTabMenu(action: "open" | "save" | "saveAs") {
  const id = tabMenuId.value;
  hideTabMenu(false);
  if (action === "open") emit("openFile");
  else if (action === "save") emit("saveFile", id);
  else emit("saveFileAs", id);
}
function closeTabMenu(action: "one" | "others" | "all" | "right") {
  const id = tabMenuId.value;
  const index = props.tabs.findIndex((tab) => tab.id === id);
  hideTabMenu(false);
  if (index < 0) return;
  const ids =
    action === "one"
      ? [id]
      : action === "others"
        ? props.tabs.filter((tab) => tab.id !== id).map((tab) => tab.id)
        : action === "right"
          ? props.tabs.slice(index + 1).map((tab) => tab.id)
          : props.tabs.map((tab) => tab.id);
  emit("closeMany", ids);
}
/**
 * Scroll the active tab into view once the strip overflows. Keep the scroll
 * adjustment inside the tab strip.
 */
function revealActiveTab() {
  const strip = tabStrip.value;
  const active = strip?.querySelector<HTMLElement>(".tab-item.active");
  if (!strip || !active) return;
  const stripBox = strip.getBoundingClientRect();
  const tabBox = active.getBoundingClientRect();
  if (tabBox.left < stripBox.left)
    strip.scrollLeft -= (stripBox.left - tabBox.left) / viewportScale();
  else if (tabBox.right > stripBox.right)
    strip.scrollLeft += (tabBox.right - stripBox.right) / viewportScale();
}

// Opening, switching and closing all move the active tab, and the strip also
// narrows when the window or the sidebar is resized.
const tabLayout = computed((previous: string[] | undefined) => {
  const next = props.tabs.flatMap((tab) => [tab.id, tab.title]);
  if (
    previous?.length === next.length &&
    previous.every((item, i) => item === next[i])
  )
    return previous;
  return next;
});
let revealFrame = 0;
watch(
  [
    () => props.activeId,
    tabLayout,
    () => props.windowWidth,
    () => props.sidebarWidth,
  ],
  () => {
    if (revealFrame) return;
    revealFrame = requestAnimationFrame(() => {
      revealFrame = 0;
      revealActiveTab();
      updateEdges();
    });
  },
  { flush: "post" },
);
onBeforeUnmount(() => cancelAnimationFrame(revealFrame));
</script>

<template>
  <div class="tab-bar">
    <div
      ref="tabStrip"
      class="sql-tabs"
      :class="{ 'fade-left': hiddenLeft, 'fade-right': hiddenRight }"
      @wheel="wheel"
      @scroll.passive="updateEdges"
      role="tablist"
      aria-label="SQL tabs"
    >
      <div
        v-for="tab in displayTabs"
        :key="tab.id"
        :data-tab-id="tab.id"
        draggable="true"
        :class="[
          'tab-item',
          {
            active: tab.id === activeId,
            production: tab.state.production,
            'table-tab': tab.table,
            colored: !!tab.color,
            dragging: draggingId === tab.id,
            'insert-before': insertion.id === tab.id && !insertion.after,
            'insert-after': insertion.id === tab.id && insertion.after,
          },
        ]"
        :style="tab.color ? { '--connection-color': tab.color } : undefined"
        @contextmenu.prevent="openTabMenu($event, tab.id)"
        @auxclick="closeOnAuxClick($event, tab.id)"
        @dragstart="startTabDrag($event, tab.id)"
        @dragend="endDrag"
        @dragover.prevent="dragOver($event, tab.id)"
        @dragleave="dragLeave($event, tab.id)"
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
          :tabindex="tab.id === activeId ? 0 : -1"
          @keydown="tabKey($event, tab.id)"
          :aria-selected="tab.id === activeId"
          :aria-label="tab.title"
          :aria-description="tab.description"
          :title="`${tabDetail(tab.id)} — double-click to rename`"
          @click="emit('activate', tab.id)"
          @dblclick="startRename(tab.id)"
        >
          <span
            class="sql-glyph"
            aria-hidden="true"
            :title="
              tab.diagram
                ? 'ER Diagram'
                : tab.table
                  ? 'Table data'
                  : tab.file
                    ? 'SQL file'
                    : 'SQL console'
            "
            >{{
              tab.diagram ? "ER" : tab.table ? "▦" : tab.file ? "FILE" : "SQL"
            }}</span
          ><span class="tab-label"
            ><span class="tab-title"
              ><span
                v-if="tab.privateSession"
                class="prod-badge private-badge"
                title="Private tab. No automatic draft or query history."
                >Private</span
              ><span v-if="tab.state.production" class="prod-badge">PROD</span
              >{{ tab.title }}</span
            ><span v-if="tab.context" class="tab-context">{{
              tab.context
            }}</span></span
          ><span
            v-if="tab.state.running"
            class="tab-state"
            title="Running query"
            aria-hidden="true"
            >▶</span
          ><span
            v-if="tab.state.transaction"
            class="tab-state"
            title="Open transaction"
            aria-hidden="true"
            >Tx</span
          ><span
            v-if="tab.state.edits"
            class="tab-state"
            title="Pending grid edits"
            aria-hidden="true"
            >✎</span
          ><abbr
            v-if="tab.readOnly"
            class="read-only-badge"
            title="Read-only connection"
            >RO</abbr
          ><span
            v-if="tab.fileDirty"
            class="file-dirty"
            aria-label="Unsaved file changes"
            title="Unsaved file changes"
            >•</span
          >
        </button>
        <button
          class="tab-close"
          tabindex="-1"
          :aria-label="`Close ${tab.title}`"
          @click="emit('close', tab.id)"
        >
          ×
        </button>
      </div>
    </div>
    <button
      class="new-tab icon-button"
      aria-label="New SQL tab"
      :title="shortcutLabel('newTab', 'New SQL tab')"
      @click="emit('add')"
    >
      +
    </button>
    <button
      class="icon-button new-tab private-tab-action"
      aria-label="New private SQL tab"
      title="New private SQL tab · No autosave or query history"
      @click="emit('addPrivate')"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
        aria-hidden="true"
      >
        <rect x="3" y="7" width="10" height="7" rx="2" />
        <path d="M5 7V5a3 3 0 0 1 6 0v2M8 10v2" />
      </svg>
    </button>
    <div
      ref="listRoot"
      class="workspace-tab-list"
      @keydown.down.stop.prevent="listOpen ? moveList(1) : showList()"
      @keydown.up.stop.prevent="listOpen ? moveList(-1) : showList()"
      @keydown.esc.stop.prevent="hideList()"
      @focusout="listFocusOut"
    >
      <button
        ref="listTrigger"
        class="icon-button"
        aria-label="List workspace tabs"
        title="List workspace tabs"
        aria-haspopup="menu"
        :aria-expanded="listOpen"
        @click="listOpen ? hideList() : showList()"
      >
        ▾
      </button>
      <div
        v-if="listOpen"
        ref="listMenu"
        class="menu"
        role="menu"
        aria-label="Workspace tabs"
      >
        <button
          v-for="tab in displayTabs"
          :key="tab.id"
          class="menu-item"
          role="menuitemradio"
          :aria-checked="tab.id === activeId"
          @click="chooseListed(tab.id)"
        >
          <span class="tree-icon menu-glyph" aria-hidden="true">{{
            tab.id === activeId ? "✓" : ""
          }}</span>
          <span class="menu-label">{{ tab.title }}</span>
          <small v-if="tab.context" class="menu-label">{{ tab.context }}</small>
        </button>
      </div>
    </div>
    <div v-if="$slots.actions" class="tab-bar-actions">
      <slot name="actions" />
    </div>
  </div>
  <Teleport to="body">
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
          Open SQL file…
        </button>
        <button
          v-if="!diagramMenu"
          role="menuitem"
          @click="fileTabMenu('save')"
        >
          Save SQL file
        </button>
        <button
          v-if="!diagramMenu"
          role="menuitem"
          @click="fileTabMenu('saveAs')"
        >
          Save SQL file as…
        </button>
        <hr />
        <button role="menuitem" @click="editTab('rename')">Rename tab</button>
        <button role="menuitem" @click="editTab('duplicate')">
          Duplicate tab
        </button>
        <hr />
        <button role="menuitem" @click="closeTabMenu('one')">Close</button>
        <button
          role="menuitem"
          :disabled="tabs.length < 2"
          @click="closeTabMenu('others')"
        >
          Close others
        </button>
        <button
          role="menuitem"
          :disabled="tabs[tabs.length - 1]?.id === tabMenuId"
          @click="closeTabMenu('right')"
        >
          Close to the right
        </button>
        <button role="menuitem" @click="closeTabMenu('all')">Close all</button>
      </div>
    </div>
  </Teleport>
</template>
