<script setup lang="ts">
import { ref } from "vue";
import TreeIcon from "./TreeIcon.vue";
import { useMenu } from "./useMenu";
import { connectionPresets } from "../connections/aws";
import type { ConnectionPreset } from "../connections/types";

/**
 * The sidebar's New menu, the one behind DataGrip's `+`: a data source of a
 * named engine, or a folder to file data sources into. DataGrip's own menu
 * carries a dozen more entries — consoles, templates, drivers, imports — and
 * none of them exist here, so the menu is the two things SonicDB can
 * actually make rather than a copy of the reference with ten dead rows.
 *
 * The engine is chosen here rather than inside the dialog because it is what
 * a new connection is: picking `PostgreSQL` from the menu is the same act as
 * picking a driver in the reference, and the dialog opens already on it.
 *
 * A folder's own row carries the same menu, minus what a folder cannot hold.
 * See `FolderMenu.vue`.
 */
const emit = defineEmits<{
  /** A new data source on this engine: the dialog opens on it. */
  dataSource: [engine: ConnectionPreset];
  folder: [];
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
  closeMenu(false);
  emit("dataSource", engine);
}

function chooseFolder() {
  closeMenu(false);
  emit("folder");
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
      +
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
        <span class="menu-label">Data Source</span>
        <span class="menu-arrow" aria-hidden="true">›</span>
      </button>
      <div
        v-if="sub"
        class="menu submenu"
        role="menu"
        aria-label="Data Source"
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
    </div>
  </div>
</template>
