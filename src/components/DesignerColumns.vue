<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
import {
  addColumn,
  isPrimaryColumn,
  canMoveColumn,
  moveColumn,
  removeColumn,
  restoreColumn,
  setPrimaryColumn,
  type ColumnDraft,
} from "../designer/model";
import ColumnEditOptions from "./ColumnEditOptions.vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
const pg = computed(() => draft.value.engine === "postgresql");
/** Only a new table edits its primary key from the grid; Modify Table uses the Keys tab. */
const creating = computed(() => draft.value.originalName === null);
const selected = ref<number | null>(null);
const columnsTable = useTemplateRef<HTMLTableElement>("columnsTable");
const current = computed(
  () =>
    draft.value.columns.find((column) => column.uid === selected.value) ?? null,
);
function selectColumn(uid: number) {
  selected.value = uid;
}
defineExpose({ selectColumn });
function configured(column: ColumnDraft) {
  return !!(
    column.identity ||
    column.generated ||
    column.collation ||
    column.using ||
    column.codec ||
    column.materialize ||
    (column.defaultKind && column.defaultKind !== "DEFAULT")
  );
}
async function showOptions(column: ColumnDraft) {
  selectColumn(column.uid);
  await nextTick();
  options.value?.focusOptions();
}
const options =
  useTemplateRef<InstanceType<typeof ColumnEditOptions>>("options");
const typeChanged = (column: ColumnDraft) => {
  const before = props.designer.original.value?.columns.find(
    (item) => item.name === column.original,
  );
  return !!before && before.dataType !== column.dataType.trim();
};
/** Why a column takes no default, shown in its empty Default cell. */
const defaultPlaceholder = (column: ColumnDraft) =>
  column.identity
    ? "Identity (auto-increment)"
    : column.generated
      ? "Generated column"
      : undefined;
/** Existing PostgreSQL columns never move; their arrows are hidden, not just disabled. */
const unmovable = (column: ColumnDraft) =>
  !canMoveColumn(draft.value, column.uid, -1) &&
  !canMoveColumn(draft.value, column.uid, 1);
const notNullReason = (column: ColumnDraft) =>
  column.identity
    ? "Identity columns are always NOT NULL."
    : isPrimaryColumn(draft.value, column)
      ? "Primary key columns are always NOT NULL."
      : undefined;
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
/** Enter in the last column's name starts the next column. */
function nameKeydown(event: KeyboardEvent, index: number) {
  if (event.isComposing || index !== draft.value.columns.length - 1) return;
  event.preventDefault();
  void add();
}
/** Keeps keyboard focus on the row's buttons after its row moves or changes. */
async function refocus(uid: number, action: string) {
  await nextTick();
  const row = columnsTable.value?.querySelector(`[data-column-uid="${uid}"]`);
  const target =
    row?.querySelector<HTMLElement>(`[data-action="${action}"]:enabled`) ??
    row?.querySelector<HTMLElement>("[data-action]:enabled");
  target?.focus();
}
function move(column: ColumnDraft, delta: -1 | 1) {
  moveColumn(draft.value, column.uid, delta);
  void refocus(column.uid, delta < 0 ? "up" : "down");
}
async function remove(column: ColumnDraft, index: number) {
  removeColumn(draft.value, column.uid);
  if (column.dropped) return refocus(column.uid, "restore");
  if (selected.value === column.uid) selected.value = null;
  const next =
    draft.value.columns[Math.min(index, draft.value.columns.length - 1)];
  if (next) return refocus(next.uid, "remove");
  await nextTick();
  columnsTable.value?.parentElement
    ?.querySelector<HTMLElement>('[data-action="add-column"]')
    ?.focus();
}
function restore(column: ColumnDraft) {
  restoreColumn(draft.value, column.uid);
  void refocus(column.uid, "remove");
}
</script>

<template>
  <p v-if="!pg" class="designer-hint">
    Use Nullable(T) to allow NULL. Open the Engine tab to review the sorting key
    and primary key.
  </p>
  <table ref="columnsTable" aria-label="Columns" class="designer-grid">
    <thead>
      <tr>
        <th class="designer-col-name">Name</th>
        <th class="designer-col-type">Type</th>
        <th v-if="pg" class="designer-col-flag" title="Primary key">PK</th>
        <th v-if="pg" class="designer-col-flag">Not null</th>
        <th>Default</th>
        <th>Comment</th>
        <th class="designer-col-tools"><span class="sr-only">Actions</span></th>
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
            v-bind="designer.fieldAttrs(`columns.${column.uid}.name`)"
            placeholder="column_name"
            :disabled="column.dropped || !!column.locked"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
            @keydown.enter="nameKeydown($event, index)"
          />
        </td>
        <td>
          <input
            v-model="column.dataType"
            :aria-label="`Column ${index + 1} type`"
            v-bind="designer.fieldAttrs(`columns.${column.uid}.dataType`)"
            list="designer-types"
            :disabled="column.dropped || !!column.locked"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
          />
          <button
            v-if="typeChanged(column)"
            class="designer-link"
            :aria-label="`Conversion options for ${column.name}`"
            @click="conversion(column)"
          >
            Conversion options…
          </button>
        </td>
        <td v-if="pg" class="designer-col-flag">
          <input
            type="checkbox"
            :checked="isPrimaryColumn(draft, column)"
            :aria-label="`Column ${index + 1} primary key`"
            :title="
              creating
                ? 'Primary key'
                : 'Change the primary key on the Keys tab.'
            "
            :disabled="!creating || column.dropped"
            @change="
              setPrimaryColumn(
                draft,
                column,
                ($event.target as HTMLInputElement).checked,
              )
            "
          />
        </td>
        <td v-if="pg" class="designer-col-flag">
          <input
            v-model="column.notNull"
            type="checkbox"
            :aria-label="`Column ${index + 1} not null`"
            v-bind="designer.fieldAttrs(`columns.${column.uid}.notNull`)"
            :title="notNullReason(column)"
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
            v-bind="
              designer.fieldAttrs(`columns.${column.uid}.defaultExpression`)
            "
            :placeholder="defaultPlaceholder(column)"
            :title="defaultPlaceholder(column)"
            :disabled="
              column.dropped || !!column.identity || !!column.generated
            "
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
          />
        </td>
        <td>
          <input
            v-model="column.comment"
            :aria-label="`Column ${index + 1} comment`"
            v-bind="designer.fieldAttrs(`columns.${column.uid}.comment`)"
            :disabled="column.dropped"
          />
        </td>
        <td class="designer-col-tools designer-row-tools">
          <button
            v-if="!column.dropped"
            class="designer-icon"
            :aria-label="`More options for column ${index + 1}${configured(column) ? ', configured' : ''}`"
            :title="
              configured(column)
                ? 'Column options configured'
                : 'More column options'
            "
            @click="showOptions(column)"
          >
            <span
              v-if="configured(column)"
              class="designer-option-dot"
              aria-hidden="true"
              >●</span
            >
            ›
          </button>
          <button
            class="designer-icon"
            :class="{ 'designer-idle': unmovable(column) }"
            data-action="up"
            :aria-label="`Move column ${index + 1} up`"
            title="Move up"
            :disabled="!canMoveColumn(draft, column.uid, -1)"
            @click="move(column, -1)"
          >
            ↑
          </button>
          <button
            class="designer-icon"
            :class="{ 'designer-idle': unmovable(column) }"
            data-action="down"
            :aria-label="`Move column ${index + 1} down`"
            title="Move down"
            :disabled="!canMoveColumn(draft, column.uid, 1)"
            @click="move(column, 1)"
          >
            ↓
          </button>
          <button
            v-if="column.dropped"
            class="designer-restore"
            data-action="restore"
            :aria-label="`Restore column ${index + 1}`"
            @click="restore(column)"
          >
            Restore
          </button>
          <button
            v-else
            class="designer-icon designer-remove"
            data-action="remove"
            :aria-label="`Remove column ${index + 1}`"
            title="Remove column"
            :disabled="!!column.locked"
            @click="remove(column, index)"
          >
            ×
          </button>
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
    <button
      data-action="add-column"
      v-bind="designer.fieldAttrs('columns')"
      @click="add"
    >
      <span aria-hidden="true">+</span> Add column
    </button>
    <span class="designer-hint"
      >Press Enter in the last name to add another.</span
    >
  </div>
  <template v-if="current && !current.dropped">
    <h3 class="designer-subheading">
      More options for
      {{ current.name.trim() ? `“${current.name.trim()}”` : "the new column" }}
    </h3>
    <ColumnEditOptions ref="options" :designer="designer" :column="current" />
  </template>
</template>
