<script setup lang="ts">
import { computed, nextTick, onMounted, useTemplateRef } from "vue";
import DesignerMoveButtons from "./DesignerMoveButtons.vue";
import { suggestedIndexName } from "../designer/indexes";
import {
  addIndex,
  moveAdjacent,
  removeItem,
  restoreItem,
  columnName,
  type IndexDraft,
} from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
const props = defineProps<{
  designer: TableDesigner;
  onlyUid?: number | null;
}>();
const root = useTemplateRef<HTMLElement>("root");
const indexes = computed(() =>
  props.onlyUid === undefined
    ? draft.value.indexes
    : draft.value.indexes.filter((i) => i.uid === props.onlyUid),
);
async function focusIndex(uid: number) {
  await nextTick();
  const input = root.value?.querySelector<HTMLInputElement>(
    `[data-index-name="${uid}"]`,
  );
  input?.scrollIntoView({ block: "nearest" });
  input?.focus();
  input?.select();
}
function appendIndex() {
  const name = suggestedIndexName(draft.value, props.designer.original.value);
  const index = addIndex(draft.value);
  index.name = name;
  void focusIndex(index.uid);
}
onMounted(() => {
  if (props.onlyUid != null) void focusIndex(props.onlyUid);
});
function singleKey(index: IndexDraft) {
  return ["hash", "spgist"].includes(index.method);
}
function changeMethod(index: IndexDraft) {
  if (index.method !== "btree") {
    index.unique = false;
    for (const part of index.parts) {
      delete part.order;
      delete part.nulls;
    }
  }
}
function addInclude(index: IndexDraft, event: Event) {
  const select = event.target as HTMLSelectElement;
  if (select.value) index.include.push(Number(select.value));
  select.value = "";
}
const draft = computed(() => props.designer.draft.value);
function addPart(index: IndexDraft, event: Event) {
  const select = event.target as HTMLSelectElement;
  if (select.value) index.parts.push({ column: Number(select.value) });
  select.value = "";
}
</script>
<template>
  <div
    ref="root"
    class="designer-indexes"
    tabindex="-1"
    v-bind="designer.fieldAttrs('indexes')"
  >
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
    <button v-if="onlyUid === undefined" @click="appendIndex">Add index</button>
    <fieldset
      v-for="index in indexes"
      :key="index.uid"
      :class="{ dropped: index.dropped }"
      :disabled="designer.busy.value"
    >
      <legend>{{ index.name || "New index" }}</legend>
      <label
        >Index name
        <input
          v-model="index.name"
          v-bind="designer.fieldAttrs(`indexes.${index.uid}.name`)"
          :data-index-name="index.uid"
          aria-label="Index name"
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
          <input
            v-model="index.parts[0].expression"
            v-bind="
              designer.fieldAttrs(`indexes.${index.uid}.parts.0.expression`)
            "
            spellcheck="false"
        /></label>
        <label
          >Index type
          <input
            v-model="index.method"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.method`)"
            list="designer-index-types"
            spellcheck="false"
        /></label>
        <label
          >Granularity
          <input
            v-model.number="index.granularity"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.granularity`)"
            type="number"
            min="1"
        /></label>
        <label v-if="designer.original.value"
          ><input
            v-model="index.materialize"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.materialize`)"
            type="checkbox"
          />Build for existing data</label
        >
      </template>
      <template v-else-if="index.editable && !index.dropped">
        <label
          ><input
            v-model="index.unique"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.unique`)"
            :disabled="index.method !== 'btree'"
            type="checkbox"
          />Unique</label
        >
        <p v-if="index.method !== 'btree'" class="designer-hint">
          Unique indexes require btree.
        </p>
        <label
          >Method
          <select
            v-model="index.method"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.method`)"
            aria-label="Method"
            @change="changeMethod(index)"
          >
            <option
              v-for="method in [
                'btree',
                'hash',
                'gist',
                'gin',
                'spgist',
                'brin',
              ]"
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
              v-bind="
                designer.fieldAttrs(
                  `indexes.${index.uid}.parts.${position}.expression`,
                )
              "
              :aria-label="`Index expression ${position + 1}`"
              spellcheck="false"
            />
            <template v-if="index.method === 'btree'">
              <label
                >Order
                <select
                  v-model="part.order"
                  v-bind="
                    designer.fieldAttrs(
                      `indexes.${index.uid}.parts.${position}.order`,
                    )
                  "
                  :aria-label="`Key order ${position + 1}`"
                >
                  <option :value="undefined">Default (ASC)</option>
                  <option>ASC</option>
                  <option>DESC</option>
                </select></label
              >
              <label
                >Nulls
                <select
                  v-model="part.nulls"
                  v-bind="
                    designer.fieldAttrs(
                      `indexes.${index.uid}.parts.${position}.nulls`,
                    )
                  "
                  :aria-label="`Key nulls ${position + 1}`"
                >
                  <option :value="undefined">Default</option>
                  <option>FIRST</option>
                  <option>LAST</option>
                </select></label
              >
            </template>
            <label
              >Operator class
              <input
                v-model="part.operatorClass"
                v-bind="
                  designer.fieldAttrs(
                    `indexes.${index.uid}.parts.${position}.operatorClass`,
                  )
                "
                :aria-label="`Operator class ${position + 1}`"
                placeholder="Default"
                spellcheck="false"
            /></label>
            <DesignerMoveButtons
              :index="position"
              :length="index.parts.length"
              label="index part"
              @move="moveAdjacent(index.parts, position, $event)"
            />
            <button
              v-bind="
                designer.fieldAttrs(
                  `indexes.${index.uid}.parts.${position}.column`,
                )
              "
              aria-label="Remove index part"
              @click="index.parts.splice(position, 1)"
            >
              ×
            </button>
          </li>
        </ol>
        <select
          :disabled="singleKey(index) && index.parts.length > 0"
          v-bind="designer.fieldAttrs(`indexes.${index.uid}.parts`)"
          aria-label="Add column to index"
          @change="addPart(index, $event)"
        >
          <option value="">Add column…</option>
          <option
            v-for="column in draft.columns.filter((c) => !c.dropped)"
            :key="column.uid"
            :value="column.uid"
          >
            {{ column.name }}
          </option>
        </select>
        <button
          :disabled="singleKey(index) && index.parts.length > 0"
          @click="index.parts.push({ expression: '' })"
        >
          Add expression part
        </button>
        <p v-if="singleKey(index)" class="designer-hint">
          This method supports one key column or expression.
        </p>
        <label
          >Include columns
          <select
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.include`)"
            aria-label="Add INCLUDE column"
            :disabled="!['btree', 'gist', 'spgist'].includes(index.method)"
            @change="addInclude(index, $event)"
          >
            <option value="">Add included column…</option>
            <option
              v-for="column in draft.columns.filter(
                (c) =>
                  !c.dropped &&
                  !index.include.includes(c.uid) &&
                  !index.parts.some((p) => 'column' in p && p.column === c.uid),
              )"
              :key="column.uid"
              :value="column.uid"
            >
              {{ column.name }}
            </option>
          </select>
        </label>
        <ul v-if="index.include.length" aria-label="Included columns">
          <li v-for="(id, at) in index.include" :key="id">
            {{ columnName(draft, id) }}
            <button
              v-bind="designer.fieldAttrs(`indexes.${index.uid}.include.${at}`)"
              :aria-label="`Remove included column ${columnName(draft, id)}`"
              @click="index.include.splice(at, 1)"
            >
              ×
            </button>
          </li>
        </ul>
        <label v-if="designer.original.value && index.original === null"
          ><input
            v-model="index.concurrently"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.concurrently`)"
            type="checkbox"
            :disabled="!!designer.original.value.partitionKey"
          />Concurrently</label
        >
        <p v-if="designer.original.value?.partitionKey" class="designer-hint">
          Concurrent builds are unavailable for partitioned parent tables.
        </p>
        <label
          >Predicate
          <input
            v-model="index.predicate"
            v-bind="designer.fieldAttrs(`indexes.${index.uid}.predicate`)"
            spellcheck="false"
        /></label>
      </template>
      <pre v-if="!index.editable">{{ index.definition }}</pre>
      <button
        v-if="index.dropped"
        @click="restoreItem(draft, 'indexes', index.uid)"
      >
        Restore
      </button>
      <button
        v-else-if="onlyUid === undefined"
        @click="removeItem(draft, 'indexes', index.uid)"
      >
        Drop
      </button>
    </fieldset>
  </div>
</template>
