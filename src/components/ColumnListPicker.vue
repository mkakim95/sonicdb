<script setup lang="ts">
import { computed } from "vue";
import DesignerMoveButtons from "./DesignerMoveButtons.vue";
import { moveAdjacent, columnName, type TableDraft } from "../designer/model";

defineOptions({ inheritAttrs: false });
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
function move(index: number, delta: -1 | 1) {
  const next = [...props.modelValue];
  moveAdjacent(next, index, delta);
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
        <DesignerMoveButtons
          :index="index"
          :length="modelValue.length"
          :label="columnName(draft, uid)"
          @move="move(index, $event)"
        />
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
    <select
      v-bind="$attrs"
      :aria-label="`Add column to ${label}`"
      @change="add"
    >
      <option value="">Add column…</option>
      <option v-for="column in available" :key="column.uid" :value="column.uid">
        {{ column.name }}
      </option>
    </select>
  </div>
</template>
