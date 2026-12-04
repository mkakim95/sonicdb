<script setup lang="ts">
import { computed } from "vue";
import {
  blockingDependencies,
  columnDependencies,
  dependencyItem,
} from "../designer/dependencies";
import {
  removeColumn,
  restoreColumn,
  removeItem,
  type ItemList,
} from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
const columns = computed(() => draft.value.columns.filter((c) => c.dropped));
const objects = computed(() => [
  ...new Set(
    columns.value.flatMap((c) =>
      columnDependencies(draft.value, c)
        .filter((d) => d.automatic)
        .map((d) => d.description),
    ),
  ),
]);
const blockers = computed(() =>
  columns.value.flatMap((c) =>
    blockingDependencies(draft.value, c).map((dep) => ({
      column: c,
      dep,
      item: dependencyItem(draft.value, dep),
    })),
  ),
);
</script>
<template>
  <section
    v-if="columns.length"
    class="column-drop-impact"
    aria-label="Column removal plan"
  >
    <p class="designer-warnings">
      Dropping a column permanently deletes its stored values. Review all
      affected objects before executing.
    </p>
    <h3>Objects to remove</h3>
    <ul aria-label="Objects to remove">
      <li v-for="column in columns" :key="column.uid">
        Column {{ column.original }} ({{ column.dataType }})
        <button
          :disabled="designer.busy.value"
          v-bind="designer.fieldAttrs(`columns.${column.uid}`)"
          @click="restoreColumn(draft, column.uid)"
        >
          Restore column {{ column.original }}
        </button>
      </li>
      <li v-for="description in objects" :key="description">
        {{ description }}
      </li>
    </ul>
    <template v-if="blockers.length">
      <h3>Blocking dependencies</h3>
      <ul aria-label="Blocking dependencies">
        <li
          v-for="{ column, dep, item } in blockers"
          :key="column.uid + dep.kind + dep.name"
        >
          {{ dep.description }} depends on {{ column.original }}.
          <button
            v-if="dep.kind === 'columns' && item"
            :disabled="
              designer.busy.value || !!('locked' in item && item.locked)
            "
            @click="removeColumn(draft, item.uid)"
          >
            Drop dependent column {{ dep.name }}
          </button>
          <button
            v-else-if="
              item &&
              [
                'keys',
                'foreignKeys',
                'checks',
                'indexes',
                'constraints',
              ].includes(dep.kind)
            "
            :disabled="designer.busy.value"
            @click="removeItem(draft, dep.kind as ItemList, item.uid)"
          >
            Drop dependent object {{ dep.name }}
          </button>
          <span v-else
            >Resolve this dependency before dropping the column. CASCADE is
            never added automatically.</span
          >
        </li>
      </ul>
    </template>
  </section>
</template>
