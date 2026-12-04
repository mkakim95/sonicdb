<script setup lang="ts">
import type { ColumnDraft } from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
defineProps<{ column: ColumnDraft; designer: TableDesigner }>();
</script>
<template>
  <label
    >Default kind
    <select
      v-model="column.defaultKind"
      v-bind="designer.fieldAttrs(`columns.${column.uid}.defaultKind`)"
    >
      <option>DEFAULT</option>
      <option>MATERIALIZED</option>
      <option>ALIAS</option>
      <option>EPHEMERAL</option>
    </select>
  </label>
</template>
