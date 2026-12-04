<script setup lang="ts">
import { nextTick, ref, useTemplateRef, watch } from "vue";
import type { TabSummary } from "../editor/useWorkspace";
import { useMenu } from "./useMenu";

const props = defineProps<{
  tabs: TabSummary[];
  activeId: string;
  tabReadOnly: (id: string) => boolean;
  tabColor: (id: string) => string | undefined;
  tabDetail: (id: string) => string;
  tabContext: (id: string) => string;
  windowWidth: number;
  sidebarWidth: number;
}>();
const emit = defineEmits<{
  activate: [id: string];
  add: [];
  close: [id: string];
  closeMany: [ids: string[]];
  move: [id: string, target: string, after: boolean];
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
  const tab = (event.currentTarget as HTMLElement).getBoundingClientRect();
  tabMenuPoint.value = {
    x: Math.max(0, Math.min(tab.left, window.innerWidth - 180)),
    y: Math.max(0, Math.min(tab.bottom, window.innerHeight - 245)),
  };
  void showTabMenu();
}
function closeOnAuxClick(event: MouseEvent, id: string) {
  if (event.button === 1) emit("close", id);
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
  emit("move", draggedTab, target, event.clientX > (box.left + box.right) / 2);
  draggedTab = "";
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
    props.activeId,
    props.tabs.length,
    props.windowWidth,
    props.sidebarWidth,
  ],
  async () => {
    await nextTick();
    revealActiveTab();
  },
);
</script>

<template>
  <div class="tab-bar">
    <div ref="tabStrip" class="sql-tabs" role="tablist" aria-label="SQL tabs">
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
          :aria-description="
            [tabContext(tab.id), tabReadOnly(tab.id) && 'Read-only connection']
              .filter(Boolean)
              .join(' · ')
          "
          :title="`${tabDetail(tab.id)} — double-click to rename`"
          @click="emit('activate', tab.id)"
          @dblclick="startRename(tab.id)"
        >
          <span class="sql-glyph" aria-hidden="true">SQL</span
          ><span class="tab-label"
            ><span class="tab-title">{{ tab.title }}</span
            ><span class="tab-context">{{ tabContext(tab.id) }}</span></span
          ><abbr
            v-if="tabReadOnly(tab.id)"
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
      title="New SQL tab (⌘/Ctrl+T)"
      @click="emit('add')"
    >
      +
    </button>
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
  </Teleport>
</template>
