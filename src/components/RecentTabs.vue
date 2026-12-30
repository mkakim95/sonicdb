<script setup lang="ts">
import { SearchCursor } from "@codemirror/search";
import type { Text } from "@codemirror/state";
import { useModalDialog } from "../platform/useModalDialog";
import { computed, nextTick, ref, useTemplateRef } from "vue";
import { macKeyboard } from "../platform/shortcutLabels";
import { shortcutOf } from "../platform/useWorkbenchShortcuts";
import type { TabSummary } from "../editor/useWorkspace";

/**
 * ⌘E, the reference's Recent Files for tabs: the tabs by when they were last
 * in front, the one before this already chosen, so ⌘E then Enter goes back.
 * Search titles, destinations and SQL without copying full scripts.
 */
const props = defineProps<{
  /** Most recent first; the tab in front is the first of them. */
  tabs: TabSummary[];
  documentOf: (id: string) => Text | undefined;
  colorOf: (id: string) => string;
  detailOf: (id: string) => string;
}>();
const emit = defineEmits<{ choose: [id: string] }>();

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const modal = useModalDialog(dialog);
const input = useTemplateRef<HTMLInputElement>("input");
const filter = ref("");
const active = ref(0);
const shown = computed(() => {
  const wanted = filter.value.trim().toLowerCase();
  return wanted
    ? props.tabs.filter((tab) => {
        if (
          `${tab.title} ${props.detailOf(tab.id)}`
            .toLowerCase()
            .includes(wanted)
        )
          return true;
        const doc = props.documentOf(tab.id);
        return (
          doc &&
          !new SearchCursor(doc, wanted, 0, doc.length, (s) =>
            s.toLowerCase(),
          ).next().done
        );
      })
    : props.tabs;
});

async function open() {
  filter.value = "";
  active.value = props.tabs.length > 1 ? 1 : 0;
  if (!dialog.value?.open) modal.open();
  await nextTick();
  input.value?.focus();
  reveal();
}
function close() {
  modal.close();
  filter.value = "";
}
function reveal() {
  void nextTick(() =>
    dialog.value
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" }),
  );
}
function cycle(event: KeyboardEvent) {
  if (shortcutOf(event, macKeyboard()) === "recentTabs") {
    event.preventDefault();
    move(1);
  }
}
function move(step: number) {
  const count = shown.value.length;
  if (count) {
    active.value = (active.value + step + count) % count;
    reveal();
  }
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
    class="modal-dialog goto-dialog"
    aria-labelledby="RecentTabs-title"
    @cancel.prevent="close"
    @click.self="modal.onBackdrop($event, close)"
  >
    <h2 hidden id="RecentTabs-title">Recent tabs</h2>
    <input
      ref="input"
      class="goto-input"
      type="search"
      role="combobox"
      aria-label="Filter tabs"
      aria-controls="recent-tabs"
      aria-expanded="true"
      :aria-activedescendant="shown[active] ? `recent-${active}` : undefined"
      placeholder="Search tabs, connections or SQL"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      :value="filter"
      @input="onInput"
      @keydown.down.prevent="move(1)"
      @keydown.up.prevent="move(-1)"
      @keydown.enter.prevent="choose(shown[active])"
      @keydown="cycle"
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
