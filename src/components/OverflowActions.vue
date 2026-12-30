<script setup lang="ts">
import { ref, useTemplateRef, watch } from "vue";
import { contextPosition, useMenu } from "./useMenu";
const props = defineProps<{ label: string; compact: boolean }>();
const trigger = useTemplateRef<HTMLButtonElement>("trigger");
const { root, menu, open, openMenu, closeMenu, onFocusOut } = useMenu(
  () => trigger.value,
);
void root;
const point = ref({ x: 0, y: 0 });
watch(
  () => props.compact,
  () => closeMenu(false),
);
function enabled() {
  return [
    ...(menu.value?.querySelectorAll<HTMLButtonElement>("button:enabled") ??
      []),
  ];
}
function move(step: number) {
  const buttons = enabled();
  const index = buttons.findIndex((b) => b === document.activeElement);
  buttons[(index + buttons.length + step) % buttons.length]?.focus();
}
async function toggle() {
  if (open.value) return closeMenu();
  await openMenu(false);
  if (!trigger.value || !menu.value) return;
  const rect = trigger.value.getBoundingClientRect();
  point.value = contextPosition(menu.value, {
    x: rect.right - menu.value.getBoundingClientRect().width,
    y: rect.bottom + 3,
  });
  enabled()[0]?.focus({ preventScroll: true });
}
function choose(event: MouseEvent) {
  if ((event.target as Element).closest("button:enabled")) closeMenu();
}
</script>
<template>
  <slot v-if="!compact" />
  <div
    v-else
    ref="root"
    class="overflow-actions"
    @keydown.esc.stop.prevent="closeMenu()"
    @focusout="onFocusOut"
  >
    <button
      ref="trigger"
      class="toolbar-button"
      :aria-label="label"
      :title="label"
      :aria-expanded="open"
      @click="toggle"
      @keydown.down.prevent="toggle"
    >
      •••
    </button>
    <div
      v-if="open"
      ref="menu"
      role="group"
      :aria-label="label"
      class="menu menu-at-pointer action-list"
      :style="{ left: point.x + 'px', top: point.y + 'px' }"
      @keydown.down.prevent="move(1)"
      @keydown.up.prevent="move(-1)"
      @click.capture="choose"
    >
      <slot />
    </div>
  </div>
</template>
