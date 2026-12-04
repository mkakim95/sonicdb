<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";
import type { ColumnDescriptor } from "../queries/results";

const props = defineProps<{
  columns: ColumnDescriptor[];
  hidden: readonly number[];
  pinned: readonly number[];
  canPin: (column: number) => boolean;
}>();
const emit = defineEmits<{
  jump: [column: number];
  visibility: [column: number];
  fitAll: [];
  pin: [column: number];
}>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const input = useTemplateRef<HTMLInputElement>("search");
const query = ref("");
let opener: HTMLElement | null = null;

const matches = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  return props.columns.flatMap((column, index) =>
    column.name.toLocaleLowerCase().includes(term) ? [index] : [],
  );
});

function open() {
  opener = document.activeElement as HTMLElement | null;
  query.value = "";
  dialog.value?.showModal();
  input.value?.focus();
}

function close() {
  dialog.value?.close();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}

function jump(column: number | undefined) {
  if (column === undefined) return;
  close();
  emit("jump", column);
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="discard-dialog palette-dialog result-columns-dialog"
    aria-label="Result columns"
    @cancel.prevent="close"
  >
    <div class="palette-heading">
      <h2>Result columns</h2>
      <button class="secondary-button" @click="emit('fitAll')">
        Auto-fit All
      </button>
      <button class="secondary-button" @click="close">Done</button>
    </div>
    <input
      ref="search"
      v-model="query"
      aria-label="Search column names"
      placeholder="Search column names…"
      @keydown.enter.prevent="jump(matches[0])"
    />
    <ul class="palette-list column-picker-list">
      <li v-for="column in matches" :key="column">
        <button
          class="column-jump"
          :title="`Go to ${columns[column]!.name}`"
          @click="jump(column)"
        >
          {{ columns[column]!.name
          }}<small>{{ columns[column]!.nativeType }}</small>
        </button>
        <button
          class="secondary-button"
          :aria-label="`${hidden.includes(column) ? 'Show' : 'Hide'} ${columns[column]!.name}`"
          :disabled="
            !hidden.includes(column) && hidden.length >= columns.length - 1
          "
          @click="emit('visibility', column)"
        >
          {{ hidden.includes(column) ? "Show" : "Hide" }}
        </button>
        <button
          class="secondary-button"
          :aria-label="`${pinned.includes(column) ? 'Unpin' : 'Pin'} ${columns[column]!.name}`"
          :disabled="hidden.includes(column) || !canPin(column)"
          :title="
            hidden.includes(column)
              ? 'Show the column before pinning it.'
              : canPin(column)
                ? ''
                : 'Unpin another column to make room for this one.'
          "
          @click="emit('pin', column)"
        >
          {{ pinned.includes(column) ? "Unpin" : "Pin" }}
        </button>
      </li>
    </ul>
    <p v-if="!matches.length" role="status">No matching columns.</p>
  </dialog>
</template>
