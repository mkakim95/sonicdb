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
    <template v-else-if="kind === 'function'">
      <path
        d="M10.5 2.5c-2 0-2.6 1.1-2.9 3.2L6.6 13c-.2 1.2-.8 1.7-2.1 1.7M4.6 7.2h5.2"
      />
    </template>
    <template v-else-if="kind === 'procedure'">
      <rect x="2" y="2" width="12" height="12" rx="2" />
      <path d="m6.6 5.4 3.9 2.6-3.9 2.6Z" />
    </template>
    <template v-else-if="kind === 'sequence'">
      <path d="M6 2 5 14M11 2l-1 12M2.5 6h11M2 10h11" />
    </template>
    <template v-else-if="kind === 'enum'">
      <circle cx="3.6" cy="4" r=".9" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="8" r=".9" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="12" r=".9" fill="currentColor" stroke="none" />
      <path d="M6.5 4H14M6.5 8H14M6.5 12H14" />
    </template>
    <template v-else-if="kind === 'domain'">
      <path d="M8 1.5 14 5v6l-6 3.5L2 11V5Z" />
      <path d="M5.5 8h5" />
    </template>
    <template v-else-if="kind === 'compositeType'">
      <rect x="2" y="2" width="8" height="8" rx=".7" />
      <rect x="6" y="6" width="8" height="8" rx=".7" />
    </template>
    <template v-else-if="kind === 'rangeType'">
      <path d="M5 2.5H3v11h2M11 2.5h2v11h-2M6.5 8h3" />
    </template>
    <template v-else-if="kind === 'trigger'">
      <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8Z" />
    </template>
    <template v-else-if="kind === 'constraint'">
      <path d="M8 1.5 13 3.5v4c0 3-2 5.3-5 7-3-1.7-5-4-5-7v-4Z" />
      <path d="m5.8 8 1.7 1.7 3-3.2" />
    </template>
    <template v-else-if="kind === 'extension'">
      <path
        d="M3 6h3V4.5a1.5 1.5 0 0 1 3 0V6h3v3h-1.5a1.5 1.5 0 0 0 0 3H12v2H3Z"
      />
    </template>
    <template v-else-if="kind === 'role'">
      <circle cx="5.5" cy="5.2" r="2.1" />
      <circle cx="11" cy="6" r="1.7" />
      <path
        d="M1.8 13.5c.4-2.7 1.9-4 3.7-4s3.3 1.3 3.7 4M9.6 9.8c.5-.2 1-.3 1.4-.3 1.7 0 2.8 1.2 3.1 3.6"
      />
    </template>
    <template v-else-if="kind === 'user'">
      <circle cx="8" cy="5" r="2.5" />
      <path d="M3 14c.6-3 2.5-4.5 5-4.5s4.4 1.5 5 4.5" />
    </template>
    <template v-else-if="kind === 'dictionary'">
      <path d="M3 2.5h8a2 2 0 0 1 2 2v9H5a2 2 0 0 1-2-2Z" />
      <path d="M5 11.5h8M6 5.5h4" />
    </template>
    <template v-else-if="kind === 'materializedView'">
      <path
        d="M1.8 7c1.7-2.6 3.8-4 6.2-4s4.5 1.4 6.2 4c-1.7 2.6-3.8 4-6.2 4S3.5 9.6 1.8 7Z"
      />
      <circle cx="8" cy="7" r="1.7" />
      <path d="M2 14h12" />
    </template>
    <template v-else-if="kind === 'externalTable'">
      <path d="M8 2H2v12h12V8M2 7h5M2 10h12M6 8v6M10 9v5M9 7l5-5m-4 0h4v4" />
    </template>
    <template v-else-if="kind === 'foreignTable'">
      <rect x="2" y="2" width="9" height="9" rx=".7" />
      <path d="M2 5h9M2 8h9M5 2v9M8 2v9M9.5 12.5H14M12 10.5l2 2-2 2" />
    </template>
    <path v-else d="M1.5 3.5h4l1.3 1.4h7.7v8.2H1.5V3.5Z" />
  </svg>
</template>
