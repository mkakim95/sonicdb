<script setup lang="ts">
import { computed } from "vue";
import {
  addIndex,
  removeItem,
  restoreItem,
  columnName,
  type IndexDraft,
} from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
const props = defineProps<{ designer: TableDesigner }>();
const draft = computed(() => props.designer.draft.value);
function addPart(index: IndexDraft, event: Event) {
  const select = event.target as HTMLSelectElement;
  if (select.value) index.parts.push({ column: Number(select.value) });
  select.value = "";
}
function move(index: IndexDraft, position: number) {
  [index.parts[position - 1], index.parts[position]] = [
    index.parts[position]!,
    index.parts[position - 1]!,
  ];
}
</script>
<template>
  <datalist id="designer-index-types">
    <option
      v-for="method in [
        'minmax',
        'set(100)',
        'bloom_filter',
        'ngrambf_v1(3, 256, 2, 0)',
        'tokenbf_v1(512, 3, 0)',
      ]"
      :key="method"
      :value="method"
    />
  </datalist>
  <button @click="addIndex(draft)">Add index</button>
  <fieldset
    v-for="index in draft.indexes"
    :key="index.uid"
    :class="{ dropped: index.dropped }"
  >
    <legend>Index</legend>
    <label
      >Index name
      <input
        v-model="index.name"
        :disabled="
          index.dropped ||
          (draft.engine === 'clickhouse' && index.original !== null)
        "
    /></label>
    <template
      v-if="index.editable && !index.dropped && draft.engine === 'clickhouse'"
    >
      <label v-if="index.parts[0] && 'expression' in index.parts[0]"
        >Index expression
        <input v-model="index.parts[0].expression" spellcheck="false"
      /></label>
      <label
        >Index type
        <input
          v-model="index.method"
          list="designer-index-types"
          spellcheck="false"
      /></label>
      <label
        >Granularity
        <input v-model.number="index.granularity" type="number" min="1"
      /></label>
      <label v-if="index.original === null && designer.original.value"
        ><input v-model="index.materialize" type="checkbox" />Build for existing
        data</label
      >
    </template>
    <template v-else-if="index.editable && !index.dropped">
      <label><input v-model="index.unique" type="checkbox" />Unique</label>
      <label
        >Method
        <select v-model="index.method">
          <option
            v-for="method in ['btree', 'hash', 'gist', 'gin', 'spgist', 'brin']"
            :key="method"
          >
            {{ method }}
          </option>
        </select></label
      >
      <ol>
        <li v-for="(part, position) in index.parts" :key="position">
          <span v-if="'column' in part">{{
            columnName(draft, part.column)
          }}</span>
          <input
            v-else
            v-model="part.expression"
            :aria-label="`Index expression ${position + 1}`"
            spellcheck="false"
          />
          <button
            :disabled="position === 0"
            aria-label="Move index part up"
            @click="move(index, position)"
          >
            ↑
          </button>
          <button
            aria-label="Remove index part"
            @click="index.parts.splice(position, 1)"
          >
            ×
          </button>
        </li>
      </ol>
      <select aria-label="Add column to index" @change="addPart(index, $event)">
        <option value="">Add column…</option>
        <option
          v-for="column in draft.columns.filter((c) => !c.dropped)"
          :key="column.uid"
          :value="column.uid"
        >
          {{ column.name }}
        </option>
      </select>
      <button @click="index.parts.push({ expression: '' })">
        Add expression part
      </button>
      <label
        >Predicate <input v-model="index.predicate" spellcheck="false"
      /></label>
    </template>
    <pre v-if="!index.editable">{{ index.definition }}</pre>
    <button
      v-if="index.dropped"
      @click="restoreItem(draft, 'indexes', index.uid)"
    >
      Restore
    </button>
    <button v-else @click="removeItem(draft, 'indexes', index.uid)">
      Drop
    </button>
  </fieldset>
</template>
