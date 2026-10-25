<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
import {
  addColumn,
  isPrimaryColumn,
  canMoveColumn,
  moveColumn,
  removeColumn,
  restoreColumn,
  type ColumnDraft,
} from "../designer/model";
import ColumnEditOptions from "./ColumnEditOptions.vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
const pg = computed(() => draft.value.engine === "postgresql");
const selected = ref<number | null>(null);
const columnsTable = useTemplateRef<HTMLTableElement>("columnsTable");
const current = computed(
  () =>
    draft.value.columns.find((column) => column.uid === selected.value) ?? null,
);
const invalid = (column: ColumnDraft, key: string) =>
  props.designer.problems.value.some(
    (problem) => problem.field === `columns.${column.uid}.${key}`,
  );
const options =
  useTemplateRef<InstanceType<typeof ColumnEditOptions>>("options");
const typeChanged = (column: ColumnDraft) => {
  const before = props.designer.original.value?.columns.find(
    (item) => item.name === column.original,
  );
  return !!before && before.dataType !== column.dataType.trim();
};
async function conversion(column: ColumnDraft) {
  selected.value = column.uid;
  await nextTick();
  options.value?.focusConversion();
}
async function add() {
  const anchor = draft.value.columns.findIndex(
    (item) => item.uid === selected.value,
  );
  const column = addColumn(draft.value);
  if (anchor >= 0)
    while (
      draft.value.columns.indexOf(column) > anchor + 1 &&
      canMoveColumn(draft.value, column.uid, -1)
    )
      moveColumn(draft.value, column.uid, -1);
  selected.value = column.uid;
  await nextTick();
  columnsTable.value
    ?.querySelector<HTMLInputElement>(`[data-column-uid="${column.uid}"] input`)
    ?.focus();
}
</script>

<template>
  <table ref="columnsTable" aria-label="Columns" class="designer-grid">
    <thead>
      <tr>
        <th>Name</th>
        <th>Type</th>
        <th v-if="pg">Not null</th>
        <th>Default</th>
        <th>Comment</th>
      </tr>
    </thead>
    <tbody>
      <tr
        v-for="(column, index) in draft.columns"
        :key="column.uid"
        :data-column-uid="column.uid"
        :class="{ dropped: column.dropped, selected: column.uid === selected }"
        :title="column.locked ?? undefined"
        @focusin="selected = column.uid"
        @click="selected = column.uid"
      >
        <td>
          <input
            v-model="column.name"
            :aria-label="`Column ${index + 1} name`"
            :disabled="column.dropped || !!column.locked"
            :aria-invalid="invalid(column, 'name')"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
          />
        </td>
        <td>
          <input
            v-model="column.dataType"
            :aria-label="`Column ${index + 1} type`"
            list="designer-types"
            :disabled="column.dropped || !!column.locked"
            :aria-invalid="invalid(column, 'dataType')"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
          />
          <button
            v-if="typeChanged(column)"
            :aria-label="`Conversion options for ${column.name}`"
            @click="conversion(column)"
          >
            Conversion options…
          </button>
        </td>
        <td v-if="pg">
          <input
            v-model="column.notNull"
            type="checkbox"
            :aria-label="`Column ${index + 1} not null`"
            :disabled="
              column.dropped ||
              !!column.identity ||
              isPrimaryColumn(draft, column)
            "
          />
        </td>
        <td>
          <input
            v-model="column.defaultExpression"
            :aria-label="`Column ${index + 1} default`"
            :disabled="
              column.dropped || !!column.identity || !!column.generated
            "
            :aria-invalid="invalid(column, 'defaultExpression')"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
          />
        </td>
        <td>
          <input
            v-model="column.comment"
            :aria-label="`Column ${index + 1} comment`"
            :disabled="column.dropped"
          />
        </td>
      </tr>
    </tbody>
  </table>
  <datalist id="designer-types">
    <option
      v-for="name in designer.typeNames.value"
      :key="name"
      :value="name"
    />
  </datalist>
  <div class="designer-row-actions">
    <button @click="add">Add column</button>
    <button v-if="current?.dropped" @click="restoreColumn(draft, current.uid)">
      Restore column
    </button>
    <button
      v-else
      :disabled="!current || !!current.locked"
      @click="current && removeColumn(draft, current.uid)"
    >
      Remove column
    </button>
    <button
      :disabled="!current || !canMoveColumn(draft, current.uid, -1)"
      @click="current && moveColumn(draft, current.uid, -1)"
    >
      Move column up
    </button>
    <button
      :disabled="!current || !canMoveColumn(draft, current.uid, 1)"
      @click="current && moveColumn(draft, current.uid, 1)"
    >
      Move column down
    </button>
  </div>
  <ColumnEditOptions
    ref="options"
    v-if="current && !current.dropped"
    :designer="designer"
    :column="current"
  />
</template>
