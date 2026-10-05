<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useMenu } from "./useMenu";

/**
 * The tree's right-click menu, for a connection, a database or an object:
 * what DataGrip's Database Explorer offers on the same rows. Everything a row
 * can do lives here rather than in buttons that appear on hover, where Delete
 * sat a few pixels from Edit and was one slip away.
 *
 * One level of submenu, for a connection's colour. Positioned at the pointer
 * and fixed to the viewport, like the folder menu, so no scrolling ancestor
 * can clip it.
 */
export interface TreeMenuItem {
  id: string;
  label: string;
  /** A shortcut or a note, drawn at the item's end. */
  hint?: string;
  /** A swatch drawn in place of a glyph. */
  swatch?: string;
  glyph?: string;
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
  closeSub,
  onEscape,
  onFocusOut,
} = useMenu(() => opener.value);
void root;
const children = computed(
  () => items.value.find((item) => item.children)?.children ?? [],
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
) {
  opener.value = focusTarget ?? (event.currentTarget as HTMLElement);
  label.value = name;
  items.value = entries;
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

function setParent(element: unknown) {
  parentItem.value = element as HTMLButtonElement | null;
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
          :ref="setParent"
          role="menuitem"
          class="menu-item"
          aria-haspopup="menu"
          :aria-expanded="sub"
          @click="openSub()"
          @mouseenter="sub = true"
          @keydown.right.prevent="openSub()"
        >
          <span class="tree-icon menu-glyph" aria-hidden="true">{{
            item.glyph ?? ""
          }}</span>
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
          <span class="tree-icon menu-glyph" aria-hidden="true">{{
            item.glyph ?? ""
          }}</span>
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
        :aria-label="items.find((item) => item.children)?.label"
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
            v-if="child.current !== undefined"
            class="menu-swatch"
            :style="child.swatch ? { background: child.swatch } : undefined"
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
