<script setup lang="ts">
import { nextTick, ref, useTemplateRef } from "vue";
import { ROOT } from "../metadata/tree";
import {
  MAX_CHILDREN,
  type MetadataNode,
  type MetadataSearchHit,
} from "../metadata/types";
import { useSchemaExplorer } from "../metadata/useSchemaExplorer";
import { useVirtualRows } from "../metadata/useVirtualRows";
import type { SidebarRow } from "../metadata/sidebar";
import { DEFAULT_PAGE_SIZE } from "../queries/paging";
import type { ConnectionProfile, Engine } from "../connections/types";
import { connectionLabel, type ConnectionState } from "../queries/status";
import TreeIcon from "./TreeIcon.vue";
import FolderMenu from "./FolderMenu.vue";
import ObjectMenu from "./ObjectMenu.vue";

/**
 * One tree for the whole sidebar: every connection is a root row and its
 * databases hang under it, the way DataGrip's Database Explorer holds a data
 * source, and a connection that names a folder hangs under that folder
 * instead. The profiles and their states are handed down already derived;
 * this component owns nothing but its markup — what is open, what was
 * searched and the tree itself are `useSchemaExplorer`'s, and the rows come
 * from `sidebarRows`.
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
  /** Open a query console connected to this database of the connection. */
  console: [request: { profile: ConnectionProfile; database: string }];
}>();

const treeElement = ref<HTMLElement | null>(null);
const cap = MAX_CHILDREN.toLocaleString("en-US");
const {
  desktop,
  tree,
  term,
  listenerError,
  target,
  targetName,
  searchScope,
  state,
  rows,
  paused,
  opened,
  folderOpen,
  rootOf,
  selected,
  toggleFolder,
  toggleConnection,
  activate,
  retry,
  refresh,
  searchFor,
  reveal,
} = useSchemaExplorer(props, {
  // The one thing the explorer's state cannot do for itself: the row it
  // selected may not be drawn at all, so it is scrolled to by its place in
  // the list first, and then by its element, which knows its exact height.
  scrollToSelected: async () => {
    const index = rows.value.findIndex(
      (row) => row.kind === "object" && selected(row),
    );
    if (index < 0) return;
    scrollToIndex(index);
    await nextTick();
    treeElement.value
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  },
});

/**
 * Only the rows in view are drawn. A table of a thousand columns is a
 * thousand rows, and the tree used to draw every open one, which made each
 * click re-render all of them and capped the tree at 2,000.
 */
const { drawn, before, after, measure, onScroll, scrollToIndex } =
  useVirtualRows<SidebarRow>({
    rows,
    key: (row) => row.key,
    kind: (row) =>
      row.kind === "object"
        ? row.row.kind === "node"
          ? "node"
          : "marker"
        : row.kind,
    estimates: { folder: 27, connection: 46, node: 25, marker: 25 },
    host: treeElement,
  });

const stateOf = (id: string): ConnectionState => props.states[id] ?? "none";
const engineLabel = (profile: ConnectionProfile) =>
  profile.engine === "postgresql" ? "PostgreSQL" : "ClickHouse";

function indent(depth: number) {
  return { paddingLeft: `${10 + depth * 13}px` };
}
function hitLabel(hit: MetadataSearchHit) {
  return [hit.database, hit.namespace, hit.object, hit.column]
    .filter(Boolean)
    .join(".");
}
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
/**
 * A database row, and a connection row standing for the database its profile
 * names, open the menu that starts a console there. Nothing below a database
 * does yet: a schema or a table is not where the reference offers it first.
 */
const objectMenu =
  useTemplateRef<InstanceType<typeof ObjectMenu>>("objectMenu");
function openObjectMenu(
  event: MouseEvent,
  profileId: string,
  database: string,
) {
  const profile = props.profiles.find(({ id }) => id === profileId);
  if (profile && database)
    void objectMenu.value?.openAt(event, profile, database);
}
function onSearch(event: Event) {
  searchFor((event.target as HTMLInputElement).value);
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
      @scroll="onScroll"
    >
      <div
        class="tree-spacer"
        aria-hidden="true"
        :style="{ height: `${before}px` }"
      />
      <div
        v-for="{ row } in drawn"
        :key="row.key"
        :ref="measure(row)"
        class="tree-slot"
        role="none"
      >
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
              @contextmenu.prevent="
                openObjectMenu($event, row.profileId, row.profile.database)
              "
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
            @contextmenu.prevent="
              row.row.node.kind === 'database' &&
              openObjectMenu($event, row.profileId, row.row.node.name)
            "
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
      </div>
      <div
        class="tree-spacer"
        aria-hidden="true"
        :style="{ height: `${after}px` }"
      />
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
    <ObjectMenu ref="objectMenu" @console="emit('console', $event)" />
  </div>
</template>
