<script setup lang="ts">
import ConnectionField from "./ConnectionField.vue";
import type { ConnectionFieldIssue } from "../../connections/form";

defineProps<{
  field: ConnectionFieldIssue["field"];
  issues: readonly ConnectionFieldIssue[];
  label: string;
  pickerLabel: string;
  placeholder: string;
  name?: string;
  disabled: boolean;
}>();
const path = defineModel<string>({ required: true });
const emit = defineEmits<{ choose: [] }>();
</script>

<template>
  <ConnectionField :field="field" :issues="issues" v-slot="{ inputAttrs }">
    {{ label }}
    <div class="connection-inline-input">
      <input
        v-model.trim="path"
        v-bind="inputAttrs"
        :name="name"
        :aria-label="label"
        :placeholder="placeholder"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
      />
      <button
        type="button"
        class="secondary-button"
        :aria-label="pickerLabel"
        :disabled="disabled"
        @click="emit('choose')"
      >
        Choose…
      </button>
    </div>
  </ConnectionField>
</template>
