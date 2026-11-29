<script setup lang="ts">
import { nextTick, ref } from "vue";
import TreeIcon from "./TreeIcon.vue";
import { useMenu } from "./useMenu";
import { connectionPresets } from "../connections/aws";
import type { ConnectionPreset } from "../connections/types";

/**
 * A folder's own menu, on right-click, the way the reference's Database
 * Explorer opens `New ▸ Data Source ▸ PostgreSQL` on a folder row: the data
 * source it makes is filed into that folder, which is the only way to put a
 * connection in one without typing the folder's name into the form.
 *
 * It holds what a folder here can hold. DataGrip's `New` on a folder also
 * offers a folder — folders nest there and not here — and `Rename`, `Move`,
 * `Set Color` and `Drop`, which this app has no equivalent for yet; deleting
 * is offered only while the folder is empty, because a folder holding
 * connections *is* those connections.
 *
 * It is positioned at the pointer and fixed to the viewport, so no scrolling
 * ancestor can clip it.
 */
const emit = defineEmits<{
  /** A new data source on this engine, filed into the open folder. */
  dataSource: [folder: string, engine: ConnectionPreset];
  removeFolder: [name: string];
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
  opener.value = event.currentTarget as HTMLElement;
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
  const box = menu.value?.getBoundingClientRect();
  if (!box) return;
  at.value = {
    x: Math.max(4, Math.min(at.value.x, window.innerWidth - box.width - 4)),
    y: Math.max(4, Math.min(at.value.y, window.innerHeight - box.height - 4)),
  };
}

function choose(engine: ConnectionPreset) {
  const name = folder.value;
  closeMenu(false);
  emit("dataSource", name, engine);
}

function remove() {
  const name = folder.value;
  closeMenu(false);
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
        <span class="menu-label">New Data Source</span>
        <span class="menu-arrow" aria-hidden="true">›</span>
      </button>
      <div
        v-if="sub"
        class="menu submenu"
        role="menu"
        aria-label="New Data Source"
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
        v-if="!held"
        role="menuitem"
        class="menu-item"
        @click="remove"
        @pointermove="sub = false"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true">✕</span>
        <span class="menu-label">Delete folder</span>
      </button>
    </div>
  </div>
</template>
