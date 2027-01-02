<script setup lang="ts">
import { nextTick, ref } from "vue";
import ToolIcon from "./ToolIcon.vue";
import TreeIcon from "./TreeIcon.vue";
import { contextPosition, menuOpener, useMenu } from "./useMenu";
import { connectionPresets } from "../connections/aws";
import type { ConnectionPreset } from "../connections/types";

/** A folder can be renamed or used for a new data source. Empty folders can also be deleted. */
const emit = defineEmits<{
  /** A new data source on this engine, filed into the open folder. */
  dataSource: [folder: string, engine: ConnectionPreset];
  removeFolder: [name: string];
  renameFolder: [name: string];
}>();

/** The row the menu was opened from, which takes its focus back. */
const opener = ref<HTMLElement | null>(null);
const newItem = ref<HTMLButtonElement | null>(null);
const folder = ref("");
const held = ref(0);
const at = ref({ x: 0, y: 0 });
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
} = useMenu(() => opener.value);
void root;
void menu;

/**
 * Opened at the pointer, then pulled back inside the window: a folder low in
 * a long sidebar would otherwise open its menu off the bottom edge.
 */
async function openAt(
  event: MouseEvent | KeyboardEvent,
  name: string,
  holds: number,
) {
  opener.value = menuOpener(event);
  folder.value = name;
  held.value = holds;
  if (event instanceof MouseEvent && (event.clientX || event.clientY))
    at.value = { x: event.clientX, y: event.clientY };
  else {
    const box = opener.value?.getBoundingClientRect();
    at.value = { x: (box?.left ?? 0) + 24, y: box?.bottom ?? 0 };
  }
  await openMenu();
  await nextTick();
  if (menu.value) at.value = contextPosition(menu.value, at.value);
}

function choose(engine: ConnectionPreset) {
  const name = folder.value;
  closeMenu();
  emit("dataSource", name, engine);
}

function remove() {
  const name = folder.value;
  closeMenu();
  emit("removeFolder", name);
}

defineExpose({ openAt });
</script>

<template>
  <div
    ref="root"
    @keydown.esc.prevent="onEscape(newItem)"
    @keydown.down.prevent="move(1)"
    @keydown.up.prevent="move(-1)"
    @focusout="onFocusOut"
  >
    <div
      v-if="open"
      ref="menu"
      class="menu menu-at-pointer"
      role="menu"
      :aria-label="`Folder ${folder}`"
      :style="{ left: `${at.x}px`, top: `${at.y}px` }"
    >
      <button
        ref="newItem"
        role="menuitem"
        class="menu-item"
        aria-haspopup="menu"
        :aria-expanded="sub"
        @click="openSub()"
        @pointermove="sub = true"
        @keydown.right.prevent="openSub()"
      >
        <TreeIcon kind="source" />
        <span class="menu-label">New connection</span>
        <span class="menu-arrow" aria-hidden="true">›</span>
      </button>
      <div
        v-if="sub"
        class="menu submenu"
        role="menu"
        aria-label="New connection"
        @keydown.left.prevent="closeSub(newItem)"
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
        @click="
          closeMenu();
          emit('renameFolder', folder);
        "
        @pointermove="sub = false"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true"
          ><ToolIcon name="edit" /></span
        ><span class="menu-label">Rename folder</span>
      </button>
      <button
        v-if="!held"
        role="menuitem"
        class="menu-item"
        @click="remove"
        @pointermove="sub = false"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true"
          ><ToolIcon name="trash"
        /></span>
        <span class="menu-label">Delete folder</span>
      </button>
    </div>
  </div>
</template>
