<script setup lang="ts">
import { computed, ref } from "vue";
import type { ConnectionProfile } from "../connections/types";
import {
  moveAdjacent,
  addKey,
  addForeignKey,
  addCheck,
  removeItem,
  restoreItem,
  type ForeignKeyDraft,
} from "../designer/model";
import type { DesignerApi, TableDesigner } from "../designer/useTableDesigner";
import { namespaceId, relationId } from "../metadata/tree";
import DesignerMoveButtons from "./DesignerMoveButtons.vue";
import ColumnListPicker from "./ColumnListPicker.vue";
const props = defineProps<{
  designer: TableDesigner;
  api: DesignerApi;
  profile: ConnectionProfile;
  part: "keys" | "foreignKeys" | "checks";
}>();
const draft = computed(() => props.designer.draft.value);
const tables = ref<Record<number, string[]>>({});
const columns = ref<Record<number, string[]>>({});
const actions = [
  { value: "noAction", label: "No action" },
  { value: "restrict", label: "Restrict" },
  { value: "cascade", label: "Cascade" },
  { value: "setNull", label: "Set null" },
  { value: "setDefault", label: "Set default" },
] as const;
async function suggest(fk: ForeignKeyDraft) {
  const namespace = fk.targetNamespace,
    table = fk.targetTable;
  try {
    const listing = await props.api.listing(
      props.profile.id,
      namespaceId(draft.value.database, namespace),
    );
    if (fk.targetNamespace !== namespace) return;
    tables.value[fk.uid] = listing
      .filter((n) => ["table", "view", "materializedView"].includes(n.kind))
      .map((n) => n.name);
    if (table) {
      const fields = await props.api.listing(
        props.profile.id,
        relationId(draft.value.database, namespace, table),
      );
      if (fk.targetNamespace === namespace && fk.targetTable === table)
        columns.value[fk.uid] = fields
          .filter((n) => n.kind === "column")
          .map((n) => n.name);
    }
  } catch {
    /* Suggestions are optional; typed identifiers remain available. */
  }
}
function addReference(fk: ForeignKeyDraft, event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.value.trim() && !fk.targetColumns.includes(input.value))
    fk.targetColumns.push(input.value);
  input.value = "";
}
</script>
<template>
  <template v-if="part === 'keys'">
    <div class="designer-row-actions">
      <button
        :disabled="draft.keys.some((k) => k.primary && !k.dropped)"
        @click="addKey(draft, true)"
      >
        Add primary key
      </button>
      <button
        v-bind="designer.fieldAttrs('keys')"
        @click="addKey(draft, false)"
      >
        Add unique key
      </button>
    </div>
    <fieldset
      v-for="key in draft.keys"
      :key="key.uid"
      :class="{ dropped: key.dropped }"
    >
      <legend>{{ key.primary ? "Primary key" : "Unique key" }}</legend>
      <label
        >Key name
        <input
          v-model="key.name"
          v-bind="designer.fieldAttrs(`keys.${key.uid}.name`)"
          :disabled="key.dropped"
      /></label>
      <ColumnListPicker
        v-if="key.editable && !key.dropped"
        v-model="key.columns"
        v-bind="designer.fieldAttrs(`keys.${key.uid}.columns`)"
        :draft="draft"
        label="Key columns"
      />
      <pre v-if="!key.editable">{{ key.definition }}</pre>
      <button v-if="key.dropped" @click="restoreItem(draft, 'keys', key.uid)">
        Restore
      </button>
      <button v-else @click="removeItem(draft, 'keys', key.uid)">Drop</button>
    </fieldset>
  </template>
  <template v-else-if="part === 'foreignKeys'">
    <button @click="addForeignKey(draft)">Add foreign key</button>
    <fieldset
      v-for="fk in draft.foreignKeys"
      :key="fk.uid"
      :class="{ dropped: fk.dropped }"
    >
      <legend>Foreign key</legend>
      <label
        >Foreign key name
        <input
          v-model="fk.name"
          v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.name`)"
          :disabled="fk.dropped"
      /></label>
      <template v-if="fk.editable && !fk.dropped">
        <ColumnListPicker
          v-model="fk.columns"
          v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.columns`)"
          :draft="draft"
          label="Foreign key columns"
        />
        <label
          >Referenced schema
          <input
            v-model="fk.targetNamespace"
            v-bind="
              designer.fieldAttrs(`foreignKeys.${fk.uid}.targetNamespace`)
            "
            @change="suggest(fk)"
        /></label>
        <label
          >Referenced table
          <input
            v-model="fk.targetTable"
            v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.targetTable`)"
            :list="`fk-tables-${fk.uid}`"
            @focus="suggest(fk)"
            @change="suggest(fk)"
        /></label>
        <datalist :id="`fk-tables-${fk.uid}`">
          <option v-for="name in tables[fk.uid]" :key="name" :value="name" />
        </datalist>
        <div role="group" aria-label="Referenced columns">
          <ol>
            <li v-for="(name, index) in fk.targetColumns" :key="name">
              {{ name }}
              <DesignerMoveButtons
                :index="index"
                :length="fk.targetColumns.length"
                :label="`referenced column ${name}`"
                @move="moveAdjacent(fk.targetColumns, index, $event)"
              />
              <button
                v-bind="
                  designer.fieldAttrs(
                    `foreignKeys.${fk.uid}.targetColumns.${index}`,
                  )
                "
                :aria-label="`Remove referenced column ${name}`"
                @click="fk.targetColumns.splice(index, 1)"
              >
                ×
              </button>
            </li>
          </ol>
          <label
            >Referenced column
            <input
              v-bind="
                designer.fieldAttrs(`foreignKeys.${fk.uid}.targetColumns`)
              "
              :list="`fk-columns-${fk.uid}`"
              @change="addReference(fk, $event)"
          /></label>
          <datalist :id="`fk-columns-${fk.uid}`">
            <option v-for="name in columns[fk.uid]" :key="name" :value="name" />
          </datalist>
        </div>
        <label
          >On update
          <select
            v-model="fk.onUpdate"
            v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.onUpdate`)"
          >
            <option
              v-for="action in actions"
              :key="action.value"
              :value="action.value"
            >
              {{ action.label }}
            </option>
          </select></label
        >
        <label
          >On delete
          <select
            v-model="fk.onDelete"
            v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.onDelete`)"
          >
            <option
              v-for="action in actions"
              :key="action.value"
              :value="action.value"
            >
              {{ action.label }}
            </option>
          </select></label
        >
        <label
          ><input
            v-model="fk.deferrable"
            v-bind="designer.fieldAttrs(`foreignKeys.${fk.uid}.deferrable`)"
            type="checkbox"
            @change="!fk.deferrable && (fk.initiallyDeferred = false)"
          />Deferrable</label
        >
        <label
          ><input
            v-model="fk.initiallyDeferred"
            v-bind="
              designer.fieldAttrs(`foreignKeys.${fk.uid}.initiallyDeferred`)
            "
            type="checkbox"
            :disabled="!fk.deferrable"
          />Initially deferred</label
        >
      </template>
      <pre v-if="!fk.editable">{{ fk.definition }}</pre>
      <button
        v-if="fk.dropped"
        @click="restoreItem(draft, 'foreignKeys', fk.uid)"
      >
        Restore
      </button>
      <button v-else @click="removeItem(draft, 'foreignKeys', fk.uid)">
        Drop
      </button>
    </fieldset>
  </template>
  <template v-else>
    <button @click="addCheck(draft)">Add check</button>
    <fieldset
      v-for="check in draft.checks"
      :key="check.uid"
      :class="{ dropped: check.dropped }"
    >
      <legend>Check</legend>
      <label
        >Check name
        <input
          v-model="check.name"
          v-bind="designer.fieldAttrs(`checks.${check.uid}.name`)"
          :disabled="check.dropped"
      /></label>
      <label v-if="check.editable"
        >Check expression
        <input
          v-model="check.expression"
          v-bind="designer.fieldAttrs(`checks.${check.uid}.expression`)"
          :disabled="check.dropped"
          spellcheck="false"
      /></label>
      <pre v-else>{{ check.definition }}</pre>
      <button
        v-if="check.dropped"
        @click="restoreItem(draft, 'checks', check.uid)"
      >
        Restore
      </button>
      <button v-else @click="removeItem(draft, 'checks', check.uid)">
        Drop
      </button>
    </fieldset>
    <fieldset
      v-for="constraint in draft.constraints"
      :key="constraint.uid"
      :class="{ dropped: constraint.dropped }"
    >
      <legend>Constraint</legend>
      <label
        >Constraint name
        <input
          v-model="constraint.name"
          v-bind="designer.fieldAttrs(`constraints.${constraint.uid}.name`)"
          :disabled="constraint.dropped"
      /></label>
      <pre>{{ constraint.definition }}</pre>
      <button
        v-if="constraint.dropped"
        @click="restoreItem(draft, 'constraints', constraint.uid)"
      >
        Restore
      </button>
      <button v-else @click="removeItem(draft, 'constraints', constraint.uid)">
        Drop
      </button>
    </fieldset>
  </template>
</template>
