<script setup lang="ts">
import { computed } from "vue";
import type {
  ConnectionField,
  ConnectionFieldIssue,
} from "../../connections/form";
const props = defineProps<{
  field: ConnectionField;
  issue: ConnectionFieldIssue | null;
  checkbox?: boolean;
}>();
const invalid = computed(() => props.issue?.field === props.field);
const inputAttrs = computed(() =>
  invalid.value
    ? {
        "aria-invalid": true as const,
        "aria-describedby": "connection-field-error",
      }
    : {},
);
</script>
<template>
  <div class="connection-field">
    <label :class="{ 'connection-checkbox': checkbox }"
      ><slot :input-attrs="inputAttrs"
    /></label>
    <span
      v-if="invalid"
      id="connection-field-error"
      class="connection-inline-error"
      role="alert"
      >{{ issue?.message }}</span
    >
  </div>
</template>
