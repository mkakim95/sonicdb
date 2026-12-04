<script setup lang="ts">
import TableDesigner from "./TableDesigner.vue";
import { designerMode, columnTableId } from "../designer/entry";
import type {
  DesignerMode,
  DesignerHandoff,
} from "../designer/useTableDesigner";
import { nextTick, ref, useTemplateRef } from "vue";
import { ROOT } from "../metadata/tree";
import {
  containerMenu,
  guardedScript,
  isDataRelation,
  nodeActivation,
  objectMenu,
  parseObjectMenuId,
  scriptConsole,
  type ObjectMenuChoice,
} from "../metadata/objectActions";
import {
  MAX_CHILDREN,
  type MetadataNode,
  type MetadataSearchHit,
} from "../metadata/types";
import { useSchemaExplorer } from "../metadata/useSchemaExplorer";
import { useVirtualRows } from "../metadata/useVirtualRows";
import type { SidebarRow } from "../metadata/sidebar";
import { DEFAULT_PAGE_SIZE } from "../queries/paging";
import { connectionLabel as engineLabel } from "../connections/aws";
import type { ConnectionProfile, ConnectionPreset } from "../connections/types";
import { connectionLabel, type ConnectionState } from "../queries/status";
import { formatCount } from "../formatCount";
import TreeIcon from "./TreeIcon.vue";
import MetadataIcon from "./MetadataIcon.vue";
import FolderMenu from "./FolderMenu.vue";
import TreeMenu, { type TreeMenuItem } from "./TreeMenu.vue";
import GoToTable, { type GoToSource } from "./GoToTable.vue";
import {
  CONNECTION_COLORS,
  useConnectionColors,
  type ConnectionColor,
} from "../connections/colors";
import { parseRelationId, quoteIdentifier } from "../metadata/tableData";
import { errorText } from "../connections/errors";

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
  duplicate: [profile: ConnectionProfile];
  monitor: [profile: ConnectionProfile];
  /** An empty folder, which is the only kind the tree offers to delete. */
  removeFolder: [name: string];
  /** A new data source, filed into the folder its menu was opened on. */
  newInFolder: [request: { folder: string; engine: ConnectionPreset }];
  /** A table or view was double-clicked: open its rows. */
  open: [request: { profile: ConnectionProfile; node: MetadataNode }];
  /**
   * Open a query console connected to this database of the connection,
   * holding `sql` when the menu wrote some, and named `title` when the
   * console stands for an object rather than for the database.
   */
  console: [request: ConsoleRequest];
}>();
export interface ConsoleRequest {
  /** Run the whole tab once it opens, as Run All would. */
  run?: boolean;
  dropContext?: DesignerHandoff["dropContext"];
  onExecuted?: DesignerHandoff["onExecuted"];
  profile: ConnectionProfile;
  database: string;
  sql?: string;
  title?: string;
}

const treeElement = ref<HTMLElement | null>(null);
const cap = formatCount(MAX_CHILDREN);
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

function indent(depth: number) {
  return { paddingLeft: `${10 + depth * 13}px` };
}
function hitLabel(hit: MetadataSearchHit) {
  const name = [hit.database, hit.namespace, hit.object, hit.column]
    .filter(Boolean)
    .join(".");
  // A routine's signature or an object's origin tells overloads apart.
  return hit.detail ? `${name} ${hit.detail}` : name;
}
/**
 * One menu for every folder row rather than one per row: only one can be
 * open, and a menu per row would build a popup for each folder the tree
 * draws.
 */
const folderMenu =
  useTemplateRef<InstanceType<typeof FolderMenu>>("folderMenu");
function openFolderMenu(
  event: MouseEvent | KeyboardEvent,
  name: string,
  held: number,
) {
  void folderMenu.value?.openAt(event, name, held);
}
/**
 * Every row's own menu, on right-click or the keyboard's menu key: the
 * reference's Database Explorer puts what a row can do there, and nothing
 * but the twisty and the name is drawn on the row itself.
 */
const treeMenu = useTemplateRef<InstanceType<typeof TreeMenu>>("treeMenu");
const { colors, setColor, colorOf } = useConnectionColors();
type MenuTarget =
  | { kind: "connection"; profile: ConnectionProfile }
  | {
      kind: "database";
      profile: ConnectionProfile;
      database: string;
      node: MetadataNode;
    }
  | { kind: "object"; profile: ConnectionProfile; node: MetadataNode };
let menuTarget: MenuTarget | null = null;
const notice = ref("");
const profileOf = (id: string) => props.profiles.find((item) => item.id === id);

function connectionItems(profile: ConnectionProfile): TreeMenuItem[] {
  const current = colors.value[profile.id];
  return [
    { id: "console", label: "New Query Console", glyph: "›_" },
    ...(desktop
      ? [{ id: "monitor", label: "Database monitor…", glyph: "◷" }]
      : []),
    ...(desktop ? [{ id: "refresh", label: "Refresh", glyph: "↻" }] : []),
    { id: "edit", label: "Edit…", glyph: "✎", separated: true },
    { id: "duplicate", label: "Duplicate", glyph: "⧉" },
    {
      id: "color",
      label: "Color",
      glyph: "●",
      children: [
        { id: "color:", label: "None", current: !current },
        ...CONNECTION_COLORS.map((color) => ({
          id: `color:${color.name}`,
          label: color.label,
          swatch: color.value,
          current: current === color.name,
        })),
      ],
    },
    {
      id: "delete",
      label: "Delete…",
      glyph: "✕",
      danger: true,
      separated: true,
    },
  ];
}
function objectItems(
  profile: ConnectionProfile,
  node: MetadataNode,
): TreeMenuItem[] {
  // A schema, like a ClickHouse database, can create the relations it holds.
  if (node.kind === "namespace") {
    const create = containerMenu(node, profile.engine, profile.readOnly);
    return [
      ...create,
      {
        id: "copy",
        label: "Copy Name",
        glyph: "⎘",
        separated: create.length > 0,
      },
    ];
  }
  return objectMenu(node, profile.readOnly, columnParent(profile, node));
}

function openConnectionMenu(event: MouseEvent | KeyboardEvent, id: string) {
  const profile = profileOf(id);
  if (!profile) return;
  menuTarget = { kind: "connection", profile };
  void treeMenu.value?.openAt(
    event,
    `Connection ${profile.name}`,
    connectionItems(profile),
  );
}
function openNodeMenu(
  event: MouseEvent | KeyboardEvent,
  profileId: string,
  node: MetadataNode,
) {
  const profile = profileOf(profileId);
  if (!profile) return;
  if (node.kind === "database") {
    menuTarget = { kind: "database", profile, database: node.name, node };
    void treeMenu.value?.openAt(event, `Database ${node.name}`, [
      { id: "console", label: "New Query Console", glyph: "›_" },
      ...(desktop ? [{ id: "refresh", label: "Refresh", glyph: "↻" }] : []),
      ...containerMenu(node, profile.engine, profile.readOnly),
      { id: "copy", label: "Copy Name", glyph: "⎘", separated: true },
    ]);
    return;
  }
  const items = objectItems(profile, node);
  if (!items.length) return;
  menuTarget = { kind: "object", profile, node };
  void treeMenu.value?.openAt(event, `${node.kind} ${node.name}`, items);
}

/**
 * The database a console on this object connects to, and the object's name
 * as a statement spells it. On ClickHouse the object's database is its
 * namespace, and the console opens on it so an unqualified name resolves
 * there too.
 */
function relationConsole(profile: ConnectionProfile, node: MetadataNode) {
  const relation = parseRelationId(node.id);
  if (!relation) return null;
  return {
    database: relation.database ?? relation.namespace,
    from: [relation.namespace, relation.relation]
      .map((part) => quoteIdentifier(profile.engine, part))
      .join("."),
  };
}

async function copyName(name: string) {
  try {
    await navigator.clipboard.writeText(name);
    notice.value = "";
  } catch {
    notice.value = `Could not copy ${name} to the clipboard.`;
  }
}

async function showDdl(profile: ConnectionProfile, node: MetadataNode) {
  // A table or view keeps its established definition path; every other
  // object is read by the backend, which also names the console's database.
  if (!isDataRelation(node.kind)) return showDefinition(profile, node);
  const target = relationConsole(profile, node);
  if (!target) return;
  notice.value = "";
  try {
    const ddl = await tree.ddl(profile.id, node.id);
    emit("console", {
      profile,
      database: target.database,
      sql: ddl.endsWith("\n") ? ddl : `${ddl}\n`,
      title: `${node.name} DDL`,
    });
  } catch (error) {
    notice.value = `Could not read the definition of ${node.name}: ${errorText(error)}`;
  }
}

/**
 * A reply is applied only if the profile, its route and the tree are what
 * they were when the request began; after an edit, a refresh or a deletion it
 * is dropped, and no console opens against the wrong target.
 */
const staleGuard = (profile: ConnectionProfile) => ({
  profile: () => profileOf(profile.id),
  generation: () => tree.generation(profile.id),
});

async function showDefinition(profile: ConnectionProfile, node: MetadataNode) {
  notice.value = "";
  try {
    const script = await guardedScript(profile, staleGuard(profile), () =>
      tree.definitionSql(profile.id, node.id),
    );
    if (script) emit("console", scriptConsole(profile, script));
  } catch (error) {
    notice.value = `Could not read the definition of ${node.name}: ${errorText(error)}`;
  }
}

/** Prepare a Create, Edit or Drop script. It only opens SQL; nothing runs. */
async function prepareScript(
  profile: ConnectionProfile,
  node: MetadataNode,
  choice: ObjectMenuChoice,
) {
  notice.value = "";
  try {
    const script = await guardedScript(profile, staleGuard(profile), () =>
      tree.objectSql(
        profile.id,
        node.id,
        choice.action,
        choice.action === "create" ? choice.kind : null,
      ),
    );
    if (script) emit("console", scriptConsole(profile, script));
  } catch (error) {
    notice.value = `Could not prepare the ${choice.action} script for ${node.name}: ${errorText(error)}`;
  }
}

function columnParent(profile: ConnectionProfile, node: MetadataNode) {
  const id = columnTableId(node);
  return id
    ? (tree.profiles[profile.id]?.nodes[id]?.node ?? undefined)
    : undefined;
}
let designerGeneration = 0;
const designer = ref<{
  generation: number;
  profile: ConnectionProfile;
  mode: DesignerMode;
} | null>(null);
function openDesigner(
  profile: ConnectionProfile,
  node: MetadataNode,
  id: string,
) {
  const mode = designerMode(
    profile.engine,
    node,
    id,
    columnParent(profile, node),
  );
  if (mode && !profile.readOnly)
    designer.value = { generation: ++designerGeneration, profile, mode };
  return !!mode;
}
function handoff(request: DesignerHandoff) {
  const profile = designer.value?.profile;
  if (!request.run) designer.value = null;
  if (profile)
    emit("console", {
      profile,
      database: request.database,
      sql: request.sql,
      title: request.title,
      run: request.run,
      onExecuted: request.onExecuted,
      dropContext: request.dropContext,
    });
}

function chooseFromMenu(id: string) {
  const target = menuTarget;
  if (!target) return;
  const { profile } = target;
  if (id.startsWith("color:")) {
    setColor(profile.id, (id.slice(6) as ConnectionColor) || null);
    return;
  }
  if (target.kind === "connection") {
    if (id === "console")
      emit("console", { profile, database: profile.database });
    else if (id === "monitor") emit("monitor", profile);
    else if (id === "refresh") refresh(profile);
    else if (id === "edit") emit("edit", profile);
    else if (id === "duplicate") emit("duplicate", profile);
    else if (id === "delete") emit("remove", profile);
    return;
  }
  if (target.kind === "database") {
    if (id.startsWith("design:") && openDesigner(profile, target.node, id))
      return;
    if (id === "console")
      emit("console", { profile, database: target.database });
    else if (id === "refresh") refresh(profile);
    else if (id === "copy") void copyName(target.database);
    else {
      const choice = parseObjectMenuId(id);
      if (choice) void prepareScript(profile, target.node, choice);
    }
    return;
  }
  const { node } = target;
  if (id.startsWith("design:") && openDesigner(profile, node, id)) return;
  const choice = parseObjectMenuId(id);
  if (choice) void prepareScript(profile, node, choice);
  else if (id === "copy") void copyName(node.name);
  else if (id === "open") emit("open", { profile, node });
  else if (id === "ddl") void showDdl(profile, node);
  else if (id === "select") {
    const target = relationConsole(profile, node);
    if (target)
      emit("console", {
        profile,
        database: target.database,
        sql: `SELECT * FROM ${target.from};\n`,
      });
  }
}
/**
 * ⌘O looks in every connection open in the tree, in every database open
 * under each: the ones a user has already said they are working in.
 */
const goTo = useTemplateRef<InstanceType<typeof GoToTable>>("goTo");
function goToSources(): GoToSource[] {
  if (!desktop) return [];
  return props.profiles
    .filter((profile) => opened(profile.id) && !paused(profile.id))
    .map((profile) => ({
      profile,
      databases: tree.openDatabases(profile.id),
    }));
}
function searchSource(source: GoToSource, text: string) {
  return tree.searchObjects(source.profile.id, text, source.databases);
}
defineExpose({
  goToTable: () => goTo.value?.open(),
  revealTable: (request: { profileId: string; hit: MetadataSearchHit }) =>
    reveal(request.hit, request.profileId),
});

function onSearch(event: Event) {
  searchFor((event.target as HTMLInputElement).value);
}
/**
 * Double-clicking a table or view opens its rows, as DataGrip's own explorer
 * does; any other object opens its definition. The two clicks underneath have
 * already toggled this node twice, which leaves it exactly as it was found,
 * so opening never also moves the tree.
 */
function openNode(profileId: string, node: MetadataNode) {
  const profile = props.profiles.find(({ id }) => id === profileId);
  if (!profile) return;
  const activation = nodeActivation(node);
  if (activation === "rows") emit("open", { profile, node });
  else if (activation === "definition") void showDefinition(profile, node);
}
const opensRows = (node: MetadataNode) => isDataRelation(node.kind);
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
      Search covers {{ searchScope }}. Expand another database in the tree to
      search it too.
    </p>
    <p v-if="listenerError" class="explorer-message" role="status">
      {{ listenerError }}
    </p>
    <p v-if="notice" class="explorer-message" role="alert">
      {{ notice }}
    </p>
    <p v-if="state?.searchError" class="explorer-message" role="status">
      {{ state.searchError }}
    </p>
    <p
      v-for="failure in state?.searchFailures ?? []"
      :key="`${failure.database ?? ''}/${failure.group}`"
      class="explorer-message"
      role="status"
    >
      Could not search {{ failure.group
      }}{{ failure.database ? ` in ${failure.database}` : "" }}:
      {{ failure.message }}
    </p>
    <div v-if="state?.hits.length" class="explorer-hits">
      <button
        v-for="hit in state.hits"
        :key="hit.path[hit.path.length - 1] ?? hitLabel(hit)"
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
        :class="{
          'colored-descendant':
            row.kind === 'object' && !!colorOf(row.profileId),
        }"
        :style="
          row.kind !== 'folder'
            ? { '--connection-color': colorOf(row.profileId) || undefined }
            : undefined
        "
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
            @keydown.shift.f10.prevent="
              openFolderMenu($event, row.name, row.held)
            "
            @keydown.context-menu.prevent="
              openFolderMenu($event, row.name, row.held)
            "
          >
            <span class="explorer-twisty" aria-hidden="true">{{
              folderOpen(row.name) ? "▼" : "▶"
            }}</span>
            <TreeIcon kind="folder" label="Folder" />
            <span class="explorer-name">{{ row.name }}</span>
            <span class="explorer-detail">{{ row.held }}</span>
          </button>
        </div>
        <template v-else-if="row.kind === 'connection'">
          <div class="connection-item" data-status-row role="none">
            <button
              role="treeitem"
              class="explorer-node connection-node"
              :class="{
                selected: selected(row),
                colored: !!colorOf(row.profileId),
              }"
              :style="indent(row.depth)"
              :aria-level="row.depth + 1"
              :aria-expanded="desktop ? opened(row.profileId) : undefined"
              :aria-selected="selected(row)"
              :aria-busy="rootOf(row.profileId)?.loading || undefined"
              @click="toggleConnection(row.profile)"
              @contextmenu.prevent="openConnectionMenu($event, row.profileId)"
              @keydown.shift.f10.prevent="
                openConnectionMenu($event, row.profileId)
              "
              @keydown.context-menu.prevent="
                openConnectionMenu($event, row.profileId)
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
              ><abbr
                v-if="row.profile.readOnly"
                class="read-only-badge"
                title="Read-only connection"
                >RO</abbr
              ><span
                v-if="rootOf(row.profileId)?.loading"
                class="explorer-spinner"
                aria-hidden="true"
              />
            </button>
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
            :class="{
              selected: selected(row),
              'explorer-group': row.row.node.kind === 'group',
            }"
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
            @dblclick="openNode(row.profileId, row.row.node)"
            @contextmenu.prevent="
              openNodeMenu($event, row.profileId, row.row.node)
            "
            @keydown.shift.f10.prevent="
              openNodeMenu($event, row.profileId, row.row.node)
            "
            @keydown.context-menu.prevent="
              openNodeMenu($event, row.profileId, row.row.node)
            "
          >
            <span class="explorer-twisty" aria-hidden="true">{{
              row.row.node.expandable
                ? row.row.state.expanded
                  ? "▼"
                  : "▶"
                : ""
            }}</span>
            <MetadataIcon
              :kind="
                row.row.node.kind === 'column' && row.row.node.primaryKey
                  ? 'primaryKey'
                  : row.row.node.kind
              "
            />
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
    <FolderMenu
      ref="folderMenu"
      @data-source="(folder, engine) => emit('newInFolder', { folder, engine })"
      @remove-folder="emit('removeFolder', $event)"
    />
    <TableDesigner
      v-if="designer"
      :key="designer.generation"
      :api="tree"
      :profile="designer.profile"
      :mode="designer.mode"
      :guard="staleGuard(designer.profile)"
      @close="designer = null"
      @handoff="handoff"
    />
    <TreeMenu ref="treeMenu" @choose="chooseFromMenu" />
    <GoToTable
      ref="goTo"
      :sources="goToSources"
      :search="searchSource"
      @open="emit('open', $event)"
    />
  </div>
</template>
