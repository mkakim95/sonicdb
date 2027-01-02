<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import ToolIcon from "./ToolIcon.vue";
import type { ToolIconName } from "./toolIcons";
import { contextPosition, menuOpener, useMenu } from "./useMenu";

/** A shared context menu for row actions, with one nested level for optional choices. */
export interface TreeMenuItem {
  id: string;
  label: string;
  /** A shortcut or a note, drawn at the item's end. */
  hint?: string;
  /** A swatch drawn in place of an icon. */
  swatch?: string;
  icon?: ToolIconName;
  /** Drawn apart, in the danger colour, after a separator. */
  danger?: boolean;
  /** A separator is drawn above this item. */
  separated?: boolean;
  /** Marked as the current choice, as the colour in effect is. */
  current?: boolean;
  children?: TreeMenuItem[];
}

const emit = defineEmits<{ choose: [id: string] }>();

const opener = ref<HTMLElement | null>(null);
const label = ref("");
const items = ref<TreeMenuItem[]>([]);
const at = ref({ x: 0, y: 0 });
const parentItem = ref<HTMLButtonElement | null>(null);
const {
  root,
  menu,
  open,
  sub,
  move,
  openMenu,
  closeMenu,
  openSub,
  positionSubmenu,
  closeSub,
  onEscape,
  onFocusOut,
} = useMenu(() => opener.value);
void root;
const activeParent = ref<TreeMenuItem>();
const children = computed(() => activeParent.value?.children ?? []);
const showSwatches = computed(() =>
  children.value.some((child) => child.swatch),
);

/**
 * Opened at the pointer — or, from the keyboard, under the row — then pulled
 * back inside the window, so a row low in a long sidebar still shows all of
 * its menu.
 */
async function openAt(
  event: MouseEvent | KeyboardEvent,
  name: string,
  entries: TreeMenuItem[],
  focusTarget?: HTMLElement,
  anchor?: { x: number; y: number },
) {
  opener.value = focusTarget ?? menuOpener(event);
  label.value = name;
  items.value = entries;
  if (anchor) at.value = anchor;
  else if (event instanceof MouseEvent && (event.clientX || event.clientY))
    at.value = { x: event.clientX, y: event.clientY };
  else {
    const box = opener.value?.getBoundingClientRect();
    at.value = { x: (box?.left ?? 0) + 24, y: box?.bottom ?? 0 };
  }
  await openMenu();
  await nextTick();
  if (menu.value) at.value = contextPosition(menu.value, at.value);
}

async function showChildren(item: TreeMenuItem, event: Event, focus = false) {
  parentItem.value = event.currentTarget as HTMLButtonElement;
  activeParent.value = item;
  if (focus) await openSub();
  else sub.value = true;
  await nextTick();
  positionSubmenu();
}

function choose(item: TreeMenuItem) {
  if (item.children) return void openSub();
  closeMenu(true);
  emit("choose", item.id);
}

defineExpose({ openAt, close: () => closeMenu(false) });
</script>

<template>
  <div
    ref="root"
    @keydown.esc.prevent="onEscape(parentItem)"
    @keydown.down.prevent="move(1)"
    @keydown.up.prevent="move(-1)"
    @focusout="onFocusOut"
  >
    <div
      v-if="open"
      ref="menu"
      class="menu menu-at-pointer tree-menu"
      role="menu"
      :aria-label="label"
      :style="{ left: `${at.x}px`, top: `${at.y}px` }"
    >
      <template v-for="item in items" :key="item.id">
        <div v-if="item.separated" class="menu-separator" role="separator" />
        <button
          v-if="item.children"
          role="menuitem"
          class="menu-item"
          aria-haspopup="menu"
          :aria-expanded="sub && activeParent?.id === item.id"
          @click="showChildren(item, $event, true)"
          @mouseenter="showChildren(item, $event)"
          @keydown.right.prevent="showChildren(item, $event, true)"
        >
          <span class="tree-icon menu-glyph" aria-hidden="true"
            ><ToolIcon v-if="item.icon" :name="item.icon"
          /></span>
          <span class="menu-label">{{ item.label }}</span>
          <span class="menu-arrow" aria-hidden="true">›</span>
        </button>
        <button
          v-else
          role="menuitem"
          class="menu-item"
          :class="{ 'menu-danger': item.danger }"
          @click="choose(item)"
          @mouseenter="sub = false"
        >
          <span class="tree-icon menu-glyph" aria-hidden="true"
            ><ToolIcon v-if="item.icon" :name="item.icon"
          /></span>
          <span class="menu-label">{{ item.label }}</span>
          <span v-if="item.hint" class="menu-hint" aria-hidden="true">{{
            item.hint
          }}</span>
        </button>
      </template>
      <div
        v-if="sub"
        class="menu submenu"
        role="menu"
        :aria-label="activeParent?.label"
        :style="{
          top: `${(parentItem?.offsetTop ?? 0) - 5}px`,
        }"
        @keydown.left.prevent="closeSub(parentItem)"
      >
        <button
          v-for="child in children"
          :key="child.id"
          :role="child.current === undefined ? 'menuitem' : 'menuitemradio'"
          class="menu-item"
          :aria-checked="
            child.current === undefined ? undefined : !!child.current
          "
          @click="choose(child)"
        >
          <span
            v-if="showSwatches"
            class="menu-swatch"
            :style="{ background: child.swatch }"
            aria-hidden="true"
          />
          <span class="menu-label">{{ child.label }}</span>
          <span v-if="child.current" class="menu-hint" aria-hidden="true"
            >✓</span
          >
        </button>
      </div>
    </div>
  </div>
</template>
