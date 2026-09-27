<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
import type { TabSummary } from "../editor/useWorkspace";

/**
 * ⌘E, the reference's Recent Files for tabs: the tabs by when they were last
 * in front, the one before this already chosen, so ⌘E then Enter goes back.
 * Typing narrows the list by title.
 */
const props = defineProps<{
  /** Most recent first; the tab in front is the first of them. */
  tabs: TabSummary[];
  colorOf: (id: string) => string;
  detailOf: (id: string) => string;
}>();
const emit = defineEmits<{ choose: [id: string] }>();

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const input = useTemplateRef<HTMLInputElement>("input");
const filter = ref("");
const active = ref(0);
const shown = computed(() => {
  const wanted = filter.value.trim().toLowerCase();
  return wanted
    ? props.tabs.filter((tab) =>
        `${tab.title} ${props.detailOf(tab.id)}`.toLowerCase().includes(wanted),
      )
    : props.tabs;
});

async function open() {
  filter.value = "";
  active.value = props.tabs.length > 1 ? 1 : 0;
  if (!dialog.value?.open) dialog.value?.showModal();
  await nextTick();
  input.value?.focus();
}
function close() {
  dialog.value?.close();
}
function move(step: number) {
  const count = shown.value.length;
  if (count) active.value = (active.value + step + count) % count;
}
function onInput(event: Event) {
  filter.value = (event.target as HTMLInputElement).value;
  active.value = 0;
}
function choose(tab: TabSummary | undefined) {
  if (!tab) return;
  close();
  emit("choose", tab.id);
}
defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog goto-dialog"
    aria-label="Recent tabs"
    @cancel.prevent="close"
    @click.self="close"
  >
    <input
      ref="input"
      class="goto-input"
      type="search"
      role="combobox"
      aria-label="Filter tabs"
      aria-controls="recent-tabs"
      aria-expanded="true"
      :aria-activedescendant="shown[active] ? `recent-${active}` : undefined"
      placeholder="Recent tabs"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      :value="filter"
      @input="onInput"
      @keydown.down.prevent="move(1)"
      @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="choose(shown[active])"
      @keydown.meta.e.prevent="move(1)"
    />
    <ul id="recent-tabs" class="goto-results" role="listbox" aria-label="Tabs">
      <li
        v-for="(tab, index) in shown"
        :id="`recent-${index}`"
        :key="tab.id"
        role="option"
        class="goto-result"
        :aria-selected="index === active"
        @mousemove="active = index"
        @click="choose(tab)"
      >
        <span
          class="menu-swatch"
          :style="colorOf(tab.id) ? { background: colorOf(tab.id) } : undefined"
          aria-hidden="true"
        />
        <strong>{{ tab.title }}</strong>
        <span class="goto-where">{{ detailOf(tab.id) }}</span>
      </li>
    </ul>
    <p v-if="!shown.length" class="goto-note" role="status">No tabs match.</p>
  </dialog>
</template>
