<script setup lang="ts">
import type { MetadataKind } from "../metadata/types";

defineProps<{ kind: MetadataKind | "primaryKey" }>();
</script>

<template>
  <svg
    class="metadata-icon"
    :class="{ 'metadata-icon-key': kind === 'primaryKey' || kind === 'key' }"
    :data-tree-icon="kind"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.2"
    stroke-linecap="round"
    stroke-linejoin="round"
    :role="kind === 'primaryKey' ? 'img' : 'presentation'"
    :aria-label="kind === 'primaryKey' ? 'Primary key' : undefined"
    :aria-hidden="kind === 'primaryKey' ? undefined : 'true'"
  >
    <template v-if="kind === 'database'">
      <ellipse cx="8" cy="3.2" rx="5.5" ry="2" />
      <path
        d="M2.5 3.2v9.5c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2V3.2M2.5 7.9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2"
      />
    </template>
    <template v-else-if="kind === 'namespace'">
      <path
        d="M8 1.5 14 4.7 8 7.9 2 4.7 8 1.5ZM2 8l6 3.2L14 8M2 11.1l6 3.2 6-3.2"
      />
    </template>
    <template v-else-if="kind === 'table'">
      <rect x="2" y="2" width="12" height="12" rx=".7" />
      <path d="M2 6h12M2 10h12M6 2v12M10 2v12" />
    </template>
    <template v-else-if="kind === 'view'">
      <path
        d="M1.8 8c1.7-2.6 3.8-4 6.2-4s4.5 1.4 6.2 4c-1.7 2.6-3.8 4-6.2 4S3.5 10.6 1.8 8Z"
      />
      <circle cx="8" cy="8" r="2" />
    </template>
    <circle
      v-else-if="kind === 'column'"
      cx="8"
      cy="8"
      r="1.7"
      fill="currentColor"
      stroke="none"
    />
    <template v-else-if="kind === 'primaryKey' || kind === 'key'">
      <circle cx="5" cy="11" r="2.4" />
      <path d="m6.8 9.2 6.6-6.6M10.6 5.4l1.7 1.7M12.3 3.7 14 5.4" />
    </template>
    <template v-else-if="kind === 'foreignKey'">
      <path
        d="M6.6 10.8 5 12.4a2.5 2.5 0 0 1-3.5-3.5l2.8-2.8a2.5 2.5 0 0 1 3.5 0M9.4 5.2 11 3.6a2.5 2.5 0 0 1 3.5 3.5l-2.8 2.8a2.5 2.5 0 0 1-3.5 0M5.7 10.3l4.6-4.6"
      />
    </template>
    <template v-else-if="kind === 'index'">
      <rect x="2.5" y="1.5" width="11" height="13" rx="1" />
      <path d="M5 5h6M5 8h6M5 11h4" />
    </template>
    <path v-else d="M1.5 3.5h4l1.3 1.4h7.7v8.2H1.5V3.5Z" />
  </svg>
</template>
