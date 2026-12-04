<script setup lang="ts">
import ColumnDefaultKind from "./ColumnDefaultKind.vue";
import { computed, onMounted, useId, useTemplateRef } from "vue";
import { draftFromStructure, isPrimaryColumn } from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
import ColumnEditOptions from "./ColumnEditOptions.vue";
const props = defineProps<{ designer: TableDesigner; name: string }>();
const draft = computed(() => props.designer.draft.value);
const column = computed(() =>
  draft.value.columns.find((c) => c.original === props.name),
);
const original = computed(() =>
  props.designer.original.value
    ? draftFromStructure(props.designer.original.value).columns.find(
        (c) => c.original === props.name,
      )
    : undefined,
);
const pg = computed(() => draft.value.engine === "postgresql");
const id = useId();
const nameInput = useTemplateRef<HTMLInputElement>("nameInput");
const fields = {
  name: "Name",
  dataType: "Type",
  notNull: "Not null",
  defaultExpression: "Default expression",
  comment: "Comment",
  identity: "Identity",
  identityStart: "Identity start",
  generated: "Generated expression",
  collation: "Collation",
  using: "USING expression",
  defaultKind: "Default kind",
  codec: "Codec",
  materialize: "Materialize existing values",
} as const;
type Field = keyof typeof fields;
const changes = computed(() =>
  (Object.keys(fields) as Field[]).filter(
    (key) => column.value?.[key] !== original.value?.[key],
  ),
);
const display = (value: unknown) =>
  value === true
    ? "Yes"
    : value === false
      ? "No"
      : value === null || value === ""
        ? "None"
        : String(value);
function reset<K extends Field>(key: K) {
  if (!column.value || !original.value) return;
  column.value[key] = original.value[key];
}

onMounted(() => nameInput.value?.focus());
</script>

<template>
  <fieldset
    v-if="column"
    class="edit-column-fields"
    aria-label="Edit column"
    :disabled="designer.busy.value"
  >
    <p v-if="column.locked" class="designer-fixed">{{ column.locked }}</p>
    <div class="add-column-fields">
      <label
        >Name
        <input
          ref="nameInput"
          v-model="column.name"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.name`)"
          aria-label="Column name"
          :disabled="!!column.locked"
          spellcheck="false"
      /></label>
      <label
        >Type
        <input
          v-model="column.dataType"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.dataType`)"
          aria-label="Column type"
          :list="`${id}-types`"
          :disabled="!!column.locked"
          spellcheck="false"
      /></label>
      <datalist :id="`${id}-types`">
        <option
          v-for="type in designer.typeNames.value"
          :key="type"
          :value="type"
        />
      </datalist>
      <label v-if="pg" class="add-column-null"
        ><input
          v-model="column.notNull"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.notNull`)"
          type="checkbox"
          :disabled="!!column.identity || isPrimaryColumn(draft, column)"
        />
        Not null</label
      >
      <p v-else class="add-column-help">
        Use Nullable(T) to allow NULL, for example Nullable(String).
      </p>
      <ColumnDefaultKind v-if="!pg" :column="column" :designer="designer" />
      <label :class="{ 'add-column-wide': pg }"
        >Default expression
        <input
          v-model="column.defaultExpression"
          v-bind="
            designer.fieldAttrs(`columns.${column.uid}.defaultExpression`)
          "
          :disabled="!!column.identity || !!column.generated"
          placeholder="e.g. 0, 'pending', now()"
          spellcheck="false"
      /></label>
      <p class="add-column-help">
        Enter a SQL expression; wrap text in single quotes. Leave blank to
        remove the expression.
      </p>
      <label class="add-column-wide"
        >Comment
        <input
          v-model="column.comment"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.comment`)"
          aria-label="Column comment"
      /></label>
    </div>
    <ColumnEditOptions
      hide-default-kind
      :designer="designer"
      :column="column"
    />
    <table
      v-if="changes.length"
      class="column-changes"
      aria-label="Column changes"
    >
      <thead>
        <tr>
          <th>Field</th>
          <th>Before</th>
          <th>After</th>
          <th>Reset</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="key in changes" :key="key">
          <th>{{ fields[key] }}</th>
          <td>{{ display(original?.[key]) }}</td>
          <td>{{ display(column[key]) }}</td>
          <td>
            <button :aria-label="`Reset ${fields[key]}`" @click="reset(key)">
              Reset
            </button>
          </td>
        </tr>
      </tbody>
    </table>
  </fieldset>
</template>
