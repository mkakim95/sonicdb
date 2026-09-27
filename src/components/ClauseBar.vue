<script setup lang="ts">
import { ref, watch } from "vue";
const props = defineProps<{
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
const draft = ref({ filter: props.filter, order: props.order });
watch(
  () => [props.filter, props.order],
  () => (draft.value = { filter: props.filter, order: props.order }),
);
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
    </div>
  </div>
</template>
