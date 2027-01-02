<script setup lang="ts">
import { ref } from "vue";
import ToolIcon from "./ToolIcon.vue";
import TreeIcon from "./TreeIcon.vue";
import { useMenu } from "./useMenu";
import { connectionPresets } from "../connections/aws";
import type { ConnectionPreset } from "../connections/types";

/** Connection creation, folders and profile transfer from the sidebar. */
defineProps<{ canImport?: boolean; canExport?: boolean }>();
const emit = defineEmits<{
  /** A new data source on this engine: the dialog opens on it. */
  dataSource: [engine: ConnectionPreset];
  folder: [];
  transfer: [action: "import" | "export"];
}>();

const trigger = ref<HTMLButtonElement | null>(null);
const dataSourceItem = ref<HTMLButtonElement | null>(null);
const {
  root,
  menu,
  open,
  sub,
  move,
  openMenu,
  closeMenu,
  openSub,
  closeSub,
  onEscape,
  onFocusOut,
} = useMenu(() => trigger.value);
// Bound by name from the template, like the dialogs elsewhere in this app.
void root;
void menu;

function toggle() {
  if (open.value) closeMenu();
  else void openMenu();
}

function choose(engine: ConnectionPreset) {
  closeMenu();
  emit("dataSource", engine);
}

function chooseFolder() {
  closeMenu();
  emit("folder");
}
function transfer(action: "import" | "export") {
  closeMenu();
  emit("transfer", action);
}
</script>

<template>
  <div
    ref="root"
    class="add-menu"
    @keydown.esc.prevent="onEscape(dataSourceItem)"
    @keydown.down.prevent="open ? move(1) : openMenu()"
    @keydown.up.prevent="open ? move(-1) : openMenu()"
    @focusout="onFocusOut"
  >
    <button
      ref="trigger"
      class="icon-button"
      aria-label="New"
      title="New"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16">
        <path d="M8 3v10M3 8h10" />
      </svg>
    </button>
    <div v-if="open" ref="menu" class="menu" role="menu" aria-label="New">
      <button
        ref="dataSourceItem"
        role="menuitem"
        class="menu-item"
        aria-haspopup="menu"
        :aria-expanded="sub"
        @click="openSub()"
        @pointermove="sub = true"
        @keydown.right.prevent="openSub()"
      >
        <TreeIcon kind="source" />
        <span class="menu-label">Connection</span>
        <span class="menu-arrow" aria-hidden="true">›</span>
      </button>
      <div
        v-if="sub"
        class="menu submenu"
        role="menu"
        aria-label="Connection"
        @keydown.left.prevent="closeSub(dataSourceItem)"
      >
        <button
          v-for="{ preset, engine, label } in connectionPresets"
          :key="preset"
          role="menuitem"
          class="menu-item"
          @click="choose(preset)"
        >
          <TreeIcon :kind="engine" />
          <span class="menu-label">{{ label }}</span>
        </button>
      </div>
      <button
        role="menuitem"
        class="menu-item"
        @click="chooseFolder"
        @pointermove="sub = false"
      >
        <TreeIcon kind="folder" />
        <span class="menu-label">Folder</span>
      </button>
      <button
        v-if="canImport"
        class="menu-item"
        role="menuitem"
        @pointermove="sub = false"
        @click="transfer('import')"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true"
          ><ToolIcon name="download" /></span
        ><span class="menu-label">Import connection profiles…</span>
      </button>
      <button
        v-if="canExport"
        class="menu-item"
        role="menuitem"
        @pointermove="sub = false"
        @click="transfer('export')"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true"
          ><ToolIcon name="upload" /></span
        ><span class="menu-label">Export connection profiles…</span>
      </button>
    </div>
  </div>
</template>
