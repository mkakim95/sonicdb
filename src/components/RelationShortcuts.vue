<script setup lang="ts">
import { computed } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { MetadataNode } from "../metadata/types";
import {
  useRelationLibrary,
  relationKey,
  resolveEntry,
  type RelationEntry,
} from "../metadata/relationLibrary";
import { parseRelationId } from "../metadata/tableData";
const library = useRelationLibrary();

const props = defineProps<{ profiles: ConnectionProfile[] }>();
const emit = defineEmits<{
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
}>();
const groups = computed(() =>
  [
    { name: "Favorites", favorite: true, items: library.favorites },
    {
      name: "Recent tables",
      favorite: false,
      items: library.recents.filter(
        (e) => !library.has(e) && resolveEntry(e, props.profiles),
      ),
    },
  ].filter((group) => group.items.length),
);
function label(item: RelationEntry) {
  const ref = parseRelationId(item.nodeId)!;
  return [
    props.profiles.find((p) => p.id === item.profileId)?.name ??
      "Removed connection",
    [ref.database, ref.namespace, ref.relation].filter(Boolean).join("."),
  ].join(" · ");
}
function open(item: RelationEntry) {
  const target = resolveEntry(item, props.profiles);
  if (target) emit("open", target);
}
</script>
<template>
  <p v-if="library.warning" role="alert" class="explorer-message">
    {{ library.warning }}
  </p>
  <details class="relation-shortcuts" v-for="group in groups" :key="group.name">
    <summary>{{ group.name }}</summary>
    <div v-for="item in group.items" :key="relationKey(item)">
      <button
        :disabled="!resolveEntry(item, profiles)"
        :title="
          resolveEntry(item, profiles)
            ? label(item)
            : 'This table is no longer available on this connection.'
        "
        @click="open(item)"
      >
        {{ label(item) }}
      </button>
      <button
        v-if="group.favorite"
        :aria-label="'Remove favorite ' + label(item)"
        @click="library.toggle(item)"
      >
        ×
      </button>
    </div>
  </details>
</template>
