<script setup lang="ts">
import { computed, useId } from "vue";
import type {
  ConnectionField,
  ConnectionFieldIssue,
} from "../../connections/form";
const props = defineProps<{
  field: ConnectionField;
  issues: readonly ConnectionFieldIssue[];
  checkbox?: boolean;
}>();
const messageId = useId();
const messages = computed(() => [
  ...new Set(
    props.issues
      .filter(({ field }) => field === props.field)
      .map(({ message }) => message),
  ),
]);
const inputAttrs = computed(() =>
  messages.value.length
    ? {
        "aria-invalid": true as const,
        "aria-describedby": messageId,
      }
    : {},
);
</script>
<template>
  <div class="connection-field" :data-validation-field="field">
    <label :class="{ 'connection-checkbox': checkbox }"
      ><slot :input-attrs="inputAttrs"
    /></label>
    <div
      v-if="messages.length"
      :id="messageId"
      class="connection-inline-error"
      role="alert"
    >
      <div v-for="message in messages" :key="message">{{ message }}</div>
    </div>
  </div>
</template>
