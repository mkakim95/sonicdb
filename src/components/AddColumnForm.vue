<script setup lang="ts">
import ColumnDefaultKind from "./ColumnDefaultKind.vue";
import { computed, onMounted, useId, useTemplateRef } from "vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
const column = computed(() =>
  draft.value.columns.find((item) => item.original === null),
);
const pg = computed(() => draft.value.engine === "postgresql");
const existing = computed(() =>
  draft.value.columns.filter((item) => item.original !== null),
);
const nameInput = useTemplateRef<HTMLInputElement>("nameInput");
const id = useId();

const position = computed({
  get: () => draft.value.columns.findIndex((item) => item === column.value),
  set: (at: number) => {
    const current = column.value;
    if (!current) return;
    const columns = existing.value.slice();
    columns.splice(at, 0, current);
    draft.value.columns = columns;
  },
});
onMounted(() => nameInput.value?.focus());
</script>

<template>
  <fieldset
    v-if="column"
    class="add-column-fields"
    aria-label="New column"
    :disabled="designer.busy.value"
  >
    <label>
      Name
      <input
        ref="nameInput"
        v-model="column.name"
        v-bind="designer.fieldAttrs(`columns.${column.uid}.name`)"
        aria-label="Column name"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
      />
    </label>
    <label>
      Type
      <input
        v-model="column.dataType"
        v-bind="designer.fieldAttrs(`columns.${column.uid}.dataType`)"
        aria-label="Column type"
        :list="`${id}-types`"
        :aria-describedby="!pg ? `${id}-type-help` : undefined"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
      />
    </label>
    <datalist :id="`${id}-types`">
      <option
        v-for="type in designer.typeNames.value"
        :key="type"
        :value="type"
      />
    </datalist>
    <label v-if="pg" class="add-column-null">
      <input
        v-model="column.notNull"
        v-bind="designer.fieldAttrs(`columns.${column.uid}.notNull`)"
        type="checkbox"
      />
      Not null
    </label>
    <p v-else :id="`${id}-type-help`" class="add-column-help">
      Use Nullable(T) to allow NULL, for example Nullable(String).
    </p>
    <ColumnDefaultKind v-if="!pg" :column="column" :designer="designer" />
    <label :class="{ 'add-column-wide': pg }">
      Default expression
      <input
        v-model="column.defaultExpression"
        v-bind="designer.fieldAttrs(`columns.${column.uid}.defaultExpression`)"
        :aria-describedby="`${id}-default-help`"
        placeholder="e.g. 0, 'pending', now()"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
      />
    </label>
    <p :id="`${id}-default-help`" class="add-column-help">
      Enter a SQL expression; wrap text in single quotes. Leave blank for no
      expression.
    </p>
    <label class="add-column-wide">
      Comment
      <input
        v-model="column.comment"
        v-bind="designer.fieldAttrs(`columns.${column.uid}.comment`)"
        aria-label="Column comment"
      />
    </label>
    <label v-if="!pg" class="add-column-wide">
      Position
      <select v-model="position">
        <option :value="0">First</option>
        <option
          v-for="(item, index) in existing"
          :key="item.uid"
          :value="index + 1"
        >
          After {{ item.name }}
        </option>
      </select>
    </label>
  </fieldset>
</template>
