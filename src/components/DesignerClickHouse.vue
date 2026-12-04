<script setup lang="ts">
import { quoteIdentifier } from "../metadata/tableData";
import { computed, useId } from "vue";
import type { TableDesigner } from "../designer/useTableDesigner";

const props = defineProps<{ designer: TableDesigner }>();
const creating = computed(() => props.designer.original.value === null);
const options = computed(() => props.designer.draft.value.clickhouse);
const id = useId();
const columns = computed(() =>
  props.designer.draft.value.columns.filter((c) => !c.dropped && c.name.trim()),
);
const fields = [
  ["orderBy", "ORDER BY", "(account_id, event_time) or tuple()"],
  ["partitionBy", "PARTITION BY", "toYYYYMM(event_time)"],
  ["primaryKey", "PRIMARY KEY", "account_id"],
  ["sampleBy", "SAMPLE BY", "intHash32(account_id)"],
  ["ttl", "TTL", "event_time + INTERVAL 30 DAY"],
  ["settings", "SETTINGS", "index_granularity = 8192"],
] as const;
</script>

<template>
  <div v-if="creating" class="designer-engine">
    <label
      >Engine
      <input
        v-model="options.engine"
        v-bind="designer.fieldAttrs('clickhouse.engine')"
        placeholder="MergeTree"
        :list="`${id}-engines`"
        spellcheck="false"
        autocapitalize="off"
        autocorrect="off"
    /></label>
    <datalist :id="`${id}-engines`">
      <option value="MergeTree" />
      <option value="ReplacingMergeTree" />
      <option value="SummingMergeTree" />
      <option value="AggregatingMergeTree" />
      <option value="CollapsingMergeTree(sign)" />
      <option value="VersionedCollapsingMergeTree(sign, version)" />
    </datalist>
    <datalist :id="`${id}-columns`">
      <option
        v-for="column in columns"
        :key="column.uid"
        :value="quoteIdentifier('clickhouse', column.name)"
        :label="column.name"
      />
    </datalist>
    <label v-for="[key, label, placeholder] in fields" :key="key">
      {{ label }}
      <input
        v-model="options[key]"
        v-bind="designer.fieldAttrs(`clickhouse.${key}`)"
        :list="key === 'settings' ? undefined : `${id}-columns`"
        :placeholder="placeholder"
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
      The engine, keys and settings are read-only here. To change a supported
      setting manually, close the designer, right-click its database and choose
      New Query Console.
    </p>
  </div>
</template>
