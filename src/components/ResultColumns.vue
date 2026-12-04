<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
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
const opened = ref(false);
let opener: HTMLElement | null = null;

const matches = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  const hidden = new Set(props.hidden);
  const pinned = new Set(props.pinned);
  return props.columns.flatMap(({ name, nativeType }, index) => {
    if (term && !name.toLocaleLowerCase().includes(term)) return [];
    const isHidden = hidden.has(index);
    return [
      {
        name,
        nativeType,
        index,
        hidden: isHidden,
        pinned: pinned.has(index),
        canHide: isHidden || hidden.size < props.columns.length - 1,
        canPin: !isHidden && props.canPin(index),
      },
    ];
  });
});

async function open() {
  if (opened.value) return;
  opener = document.activeElement as HTMLElement | null;
  query.value = "";
  opened.value = true;
  await nextTick();
  dialog.value?.showModal();
  input.value?.focus();
}

function close() {
  dialog.value?.close();
  opened.value = false;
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
    <template v-if="opened">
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
        @keydown.enter.prevent="jump(matches[0]?.index)"
      />
      <ul class="palette-list column-picker-list">
        <li v-for="column in matches" :key="column.index">
          <button
            class="column-jump"
            :title="`Go to ${column.name}`"
            @click="jump(column.index)"
          >
            {{ column.name }}<small>{{ column.nativeType }}</small>
          </button>
          <button
            class="secondary-button"
            :aria-label="`${column.hidden ? 'Show' : 'Hide'} ${column.name}`"
            :disabled="!column.canHide"
            @click="emit('visibility', column.index)"
          >
            {{ column.hidden ? "Show" : "Hide" }}
          </button>
          <button
            class="secondary-button"
            :aria-label="`${column.pinned ? 'Unpin' : 'Pin'} ${column.name}`"
            :disabled="!column.canPin"
            :title="
              column.hidden
                ? 'Show the column before pinning it.'
                : column.canPin
                  ? ''
                  : 'Unpin another column to make room for this one.'
            "
            @click="emit('pin', column.index)"
          >
            {{ column.pinned ? "Unpin" : "Pin" }}
          </button>
        </li>
      </ul>
      <p v-if="!matches.length" role="status">No matching columns.</p>
    </template>
  </dialog>
</template>
