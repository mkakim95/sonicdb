<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import {
  metadataApi,
  metadataAvailable,
  onMetadataInvalidated,
  onMetadataDisconnected,
} from "../metadata/api";
import {
  boundRows,
  ROOT,
  SchemaTree,
  SEPARATOR,
  type TreeRow,
} from "../metadata/tree";
import {
  MAX_CHILDREN,
  MAX_ROWS,
  type MetadataNode,
  type MetadataSearchHit,
} from "../metadata/types";
import { DEFAULT_PAGE_SIZE } from "../queries/paging";
import { explorerTargetChanged } from "../connections/form";
import { groupProfiles, visibleProfiles } from "../connections/folders";
import type { ConnectionProfile, Engine } from "../connections/types";
import { connectionLabel, type ConnectionState } from "../queries/status";
import TreeIcon from "./TreeIcon.vue";
import FolderMenu from "./FolderMenu.vue";

/**
 * One tree for the whole sidebar: every connection is a root row and its
 * databases hang under it, the way DataGrip's Database Explorer holds a data
 * source, and a connection that names a folder hangs under that folder
 * instead. The profiles and their states are handed down already derived;
 * this component owns nothing but what is open and what was searched.
 */
const props = defineProps<{
  profiles: ConnectionProfile[];
  /**
   * Folders made from the New menu. One no connection names is still drawn,
   * empty, so a data source can be filed into it afterwards.
   */
  madeFolders: string[];
  states: Record<string, ConnectionState>;
  /** The connection the active SQL tab is bound to, or an empty string. */
  sessionProfileId: string;
  sessionActive: boolean;
}>();
const emit = defineEmits<{
  edit: [profile: ConnectionProfile];
  remove: [profile: ConnectionProfile];
  /** An empty folder, which is the only kind the tree offers to delete. */
  removeFolder: [name: string];
  /** A new data source, filed into the folder its menu was opened on. */
  newInFolder: [request: { folder: string; engine: Engine }];
  /** A table or view was double-clicked: open its rows. */
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
}>();

const desktop = metadataAvailable();
const tree = new SchemaTree(metadataApi);
const treeElement = ref<HTMLElement | null>(null);
const term = ref("");
const cap = MAX_CHILDREN.toLocaleString("en-US");
let debounce: ReturnType<typeof setTimeout> | undefined;
let expiry: ReturnType<typeof setInterval> | undefined;
/** Connections whose objects are open. Collapsing keeps the loaded tree. */
const open = ref(new Set<string>());
/**
 * Folders the user has closed, rather than the ones they have opened: a
 * folder that has just appeared — because a connection was filed into it —
 * has to show what it now holds, or filing one would look like losing it.
 */
const closedFolders = ref(new Set<string>());
const pausedProfiles = ref(new Set<string>());
/** The connection the search box and the selection belong to. */
const focused = ref("");
let stopDisconnection: (() => void) | undefined;
let stopInvalidation: (() => void) | undefined;
let alive = true;
const listenerError = ref("");

const stateOf = (id: string): ConnectionState => props.states[id] ?? "none";
const paused = (id: string) => pausedProfiles.value.has(id);
const opened = (id: string) => open.value.has(id);
const folderOpen = (name: string) => !closedFolders.value.has(name);
const rootOf = (id: string) => tree.profiles[id]?.nodes[ROOT];
const engineLabel = (profile: ConnectionProfile) =>
  profile.engine === "postgresql" ? "PostgreSQL" : "ClickHouse";

/** Searches, hits and scope belong to one connection: the focused one. */
const target = computed(() => focused.value || props.sessionProfileId || "");
const state = computed(() =>
  target.value ? tree.profiles[target.value] : undefined,
);
const targetName = computed(
  () => props.profiles.find(({ id }) => id === target.value)?.name ?? "",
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

/** A folder row, a connection row, or one row of the tree under a connection. */
type SidebarRow =
  | { kind: "folder"; key: string; name: string; held: number }
  | {
      kind: "connection";
      key: string;
      profileId: string;
      profile: ConnectionProfile;
      depth: number;
    }
  | { kind: "object"; key: string; profileId: string; row: TreeRow };
/** The rows the sidebar's bound is spent on: everything under a connection. */
type ObjectRow = Extract<SidebarRow, { kind: "object" }>;

function selected(row: SidebarRow): boolean {
  if (row.kind === "folder") return false;
  const id = tree.profiles[row.profileId]?.selectedId;
  return row.kind === "object"
    ? id === row.row.id
    : focused.value === row.profileId && id === ROOT;
}

/** The sidebar's top level: folders and unfiled connections in name order. */
const entries = computed(() =>
  groupProfiles(props.profiles, props.madeFolders),
);
/** The connections an open folder actually shows, in the order they are drawn. */
const shown = computed(() =>
  visibleProfiles(entries.value, closedFolders.value),
);
/** A connection filed in a folder is drawn one level in, and so are its objects. */
const depthOf = computed(() => {
  const depths: Record<string, number> = {};
  for (const entry of entries.value) {
    if (entry.kind === "connection") depths[entry.profile.id] = 0;
    else for (const profile of entry.profiles) depths[profile.id] = 1;
  }
  return depths;
});

const rows = computed<SidebarRow[]>(() => {
  // Node ids are unique inside one server, not across two, so every key
  // carries its profile: two connections to the same database would otherwise
  // collide on every row.
  const objects: ObjectRow[] = [];
  for (const profile of shown.value)
    if (opened(profile.id))
      for (const row of tree.openRows(
        profile.id,
        (depthOf.value[profile.id] ?? 0) + 1,
      ))
        objects.push({
          kind: "object",
          key: `${profile.id}${SEPARATOR}${row.id}`,
          profileId: profile.id,
          row,
        });
  // The bound is the whole sidebar's, not one connection's — but it is spent
  // on objects alone. Connection rows carry the twisty, Refresh, Edit and
  // delete, so a window that dropped them would take away the controls a user
  // needs to collapse whatever overran it.
  const drawn =
    objects.length <= MAX_ROWS
      ? objects
      : boundRows(
          objects,
          objects.findIndex(selected),
          (hidden, above, neighbour): ObjectRow => ({
            kind: "object",
            key: above ? "#limit-above" : "#limit-below",
            profileId: neighbour.profileId,
            row: {
              kind: "limit",
              id: above ? "#limit-above" : "#limit-below",
              // The depth of the row it sits against, so the marker lines up
              // under a connection filed in a folder as well as a loose one.
              depth: neighbour.row.depth,
              hidden,
            },
          }),
        );
  // Drawn rows stay grouped by profile and in order, so each connection takes
  // the run of them that belongs to it.
  const out: SidebarRow[] = [];
  let index = 0;
  const pushConnection = (profile: ConnectionProfile) => {
    out.push({
      kind: "connection",
      key: profile.id,
      profileId: profile.id,
      profile,
      depth: depthOf.value[profile.id] ?? 0,
    });
    while (index < drawn.length && drawn[index]!.profileId === profile.id)
      out.push(drawn[index++]!);
  };
  for (const entry of entries.value) {
    if (entry.kind === "connection") {
      pushConnection(entry.profile);
      continue;
    }
    out.push({
      kind: "folder",
      key: `#folder${SEPARATOR}${entry.name}`,
      name: entry.name,
      held: entry.profiles.length,
    });
    // A closed folder draws nothing under it, and costs nothing: its
    // connections never reach `shown`, so their objects are never laid out.
    if (folderOpen(entry.name))
      for (const profile of entry.profiles) pushConnection(profile);
  }
  return out;
});

// Picking a connection for the active tab opens it, as choosing a data source
// does in DataGrip: the tab's own objects are the ones a user just asked for.
watch(
  () => props.sessionProfileId,
  (profileId) => {
    if (!profileId) return;
    focused.value = profileId;
    if (!desktop || paused(profileId)) return;
    const already = opened(profileId);
    open.value.add(profileId);
    if (already) void tree.revalidate(profileId);
    else void tree.expand(profileId, ROOT);
  },
  { immediate: true },
);

watch(target, (profileId) => {
  term.value = "";
  clearTimeout(debounce);
  // Clears hits left from a previous term without reaching the server.
  if (desktop && profileId && !paused(profileId))
    void tree.search(profileId, "");
});

watch(
  () => props.sessionActive,
  (active) => {
    const profileId = props.sessionProfileId;
    if (active && desktop && profileId && paused(profileId)) {
      pausedProfiles.value.delete(profileId);
      void tree.revalidate(profileId);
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
        if (desktop && opened(profile.id) && !paused(profile.id))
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
        open.value.delete(id);
        pausedProfiles.value.delete(id);
        if (focused.value === id) focused.value = "";
        tree.forget(id);
      }
  },
  { immediate: true, deep: true },
);

onMounted(async () => {
  if (!desktop) return;
  expiry = setInterval(() => {
    for (const profileId of open.value)
      if (!paused(profileId)) void tree.revalidate(profileId);
  }, 30_000);
  try {
    const disconnected = await onMetadataDisconnected((profileId) => {
      pausedProfiles.value.add(profileId);
      tree.forget(profileId);
      if (profileId === target.value) {
        clearTimeout(debounce);
        term.value = "";
      }
    });
    if (!alive) disconnected();
    else stopDisconnection = disconnected;
    const stop = await onMetadataInvalidated((profileId) => {
      if (paused(profileId)) return;
      if (opened(profileId)) void tree.refresh(profileId, false);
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
/** Open or close a folder. Nothing under it is forgotten by closing it. */
/**
 * One menu for every folder row rather than one per row: only one can be
 * open, and a menu per row would build a popup for each folder the tree
 * draws.
 */
const folderMenu =
  useTemplateRef<InstanceType<typeof FolderMenu>>("folderMenu");
function openFolderMenu(event: MouseEvent, name: string, held: number) {
  void folderMenu.value?.openAt(event, name, held);
}

function toggleFolder(name: string) {
  if (closedFolders.value.has(name)) closedFolders.value.delete(name);
  else closedFolders.value.add(name);
}
/** Open or close a connection. Its tree survives a collapse. */
function toggleConnection(profile: ConnectionProfile) {
  focused.value = profile.id;
  tree.select(profile.id, ROOT);
  if (opened(profile.id)) return void open.value.delete(profile.id);
  open.value.add(profile.id);
  if (desktop && !paused(profile.id)) void tree.expand(profile.id, ROOT);
}
function activate(profileId: string, row: Extract<TreeRow, { kind: "node" }>) {
  focused.value = profileId;
  tree.select(profileId, row.id);
  if (row.node.expandable) void tree.toggle(profileId, row.id);
}
/**
 * Double-clicking a table or view opens its rows, as DataGrip's own explorer
 * does. The two clicks underneath have already toggled this node twice, which
 * leaves it exactly as it was found, so opening never also moves the tree.
 */
function openRows(profileId: string, node: MetadataNode) {
  if (node.kind !== "table" && node.kind !== "view") return;
  const profile = props.profiles.find(({ id }) => id === profileId);
  if (profile) emit("open", { profile, node });
}
const opensRows = (node: MetadataNode) =>
  node.kind === "table" || node.kind === "view";
function retry(profileId: string, id: string) {
  void tree.expand(profileId, id, true);
}
function refresh(profile: ConnectionProfile) {
  focused.value = profile.id;
  pausedProfiles.value.delete(profile.id);
  open.value.add(profile.id);
  void tree.refresh(profile.id);
}
function onSearch(event: Event) {
  term.value = (event.target as HTMLInputElement).value;
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    const profileId = target.value;
    if (profileId && !paused(profileId))
      void tree.search(profileId, term.value);
  }, 180);
}
async function reveal(hit: MetadataSearchHit) {
  const profileId = target.value;
  open.value.add(profileId);
  const id = await tree.reveal(profileId, hit);
  await nextTick();
  if (
    !alive ||
    !id ||
    target.value !== profileId ||
    tree.profiles[profileId]?.selectedId !== id
  )
    return;
  treeElement.value
    ?.querySelector<HTMLElement>('[aria-selected="true"]')
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
</script>

<template>
  <div class="schema-explorer">
    <p v-if="!desktop" class="explorer-message">
      Object browsing is available in the desktop app.
    </p>
    <input
      v-else-if="profiles.length"
      class="explorer-search"
      type="search"
      aria-label="Search objects"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      :placeholder="
        targetName ? `Search ${targetName}` : 'Open a connection to search it'
      "
      :disabled="!target || paused(target)"
      :value="term"
      @input="onSearch"
    />
    <p v-if="searchScope" class="explorer-message" role="status">
      Search covers {{ searchScope }}. Browse another database in the tree to
      see its objects.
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
    <div
      ref="treeElement"
      class="explorer-tree"
      role="tree"
      aria-label="Connections and objects"
    >
      <template v-for="row in rows" :key="row.key">
        <div v-if="row.kind === 'folder'" class="connection-item" role="none">
          <button
            role="treeitem"
            class="explorer-node folder-node"
            :style="indent(0)"
            :aria-level="1"
            :aria-expanded="folderOpen(row.name)"
            @click="toggleFolder(row.name)"
            @contextmenu.prevent="openFolderMenu($event, row.name, row.held)"
          >
            <span class="explorer-twisty" aria-hidden="true">{{
              folderOpen(row.name) ? "▼" : "▶"
            }}</span>
            <TreeIcon kind="folder" label="Folder" />
            <span class="explorer-name">{{ row.name }}</span>
            <span class="explorer-detail">{{ row.held }}</span>
          </button>
          <!-- Only while it stands empty: a folder holding connections is
               those connections, and it goes when the last one is filed
               elsewhere rather than by a button of its own. -->
          <div v-if="!row.held" class="connection-item-actions">
            <button
              :aria-label="`Delete folder ${row.name}`"
              title="Delete folder"
              @click="emit('removeFolder', row.name)"
            >
              ✕
            </button>
          </div>
        </div>
        <template v-else-if="row.kind === 'connection'">
          <div class="connection-item" data-status-row role="none">
            <button
              role="treeitem"
              class="explorer-node connection-node"
              :class="{ selected: selected(row) }"
              :style="indent(row.depth)"
              :aria-level="row.depth + 1"
              :aria-expanded="desktop ? opened(row.profileId) : undefined"
              :aria-selected="selected(row)"
              :aria-busy="rootOf(row.profileId)?.loading || undefined"
              @click="toggleConnection(row.profile)"
            >
              <span class="explorer-twisty" aria-hidden="true">{{
                desktop ? (opened(row.profileId) ? "▼" : "▶") : ""
              }}</span>
              <TreeIcon :kind="row.profile.engine" />
              <span class="connection-item-main"
                ><strong>{{ row.profile.name }}</strong
                ><small
                  ><span
                    class="status-dot"
                    :data-state="stateOf(row.profileId)"
                  />{{ connectionLabel(stateOf(row.profileId)) }} ·
                  {{ engineLabel(row.profile) }} · {{ row.profile.host }}</small
                ></span
              ><span
                v-if="rootOf(row.profileId)?.loading"
                class="explorer-spinner"
                aria-hidden="true"
              />
            </button>
            <div class="connection-item-actions">
              <button
                v-if="desktop"
                :aria-label="`Refresh ${row.profile.name}`"
                title="Refresh objects"
                @click="refresh(row.profile)"
              >
                ↻</button
              ><button
                :aria-label="`Edit ${row.profile.name}`"
                title="Edit profile"
                @click="emit('edit', row.profile)"
              >
                Edit</button
              ><button
                :aria-label="`Delete ${row.profile.name}`"
                title="Delete profile"
                @click="emit('remove', row.profile)"
              >
                ×
              </button>
            </div>
          </div>
          <p
            v-if="opened(row.profileId) && paused(row.profileId)"
            class="explorer-message"
            role="status"
          >
            Objects disconnected. Refresh to reconnect.
          </p>
          <p
            v-if="tree.profiles[row.profileId]?.warning"
            class="explorer-message"
            role="status"
          >
            {{ tree.profiles[row.profileId]?.warning }}
          </p>
          <div
            v-if="opened(row.profileId) && rootOf(row.profileId)?.error"
            class="explorer-error"
            role="alert"
            :style="indent(row.depth + 1)"
          >
            <span>{{ rootOf(row.profileId)?.error }}</span
            ><button @click="retry(row.profileId, ROOT)">Retry</button>
          </div>
        </template>
        <template v-else>
          <button
            v-if="row.row.kind === 'node'"
            role="treeitem"
            class="explorer-node"
            :class="{ selected: selected(row) }"
            :style="indent(row.row.depth)"
            :aria-level="row.row.depth + 1"
            :aria-expanded="
              row.row.node.expandable ? row.row.state.expanded : undefined
            "
            :aria-selected="selected(row)"
            :aria-busy="row.row.state.loading || undefined"
            :title="
              opensRows(row.row.node)
                ? `Double-click to open the first ${DEFAULT_PAGE_SIZE} rows`
                : undefined
            "
            @click="activate(row.profileId, row.row)"
            @dblclick="openRows(row.profileId, row.row.node)"
          >
            <span class="explorer-twisty" aria-hidden="true">{{
              row.row.node.expandable
                ? row.row.state.expanded
                  ? "▼"
                  : "▶"
                : ""
            }}</span>
            <span class="explorer-name">{{ row.row.node.name }}</span>
            <span v-if="row.row.node.detail" class="explorer-detail">{{
              row.row.node.detail
            }}</span>
            <span
              v-if="row.row.state.loading"
              class="explorer-spinner"
              aria-hidden="true"
            />
          </button>
          <p
            v-else-if="row.row.kind === 'truncated'"
            role="none"
            class="explorer-marker"
            :style="indent(row.row.depth)"
          >
            Only the first {{ cap }} are listed. Use search to find the rest.
          </p>
          <p
            v-else-if="row.row.kind === 'limit'"
            role="status"
            class="explorer-marker"
            :style="indent(row.row.depth)"
          >
            {{ row.row.hidden.toLocaleString("en-US") }} more rows are open but
            not drawn. Collapse a branch, or use search.
          </p>
          <p
            v-else
            role="none"
            class="explorer-marker"
            :style="indent(row.row.depth)"
          >
            Nothing here.
          </p>
          <div
            v-if="
              row.row.kind === 'node' &&
              row.row.state.expanded &&
              row.row.state.error
            "
            class="explorer-error"
            role="alert"
            :style="indent(row.row.depth + 1)"
          >
            <span>{{ row.row.state.error }}</span
            ><button @click="retry(row.profileId, row.row.id)">Retry</button>
          </div>
        </template>
      </template>
    </div>
    <div v-if="profiles.length" class="sidebar-note">
      <span class="small-dot" />Opening a connection browses it; it does not
      start a SQL session. Objects load from their own connection, so
      uncommitted DDL appears only once it commits.
    </div>
    <FolderMenu
      ref="folderMenu"
      @data-source="(folder, engine) => emit('newInFolder', { folder, engine })"
      @remove-folder="emit('removeFolder', $event)"
    />
  </div>
</template>
