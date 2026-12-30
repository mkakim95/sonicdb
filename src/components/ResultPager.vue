<script setup lang="ts">
import ToolIcon from "./ToolIcon.vue";
import { computed } from "vue";
import { formatCount } from "../formatCount";
import {
  canNext,
  canPrevious,
  knownTotal,
  lastOffset,
  pageLabel,
  pagesMayShift,
  PAGE_SIZES,
  type PageState,
} from "../queries/paging";

const props = defineProps<{
  page: PageState;
  busy: boolean;
  unloaded?: boolean;
}>();
const emit = defineEmits<{
  goto: [offset: number];
  resize: [size: number];
  count: [last: boolean];
  stabilizeOrder: [];
}>();
const total = computed(() => knownTotal(props.page));
const lastPageOffset = computed(() =>
  total.value.exact ? lastOffset(total.value.rows, props.page.size) : null,
);
</script>

<template>
  <div class="pager" role="group" aria-label="Result pages">
    <button
      aria-label="First page"
      title="First page"
      :disabled="busy || (unloaded ? !page.offset : !canPrevious(page))"
      @click="emit('goto', 0)"
    >
      |‹</button
    ><button
      aria-label="Previous page"
      title="Previous page"
      :disabled="busy || (unloaded ? !page.offset : !canPrevious(page))"
      @click="emit('goto', Math.max(0, page.offset - page.size))"
    >
      ‹
    </button>
    <span class="pager-range">{{
      unloaded
        ? formatCount(page.offset + 1) +
          "–" +
          formatCount(page.offset + page.size)
        : pageLabel(page)
    }}</span>
    <!-- Said only where it can bite: with one page there is no other
         page for a row to move to. -->
    <span
      v-if="!unloaded && pagesMayShift(page)"
      class="pager-unsorted"
      role="status"
      :title="
        page.order
          ? 'This order has no verified unique key. Rows can repeat or be skipped between pages.'
          : 'Without a unique order, rows can repeat or be skipped between pages.'
      "
      >{{ page.order ? "order not verified" : "unsorted" }}</span
    >
    <button
      v-if="
        !unloaded && page.source.engine === 'postgresql' && pagesMayShift(page)
      "
      aria-label="Add row key to order"
      title="Add the row key to ORDER BY. Rows can still move when data changes."
      :disabled="busy"
      @click="emit('stabilizeOrder')"
    >
      <ToolIcon name="key" /><span class="pager-key-text">Add row key</span>
    </button>
    <!-- The `+` is a lower bound the pager got for free. Making it
         exact costs a count over the whole relation, so it is asked
         for rather than run behind the user's back. -->
    <button
      v-if="!unloaded && total && !total.exact"
      class="pager-count"
      aria-label="Count rows"
      title="Count every row"
      :disabled="busy"
      @click="emit('count', false)"
    >
      count
    </button>
    <button
      aria-label="Next page"
      title="Next page"
      :disabled="busy || (!unloaded && !canNext(page))"
      @click="emit('goto', page.offset + page.size)"
    >
      ›</button
    ><button
      v-if="!unloaded"
      aria-label="Last page"
      title="Last page"
      :disabled="busy || lastPageOffset === page.offset"
      @click="
        lastPageOffset === null
          ? emit('count', true)
          : emit('goto', lastPageOffset)
      "
    >
      ›|
    </button>
    <label class="pager-size"
      ><span>Rows</span>
      <select
        aria-label="Rows per page"
        :value="page.size"
        :disabled="busy"
        @change="
          emit('resize', Number(($event.target as HTMLSelectElement).value))
        "
      >
        <option v-for="size in PAGE_SIZES" :key="size" :value="size">
          {{ formatCount(size) }}
        </option>
      </select></label
    >
  </div>
</template>
