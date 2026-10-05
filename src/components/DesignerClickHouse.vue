<script setup lang="ts">
import { computed } from "vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const creating = computed(() => props.designer.original.value === null);
const options = computed(() => props.designer.draft.value.clickhouse);
const fields = [
  ["orderBy", "ORDER BY"],
  ["partitionBy", "PARTITION BY"],
  ["primaryKey", "PRIMARY KEY"],
  ["sampleBy", "SAMPLE BY"],
  ["ttl", "TTL"],
  ["settings", "SETTINGS"],
] as const;
</script>

<template>
  <div v-if="creating" class="designer-engine">
    <label
      >Engine
      <input
        v-model="options.engine"
        list="designer-engines"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
    /></label>
    <datalist id="designer-engines">
      <option value="MergeTree" />
      <option value="ReplacingMergeTree" />
      <option value="SummingMergeTree" />
      <option value="AggregatingMergeTree" />
      <option value="CollapsingMergeTree(sign)" />
      <option value="VersionedCollapsingMergeTree(sign, version)" />
    </datalist>
    <label v-for="[key, label] in fields" :key="key">
      {{ label }}
      <input
        v-model="options[key]"
        :aria-label="label"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
      />
    </label>
  </div>
  <div v-else class="designer-engine">
    <pre aria-label="Engine clause">{{
      designer.original.value?.clickhouse?.engineClause
    }}</pre>
    <p>
      The engine, keys and settings are shown, not changed. Use Open in Console
      for ALTER TABLE … MODIFY.
    </p>
  </div>
</template>
