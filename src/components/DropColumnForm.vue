<script setup lang="ts">
import { computed } from "vue";
import type { TableDesigner } from "../designer/useTableDesigner";
import { removeColumn } from "../designer/model";
const props = defineProps<{ designer: TableDesigner; name: string }>();
const column = computed(() =>
  props.designer.draft.value.columns.find((c) => c.original === props.name),
);
</script>
<template>
  <fieldset
    class="edit-column-fields"
    aria-label="Drop column"
    :disabled="designer.busy.value"
  >
    <p>
      <strong>{{ name }}</strong
      ><template v-if="column"> · {{ column.dataType }}</template>
    </p>
    <p v-if="column?.locked" role="alert">{{ column.locked }}</p>
    <button
      v-if="column && !column.dropped"
      :disabled="!!column.locked"
      @click="removeColumn(designer.draft.value, column.uid)"
    >
      Mark column for removal
    </button>
    <p v-if="!column">
      This column is already absent from the refreshed table.
    </p>
  </fieldset>
</template>
