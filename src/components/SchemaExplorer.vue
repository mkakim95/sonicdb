<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  metadataApi,
  metadataAvailable,
  onMetadataInvalidated,
  onMetadataDisconnected,
} from "../metadata/api";
import { ROOT, SchemaTree, type TreeRow } from "../metadata/tree";
import { MAX_CHILDREN, type MetadataSearchHit } from "../metadata/types";
import { explorerTargetChanged } from "../connections/form";
import type { ConnectionProfile } from "../connections/types";

const props = defineProps<{
  profileId: string;
  sessionActive: boolean;
  profiles: ConnectionProfile[];
}>();
const desktop = metadataAvailable();
const tree = new SchemaTree(metadataApi);
const treeElement = ref<HTMLElement | null>(null);
const term = ref("");
const cap = MAX_CHILDREN.toLocaleString("en-US");
let debounce: ReturnType<typeof setTimeout> | undefined;
let expiry: ReturnType<typeof setInterval> | undefined;
const pausedProfiles = ref(new Set<string>());
const paused = computed(() => pausedProfiles.value.has(props.profileId));
let stopDisconnection: (() => void) | undefined;
let stopInvalidation: (() => void) | undefined;
let alive = true;
const listenerError = ref("");

// `rows` and `state` read the store without creating it; only the watchers
// below, which run outside render, may add a profile.
const state = computed(() =>
  props.profileId ? tree.profiles[props.profileId] : undefined,
);
const rows = computed(() => tree.rows(props.profileId));
const rootError = computed(() => state.value?.nodes[ROOT]?.error ?? "");
const namespaceLabel = computed(() =>
  props.profiles.find((profile) => profile.id === props.profileId)?.engine ===
  "clickhouse"
    ? "databases"
    : "schemas",
);
/**
 * What the last search actually covered, when that is less than the tree
 * shows. PostgreSQL reads one database's catalog per connection, so search
 * covers the database the connection is in and an empty result would otherwise
 * read as an empty server.
 */
const searchScope = computed(() => {
  const scope = state.value?.searchScope ?? [];
  return state.value?.term && scope.length ? scope.join(", ") : "";
});

watch(
  () => props.profileId,
  (profileId) => {
    term.value = "";
    clearTimeout(debounce);
    if (!desktop || !profileId || pausedProfiles.value.has(profileId)) return;
    // Clears hits left from a previous term without reaching the server.
    void tree.search(profileId, "");
    void tree.revalidate(profileId);
  },
  { immediate: true },
);

watch(
  () => props.sessionActive,
  (active) => {
    if (active && desktop && props.profileId && paused.value) {
      pausedProfiles.value.delete(props.profileId);
      void tree.revalidate(props.profileId);
    }
  },
);

// What a role can see depends on the target, and what the tree shows depends
// on the databases chosen for it, so a profile that changed either must lose
// its tree; the backend's cache fingerprint makes the same cut.
// The form already owns what a target is, the SSH route included, so this
// asks it rather than restating the field list: a field added there must not
// have to be remembered here to keep a tree from outliving its server.
const targets = new Map<string, ConnectionProfile>();
watch(
  () => props.profiles,
  (profiles) => {
    const present = new Set<string>();
    for (const profile of profiles) {
      present.add(profile.id);
      const previous = targets.get(profile.id);
      if (previous && explorerTargetChanged(profile, previous)) {
        tree.forget(profile.id);
        if (desktop && profile.id === props.profileId && !paused.value)
          void tree.expand(profile.id, ROOT);
      }
      // A snapshot, because this watcher is deep: an edit applied to the
      // profile in place would otherwise compare against itself.
      targets.set(profile.id, {
        ...profile,
        ssh: profile.ssh ? { ...profile.ssh } : null,
        databases: [...(profile.databases ?? [])],
      });
    }
    for (const id of [...targets.keys()])
      if (!present.has(id)) {
        targets.delete(id);
        tree.forget(id);
      }
  },
  { immediate: true, deep: true },
);

onMounted(async () => {
  if (!desktop) return;
  expiry = setInterval(() => {
    if (props.profileId && !paused.value) void tree.revalidate(props.profileId);
  }, 30_000);
  try {
    const disconnected = await onMetadataDisconnected((profileId) => {
      pausedProfiles.value.add(profileId);
      tree.forget(profileId);
      if (profileId === props.profileId) {
        clearTimeout(debounce);
        term.value = "";
      }
    });
    if (!alive) disconnected();
    else stopDisconnection = disconnected;
    const stop = await onMetadataInvalidated((profileId) => {
      if (pausedProfiles.value.has(profileId)) return;
      if (profileId === props.profileId) void tree.refresh(profileId, false);
      else tree.forget(profileId);
    });
    if (!alive) stop();
    else stopInvalidation = stop;
  } catch {
    listenerError.value =
      "Automatic object updates are unavailable. Use Refresh after changing the schema.";
  }
});

onBeforeUnmount(() => {
  alive = false;
  clearTimeout(debounce);
  clearInterval(expiry);
  stopInvalidation?.();
  stopDisconnection?.();
});

function indent(depth: number) {
  return { paddingLeft: `${10 + depth * 13}px` };
}
function hitLabel(hit: MetadataSearchHit) {
  return [hit.database, hit.namespace, hit.object, hit.column]
    .filter(Boolean)
    .join(".");
}
function activate(row: Extract<TreeRow, { kind: "node" }>) {
  tree.select(props.profileId, row.id);
  if (row.node.expandable) void tree.toggle(props.profileId, row.id);
}
function retry(id: string) {
  void tree.expand(props.profileId, id, true);
}
function refresh() {
  if (props.profileId) {
    pausedProfiles.value.delete(props.profileId);
    void tree.refresh(props.profileId);
  }
}
function onSearch(event: Event) {
  term.value = (event.target as HTMLInputElement).value;
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    if (props.profileId && !paused.value)
      void tree.search(props.profileId, term.value);
  }, 180);
}
async function reveal(hit: MetadataSearchHit) {
  const profileId = props.profileId;
  const id = await tree.reveal(profileId, hit);
  await nextTick();
  if (
    !alive ||
    !id ||
    props.profileId !== profileId ||
    state.value?.selectedId !== id
  )
    return;
  treeElement.value
    ?.querySelector<HTMLElement>('[aria-selected="true"]')
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
</script>

<template>
  <div class="schema-explorer">
    <div class="sidebar-heading">
      <span>OBJECTS</span>
      <button
        v-if="desktop && profileId"
        class="icon-button"
        aria-label="Refresh objects"
        title="Refresh objects"
        @click="refresh"
      >
        ↻
      </button>
    </div>
    <p v-if="!desktop" class="explorer-message">
      Object browsing is available in the desktop app.
    </p>
    <p v-else-if="!profileId" class="explorer-message">
      Select a connection to browse its objects.
    </p>
    <template v-else>
      <input
        class="explorer-search"
        type="search"
        aria-label="Search objects"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        :placeholder="`Search ${namespaceLabel}, tables, columns`"
        :disabled="paused"
        :value="term"
        @input="onSearch"
      />
      <p v-if="paused" class="explorer-message" role="status">
        Objects disconnected. Refresh to reconnect.
      </p>
      <p v-else-if="searchScope" class="explorer-message" role="status">
        Search covers {{ searchScope }}. Browse another database in the tree to
        see its objects.
      </p>
      <p v-if="state?.warning" class="explorer-message" role="status">
        {{ state.warning }}
      </p>
      <p v-if="listenerError" class="explorer-message" role="status">
        {{ listenerError }}
      </p>
      <p v-if="state?.searchError" class="explorer-message" role="status">
        {{ state.searchError }}
      </p>
      <div v-if="state?.hits.length" class="explorer-hits">
        <button
          v-for="hit in state.hits"
          :key="hitLabel(hit)"
          class="explorer-hit"
          @click="reveal(hit)"
        >
          {{ hitLabel(hit) }}
        </button>
        <p v-if="state.hitsTruncated" class="explorer-marker">
          More matches exist. Narrow the search.
        </p>
      </div>
      <div v-if="rootError" class="explorer-error" role="alert">
        <span>{{ rootError }}</span
        ><button @click="retry(ROOT)">Retry</button>
      </div>
      <div
        ref="treeElement"
        class="explorer-tree"
        role="tree"
        aria-label="Schema objects"
      >
        <template v-for="row in rows" :key="row.id">
          <button
            v-if="row.kind === 'node'"
            role="treeitem"
            class="explorer-node"
            :class="{ selected: state?.selectedId === row.id }"
            :style="indent(row.depth)"
            :aria-level="row.depth + 1"
            :aria-expanded="
              row.node.expandable ? row.state.expanded : undefined
            "
            :aria-selected="state?.selectedId === row.id"
            :aria-busy="row.state.loading || undefined"
            @click="activate(row)"
          >
            <span class="explorer-twisty" aria-hidden="true">{{
              row.node.expandable ? (row.state.expanded ? "▼" : "▶") : ""
            }}</span>
            <span class="explorer-name">{{ row.node.name }}</span>
            <span v-if="row.node.detail" class="explorer-detail">{{
              row.node.detail
            }}</span>
            <span
              v-if="row.state.loading"
              class="explorer-spinner"
              aria-hidden="true"
            />
          </button>
          <p
            v-else-if="row.kind === 'truncated'"
            role="none"
            class="explorer-marker"
            :style="indent(row.depth)"
          >
            Only the first {{ cap }} are listed. Use search to find the rest.
          </p>
          <p
            v-else-if="row.kind === 'limit'"
            role="status"
            class="explorer-marker"
            :style="indent(row.depth)"
          >
            {{ row.hidden.toLocaleString("en-US") }} more rows are open but not
            drawn. Collapse a branch, or use search.
          </p>
          <p
            v-else
            role="none"
            class="explorer-marker"
            :style="indent(row.depth)"
          >
            Nothing here.
          </p>
          <div
            v-if="row.kind === 'node' && row.state.expanded && row.state.error"
            class="explorer-error"
            role="alert"
            :style="indent(row.depth + 1)"
          >
            <span>{{ row.state.error }}</span
            ><button @click="retry(row.id)">Retry</button>
          </div>
        </template>
      </div>
      <div class="sidebar-note">
        <span class="small-dot" />Objects load from their own connection, so
        uncommitted DDL appears only once it commits. Queries run in the
        database the connection names, whatever you open here.
      </div>
    </template>
  </div>
</template>
