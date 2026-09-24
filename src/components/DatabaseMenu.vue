<script setup lang="ts">
import { ref } from "vue";
import { useMenu } from "./useMenu";

/**
 * The database a tab runs in, and the others of its server it could run in
 * instead — the schema switcher of DataGrip's console toolbar. A menu rather
 * than a native select: the list is read from the server only when it is
 * opened, and a native popup already on screen does not take options that
 * arrive after it.
 */
const props = defineProps<{
  current: string;
  databases: string[];
  loading: boolean;
  disabled: boolean;
  /** Why the database cannot be changed, when it cannot. */
  lock?: string;
}>();
const emit = defineEmits<{
  /** The menu is opening: read the list now. */
  load: [];
  choose: [name: string];
}>();

const trigger = ref<HTMLButtonElement | null>(null);
const { root, menu, open, move, openMenu, closeMenu, onFocusOut } = useMenu(
  () => trigger.value,
);
void root;
void menu;

function toggle() {
  if (open.value) return closeMenu();
  emit("load");
  void openMenu();
}

function choose(name: string) {
  closeMenu();
  if (name !== props.current) emit("choose", name);
}
</script>

<template>
  <div
    ref="root"
    class="database-menu"
    @keydown.esc.prevent="closeMenu()"
    @keydown.down.prevent="move(1)"
    @keydown.up.prevent="move(-1)"
    @focusout="onFocusOut"
  >
    <button
      ref="trigger"
      class="database-trigger"
      aria-label="Query database"
      aria-haspopup="menu"
      :aria-expanded="open"
      :title="lock || 'Database this tab runs in'"
      :disabled="disabled || !!lock"
      @click="toggle"
    >
      <span class="menu-label">{{ current }}</span
      ><span class="menu-arrow" aria-hidden="true">▾</span>
    </button>
    <div v-if="open" ref="menu" class="menu" role="menu" aria-label="Databases">
      <button
        v-for="name in databases"
        :key="name"
        role="menuitem"
        class="menu-item"
        :aria-current="name === current || undefined"
        @click="choose(name)"
      >
        <span class="tree-icon menu-glyph" aria-hidden="true">{{
          name === current ? "✓" : ""
        }}</span>
        <span class="menu-label">{{ name }}</span>
      </button>
      <p v-if="loading" class="database-menu-note" role="status">
        Loading databases…
      </p>
    </div>
  </div>
</template>
