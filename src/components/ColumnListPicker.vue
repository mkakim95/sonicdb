<script setup lang="ts">
import { computed } from "vue";
import { columnName, type TableDraft } from "../designer/model";

const props = defineProps<{
  draft: TableDraft;
  modelValue: number[];
  label: string;
}>();
const emit = defineEmits<{ "update:modelValue": [value: number[]] }>();
const available = computed(() =>
  props.draft.columns.filter(
    (column) => !column.dropped && !props.modelValue.includes(column.uid),
  ),
);
function moveUp(index: number) {
  const next = [...props.modelValue];
  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
  emit("update:modelValue", next);
}
function add(event: Event) {
  const select = event.target as HTMLSelectElement;
  if (select.value)
    emit("update:modelValue", [...props.modelValue, Number(select.value)]);
  select.value = "";
}
</script>

<template>
  <div class="column-list" role="group" :aria-label="label">
    <ol>
      <li v-for="(uid, index) in modelValue" :key="uid">
        {{ columnName(draft, uid) }}
        <button
          :disabled="index === 0"
          :aria-label="`Move ${columnName(draft, uid)} up`"
          @click="moveUp(index)"
        >
          ↑
        </button>
        <button
          :aria-label="`Remove ${columnName(draft, uid)} from ${label}`"
          @click="
            emit(
              'update:modelValue',
              modelValue.filter((value) => value !== uid),
            )
          "
        >
          ×
        </button>
      </li>
    </ol>
    <select :aria-label="`Add column to ${label}`" @change="add">
      <option value="">Add column…</option>
      <option v-for="column in available" :key="column.uid" :value="column.uid">
        {{ column.name }}
      </option>
    </select>
  </div>
</template>
