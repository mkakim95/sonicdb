<script setup lang="ts">
import {
  undoFilter,
  stageFilter,
  type TableView,
} from "../queries/tableViewState";
import { computed, useId } from "vue";
import { quoteIdentifier } from "../metadata/tableData";
import type { Engine } from "../connections/types";
const props = defineProps<{
  view: TableView;
  columns?: readonly { name: string }[];
  engine: Engine;
  /** The clauses in effect — what the statement in the tab actually holds. */
  filter: string;
  order: string;
  busy: boolean;
}>();
const suggestions = useId();
const emit = defineEmits<{
  clauses: [{ filter: string; order: string }];
  filter: [string];
  order: [string];
}>();
/**
 * What the boxes hold while they are being typed in. The clauses in effect
 * are the props: text that has not been submitted is not running, Enter is
 * what makes it run, and Escape puts the box back to what is.
 */
const draft = defineModel<{ filter: string; order: string }>("draft", {
  required: true,
});
// Preserve earlier expressions when completing the last identifier in a clause.
const completions = computed(() => {
  function forDraft(text: string) {
    const match = /(^|[\s,(.])(["`]?)([\w$]*)$/.exec(text);
    if (!match) return [];
    const prefix = text.slice(
      0,
      text.length - (match[2]?.length ?? 0) - (match[3]?.length ?? 0),
    );
    const term = match[3]!.toLocaleLowerCase();
    return (props.columns ?? [])
      .filter((c) => c.name.toLocaleLowerCase().startsWith(term))
      .slice(0, 100)
      .map((c) => prefix + quoteIdentifier(props.engine, c.name));
  }
  return {
    filter: forDraft(draft.value.filter),
    order: forDraft(draft.value.order),
  };
});
function chooseRecent(event: Event) {
  const list = event.target as HTMLSelectElement;
  if (list.value) stageFilter(props.view, list.value);
  list.selectedIndex = 0;
}
function run(key: "filter" | "order") {
  if (draft.value.filter !== props.filter && draft.value.order !== props.order)
    emit("clauses", { ...draft.value });
  else if (key === "filter") emit("filter", draft.value.filter);
  else emit("order", draft.value.order);
}
</script>
<template>
  <div class="clause-bar" role="group" aria-label="Filter and order">
    <datalist
      v-for="(items, key) in completions"
      :id="suggestions + key"
      :key="key"
    >
      <option v-for="option in items" :key="option" :value="option" />
    </datalist>
    <!-- Two boxes carrying the keyword each one stands for, as DataGrip's
         data editor does: what is typed here is the user's own SQL, and it
         goes into the statement the tab shows rather than anywhere hidden. -->
    <div class="clause">
      <span aria-hidden="true">WHERE</span>
      <input
        v-model="draft.filter"
        placeholder="Filter expression"
        :list="suggestions + 'filter'"
        aria-label="WHERE clause"
        title="Filter these rows. Enter runs it."
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
        autocomplete="off"
        :class="{ 'clause-pending': draft.filter !== filter }"
        :disabled="busy"
        @keydown.enter.prevent="run('filter')"
        @keydown.esc.prevent="draft.filter = filter"
      />
      <span v-if="draft.filter !== filter" class="clause-state" role="status"
        >Not applied</span
      >
      <button
        class="clause-action"
        aria-label="Apply WHERE"
        :disabled="busy || draft.filter === filter"
        @click="emit('filter', draft.filter)"
      >
        Apply
      </button>
      <button
        class="clause-action"
        aria-label="Clear WHERE"
        :disabled="busy || (!draft.filter && !filter)"
        @click="emit('filter', '')"
      >
        Clear
      </button>
      <button
        class="clause-action"
        aria-label="Undo filter"
        title="Undo filter"
        :disabled="busy || !view.undo.length"
        @click="undoFilter(view)"
      >
        ↶
      </button>
      <select
        aria-label="Recent filters"
        title="Recent filters"
        class="clause-action recent-filters"
        :disabled="busy || !view.recent.length"
        @change="chooseRecent"
      >
        <option value="">Recent filters</option>
        <option v-for="item in view.recent" :key="item" :value="item">
          {{ item }}
        </option>
      </select>
    </div>
    <div class="clause">
      <span aria-hidden="true">ORDER BY</span>
      <input
        v-model="draft.order"
        placeholder="Columns and direction"
        :list="suggestions + 'order'"
        aria-label="ORDER BY clause"
        title="Order these rows. Enter runs it."
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
        autocomplete="off"
        :class="{ 'clause-pending': draft.order !== order }"
        :disabled="busy"
        @keydown.enter.prevent="run('order')"
        @keydown.esc.prevent="draft.order = order"
      />
      <span v-if="draft.order !== order" class="clause-state" role="status"
        >Not applied</span
      >
      <button
        class="clause-action"
        aria-label="Apply ORDER BY"
        :disabled="busy || draft.order === order"
        @click="emit('order', draft.order)"
      >
        Apply
      </button>
      <button
        class="clause-action"
        aria-label="Clear ORDER BY"
        :disabled="busy || (!draft.order && !order)"
        @click="
          draft.order = '';
          emit('order', '');
        "
      >
        Clear
      </button>
    </div>
  </div>
</template>
