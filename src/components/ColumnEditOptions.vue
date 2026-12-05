<script setup lang="ts">
import ColumnDefaultKind from "./ColumnDefaultKind.vue";
import { computed, useTemplateRef } from "vue";
import type { ColumnDraft } from "../designer/model";
import { isPrimaryColumn } from "../designer/model";
import type { TableDesigner } from "../designer/useTableDesigner";
import { quoteIdentifier } from "../metadata/tableData";
const props = defineProps<{
  designer: TableDesigner;
  column: ColumnDraft;
  hideDefaultKind?: boolean;
}>();
const draft = computed(() => props.designer.draft.value);
const pg = computed(() => draft.value.engine === "postgresql");
const before = computed(() =>
  props.designer.original.value?.columns.find(
    (c) => c.name === props.column.original,
  ),
);
const typeChanged = computed(
  () =>
    before.value &&
    (props.column.dataType.trim() !== before.value.dataType ||
      props.column.collation.trim() !== (before.value.collation ?? "")),
);
const usingExample = computed(
  () =>
    `${quoteIdentifier("postgresql", props.column.name)}::${props.column.dataType.trim()}`,
);
const canMaterialize = computed(
  () =>
    !!before.value &&
    !props.column.locked &&
    ["DEFAULT", "MATERIALIZED"].includes(props.column.defaultKind) &&
    !!props.column.defaultExpression.trim(),
);
const conversion = useTemplateRef<HTMLElement>("conversion");
function focusConversion() {
  const section = conversion.value;
  section?.scrollIntoView({ block: "nearest" });
  (section?.querySelector("input") ?? section)?.focus();
}
const optionsRoot = useTemplateRef<HTMLElement>("optionsRoot");
function focusOptions() {
  optionsRoot.value
    ?.querySelector<HTMLElement>(":is(select,input):enabled")
    ?.focus();
}
defineExpose({ focusConversion, focusOptions });
function setIdentity(value: string) {
  props.column.identity =
    value === "always" || value === "byDefault" ? value : null;
  if (props.column.identity) props.column.notNull = true;
}
</script>

<template>
  <div ref="optionsRoot" class="designer-detail column-edit-options">
    <p v-if="pg && isPrimaryColumn(draft, column)" class="add-column-help">
      A primary key requires NOT NULL. Remove the key in Modify table before
      allowing NULL values.
    </p>
    <section
      v-if="typeChanged || column.using"
      class="column-type-change add-column-wide"
      aria-label="Type conversion"
      ref="conversion"
      tabindex="-1"
    >
      <p>
        <strong>Current type:</strong> {{ before?.dataType }} →
        <strong>New type:</strong> {{ column.dataType }}
      </p>
      <template v-if="pg">
        <label
          >USING expression
          <input
            v-model="column.using"
            v-bind="designer.fieldAttrs(`columns.${column.uid}.using`)"
            :placeholder="usingExample"
            spellcheck="false"
            :disabled="!!column.locked"
        /></label>
        <p>
          Leave blank for an implicit cast. Example:
          <code>{{ usingExample }}</code
          >. Review the expression for your data; USING converts stored values,
          not the default. Review the collation when changing to a non-text
          type.
        </p>
      </template>
      <p v-else>
        Existing values must be convertible to the new type. The change may
        rewrite stored parts.
      </p>
    </section>
    <template v-if="pg">
      <label
        >Identity
        <select
          v-bind="designer.fieldAttrs(`columns.${column.uid}.identity`)"
          :value="column.identity ?? ''"
          @change="setIdentity(($event.target as HTMLSelectElement).value)"
        >
          <option value="">None</option>
          <option value="always">Always</option>
          <option value="byDefault">By default</option>
        </select>
      </label>
      <label v-if="before && column.identity && !before.identity"
        >Identity start
        <input
          v-model="column.identityStart"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.identityStart`)"
          inputmode="numeric"
          placeholder="Greater than every existing ID"
        />
      </label>
      <p
        v-if="before && column.identity && !before.identity"
        class="add-column-help"
      >
        The new sequence does not inspect existing values. Choose a start above
        the largest existing ID and coordinate concurrent writers. This value is
        not checked against the table's data.
      </p>
      <label
        >Generated expression
        <input
          v-model="column.generated"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.generated`)"
          :readonly="column.original !== null"
          spellcheck="false"
      /></label>
      <label
        >Collation
        <input
          v-model="column.collation"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.collation`)"
          :disabled="!!column.locked"
          spellcheck="false"
      /></label>
    </template>
    <template v-else>
      <ColumnDefaultKind
        v-if="!hideDefaultKind"
        :column="column"
        :designer="designer"
      />
      <label
        >Codec
        <input
          v-model="column.codec"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.codec`)"
          spellcheck="false"
      /></label>
      <p class="add-column-help">
        Changing the codec applies to newly written parts; it does not
        immediately recompress existing parts.
      </p>
    </template>
    <p v-if="before" class="add-column-help">
      {{
        pg
          ? "Changing the default affects future inserts and updates that use DEFAULT. Existing rows are not updated."
          : "Changing the expression does not automatically rewrite stored values. Values missing from older parts may be computed on read."
      }}
    </p>
    <template v-if="!pg && before">
      <label class="add-column-wide"
        ><input
          v-model="column.materialize"
          v-bind="designer.fieldAttrs(`columns.${column.uid}.materialize`)"
          type="checkbox"
          :disabled="!canMaterialize && !column.materialize"
        />
        Materialize existing values</label
      >
      <p class="add-column-help">
        Runs MATERIALIZE COLUMN as a separate background mutation. This can be
        expensive. MATERIALIZED expressions are recomputed for stored rows. For
        DEFAULT, ClickHouse 24.2+ preserves explicitly supplied values; older
        versions may replace them. ALIAS, EPHEMERAL and key columns cannot be
        materialized here.
      </p>
    </template>
  </div>
</template>
