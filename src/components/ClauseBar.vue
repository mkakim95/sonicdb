<script setup lang="ts">
defineProps<{
  /** The clauses in effect — what the statement in the tab actually holds. */
  filter: string;
  order: string;
  busy: boolean;
}>();
const emit = defineEmits<{ filter: [string]; order: [string] }>();
/**
 * What the boxes hold while they are being typed in. The clauses in effect
 * are the props: text that has not been submitted is not running, Enter is
 * what makes it run, and Escape puts the box back to what is.
 */
const draft = defineModel<{ filter: string; order: string }>("draft", {
  required: true,
});
</script>
<template>
  <div class="clause-bar" role="group" aria-label="Filter and order">
    <!-- Two boxes carrying the keyword each one stands for, as DataGrip's
         data editor does: what is typed here is the user's own SQL, and it
         goes into the statement the tab shows rather than anywhere hidden. -->
    <div class="clause">
      <span aria-hidden="true">WHERE</span>
      <input
        v-model="draft.filter"
        aria-label="WHERE clause"
        title="Filter these rows. Enter runs it."
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
        autocomplete="off"
        :class="{ 'clause-pending': draft.filter !== filter }"
        :disabled="busy"
        @keydown.enter.prevent="emit('filter', draft.filter)"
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
        @click="
          draft.filter = '';
          emit('filter', '');
        "
      >
        Clear
      </button>
    </div>
    <div class="clause">
      <span aria-hidden="true">ORDER BY</span>
      <input
        v-model="draft.order"
        aria-label="ORDER BY clause"
        title="Order these rows. Enter runs it."
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
        autocomplete="off"
        :class="{ 'clause-pending': draft.order !== order }"
        :disabled="busy"
        @keydown.enter.prevent="emit('order', draft.order)"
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
