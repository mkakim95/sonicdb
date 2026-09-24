<script setup lang="ts">
import { nextTick, ref } from "vue";
import { useMenu } from "./useMenu";
import type { ConnectionProfile } from "../connections/types";

/**
 * A connection's or a database's own menu, on right-click. It holds what the
 * reference's Database Explorer puts first there: a query console on that
 * database, already connected to it, so writing SQL against a database found
 * in the tree does not start by choosing it again in the toolbar.
 *
 * Positioned at the pointer and fixed to the viewport, like the folder menu,
 * so no scrolling ancestor can clip it.
 */
const emit = defineEmits<{
  console: [request: { profile: ConnectionProfile; database: string }];
}>();

const opener = ref<HTMLElement | null>(null);
const target = ref<{ profile: ConnectionProfile; database: string } | null>(
  null,
);
const at = ref({ x: 0, y: 0 });
const { root, menu, open, move, openMenu, closeMenu, onEscape, onFocusOut } =
  useMenu(() => opener.value);
void root;

async function openAt(
  event: MouseEvent,
  profile: ConnectionProfile,
  database: string,
) {
  opener.value = event.currentTarget as HTMLElement;
  target.value = { profile, database };
  at.value = { x: event.clientX, y: event.clientY };
  await openMenu();
  await nextTick();
  const box = menu.value?.getBoundingClientRect();
  if (!box) return;
  at.value = {
    x: Math.max(4, Math.min(at.value.x, window.innerWidth - box.width - 4)),
    y: Math.max(4, Math.min(at.value.y, window.innerHeight - box.height - 4)),
  };
}

function openConsole() {
  const request = target.value;
  closeMenu(false);
  if (request) emit("console", request);
}

defineExpose({ openAt });
</script>

<template>
  <div
    ref="root"
    @keydown.esc.prevent="onEscape()"
    @keydown.down.prevent="move(1)"
    @keydown.up.prevent="move(-1)"
    @focusout="onFocusOut"
  >
    <div
      v-if="open && target"
      ref="menu"
      class="menu menu-at-pointer"
      role="menu"
      :aria-label="`Database ${target.database}`"
      :style="{ left: `${at.x}px`, top: `${at.y}px` }"
    >
      <button role="menuitem" class="menu-item" @click="openConsole">
        <span class="tree-icon menu-glyph" aria-hidden="true">›_</span>
        <span class="menu-label">Open Query Console</span>
      </button>
    </div>
  </div>
</template>
