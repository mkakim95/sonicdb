<script setup lang="ts">
import { isProduction, markProduction } from "../connections/production";
import {
  entryFor,
  useRelationLibrary,
  resolveEntry,
} from "../metadata/relationLibrary";
const library = useRelationLibrary();
import JoinBuilder from "./JoinBuilder.vue";
import TableDesigner from "./TableDesigner.vue";
import { designerMode, columnTableId } from "../designer/entry";
import { diagramRequest, type DiagramRequest } from "../diagram/target";
import type {
  DesignerMode,
  DesignerHandoff,
} from "../designer/useTableDesigner";
import { metadataApi } from "../metadata/api";
import {
  generateSql,
  generationInput,
  type SqlAction,
  type GenerationInput,
} from "../queries/generateSql";
import {
  shallowRef,
  watch,
  onBeforeUnmount,
  computed,
  nextTick,
  ref,
  useTemplateRef,
} from "vue";
import { ROOT, SEPARATOR } from "../metadata/tree";
import {
  containerMenu,
  guardedScript,
  objectProfileTarget,
  isDataRelation,
  nodeActivation,
  objectMenu,
  parseObjectMenuId,
  scriptConsole,
  type ObjectMenuChoice,
} from "../metadata/objectActions";
import {
  MAX_CHILDREN,
  MIN_SEARCH_CHARS,
  type MetadataNode,
  type MetadataSearchHit,
} from "../metadata/types";
import { useSchemaExplorer } from "../metadata/useSchemaExplorer";
import { useTreeKeyboard } from "../metadata/useTreeKeyboard";
import { useVirtualRows } from "../metadata/useVirtualRows";
import type { SidebarRow } from "../metadata/sidebar";
import { DEFAULT_PAGE_SIZE } from "../queries/paging";
import { connectionLabel as engineLabel } from "../connections/aws";
import { connectionAddress } from "../connections/kube";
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
import { shortcutLabel } from "../platform/shortcutLabels";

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
  sessionDatabase: string;
  sessionActive: boolean;
}>();
const emit = defineEmits<{
  edit: [profile: ConnectionProfile];
  remove: [profile: ConnectionProfile];
  duplicate: [profile: ConnectionProfile];
  monitor: [profile: ConnectionProfile];
  diagram: [request: DiagramRequest];
  /** An empty folder, which is the only kind the tree offers to delete. */
  removeFolder: [name: string];
  renameFolder: [name: string];
  moveToFolder: [id: string, folder: string];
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
  insert: [sql: string];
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
  selectFolder,
  selectConnection,
  collapseAll,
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
const kindDescription = (kind: MetadataNode["kind"]) =>
  kind.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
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
  menuTarget = null;
  void folderMenu.value?.openAt(event, name, held);
}
/** The same menu opens from the row action button, context click, or keyboard. */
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
onBeforeUnmount(() => {
  menuTarget = null;
});
const notice = ref("");
const profileOf = (id: string) => props.profiles.find((item) => item.id === id);

function connectionItems(profile: ConnectionProfile): TreeMenuItem[] {
  const current = colors.value[profile.id];
  return [
    { id: "console", label: "New query console", glyph: "›_" },
    ...(desktop && !profile.redshiftDataApi
      ? [{ id: "monitor", label: "Session monitor…", glyph: "◷" }]
      : []),
    ...(desktop && !profile.redshiftDataApi
      ? [{ id: "refresh", label: "Refresh", glyph: "↻" }]
      : []),
    { id: "edit", label: "Edit…", glyph: "✎", separated: true },
    { id: "duplicate", label: "Duplicate", glyph: "⧉" },
    {
      id: "folder",
      label: "Move to folder",
      glyph: "▱",
      children: [
        { id: "folder:", label: "No folder", current: !profile.folder },
        ...[
          ...new Set([
            ...props.madeFolders,
            ...props.profiles.map((p) => p.folder).filter(Boolean),
          ]),
        ]
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({
            id: "folder:" + name,
            label: name,
            current: profile.folder === name,
          })),
      ],
    },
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
      id: "production",
      label: isProduction(profile.id)
        ? "Remove production marker"
        : "Mark as production",
      glyph: "!",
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
        label: "Copy name",
        glyph: "⎘",
        separated: create.length > 0 || desktop,
      },
    ];
  }
  return objectMenu(
    node,
    profile.readOnly,
    columnParent(profile, node),
    profile.engine,
  );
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
const diagramItem = { id: "diagram", label: "ER Diagram", glyph: "▧" };
function openNodeMenu(
  event: MouseEvent | KeyboardEvent,
  profileId: string,
  node: MetadataNode,
  fromSearch = false,
) {
  const profile = profileOf(profileId);
  if (!profile) return;
  if (node.kind === "database") {
    menuTarget = { kind: "database", profile, database: node.name, node };
    void treeMenu.value?.openAt(event, `Database ${node.name}`, [
      { id: "console", label: "New query console", glyph: "›_" },
      ...(desktop ? [{ id: "refresh", label: "Refresh", glyph: "↻" }] : []),
      ...(desktop && diagramRequest(profile, node) ? [diagramItem] : []),
      ...containerMenu(node, profile.engine, profile.readOnly),
      { id: "copy", label: "Copy name", glyph: "⎘", separated: true },
    ]);
    return;
  }
  const items = fromSearch
    ? objectMenu(node, true, undefined, profile.engine)
    : objectItems(profile, node);
  if (
    desktop &&
    node.kind === "table" &&
    profile.engine !== "clickhouse" &&
    !profile.redshiftDataApi
  ) {
    items
      .find((item) => item.id === "generate")
      ?.children?.push({ id: "generate:join", label: "JOIN related tables…" });
  }
  if (desktop && diagramRequest(profile, node)) {
    const ddlIndex = items.findIndex(({ id }) => id === "ddl");
    items.splice(ddlIndex + 1, 0, diagramItem);
  }
  if (qualifiedName(profile, node))
    items.push(
      {
        id: "insert",
        label: "Insert into editor",
        glyph: "›_",
        separated: true,
      },
      { id: "copy-qualified", label: "Copy qualified name", glyph: "⎘" },
    );
  const entry = entryFor(profile, node);
  if (entry)
    items.push({
      id: "favorite",
      label: library.has(entry) ? "Remove from favorites" : "Add to favorites",
      glyph: "☆",
      separated: true,
    });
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

function qualifiedName(profile: ConnectionProfile, node: MetadataNode) {
  const columnParentId = columnTableId(node);
  const relation = parseRelationId(columnParentId ?? node.id);
  if (!relation || (!columnParentId && !isDataRelation(node.kind))) return "";
  const parts = [relation.namespace, relation.relation];
  if (columnParentId)
    parts.push(node.id.slice(node.id.lastIndexOf(SEPARATOR) + 1));
  return parts.map((part) => quoteIdentifier(profile.engine, part)).join(".");
}

const canDragObject = (node: MetadataNode) =>
  node.kind === "column" || isDataRelation(node.kind);

function dragObject(event: DragEvent, profileId: string, node: MetadataNode) {
  const profile = profileOf(profileId);
  const sql = profile && qualifiedName(profile, node);
  if (!sql || !event.dataTransfer) return event.preventDefault();
  event.dataTransfer.setData("text/plain", sql);
  event.dataTransfer.effectAllowed = "copy";
}

const connectionDragType = "application/x-sonicdb-connection";
const draggedConnection = ref<ConnectionProfile | null>(null);

function dragConnection(event: DragEvent, profile: ConnectionProfile) {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData(connectionDragType, profile.id);
  event.dataTransfer.effectAllowed = "move";
  draggedConnection.value = profile;
}

function moveOverFolder(event: DragEvent, folder: string) {
  if (
    !draggedConnection.value ||
    draggedConnection.value.folder === folder ||
    !event.dataTransfer?.types.includes(connectionDragType)
  )
    return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
}

function dropConnection(event: DragEvent, folder: string) {
  const profile = draggedConnection.value;
  if (
    !profile ||
    event.dataTransfer?.getData(connectionDragType) !== profile.id
  )
    return;
  event.preventDefault();
  draggedConnection.value = null;
  if (profile.folder !== folder) emit("moveToFolder", profile.id, folder);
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

async function openGenerated(
  target: Extract<MenuTarget, { kind: "object" }>,
  action: SqlAction,
) {
  const { profile, node } = target;
  const route = relationConsole(profile, node);
  const ref = parseRelationId(node.id);
  if (
    !route ||
    !ref ||
    ref.relation !== node.name ||
    !isDataRelation(node.kind) ||
    profile.redshiftDataApi
  )
    return;
  notice.value = "";
  const generation = tree.generation(profile.id);
  const current = () =>
    menuTarget === target &&
    profileOf(profile.id) === profile &&
    tree.generation(profile.id) === generation;
  try {
    const result = await guardedScript(
      profile,
      staleGuard(profile),
      async () => {
        const base: GenerationInput = {
          engine: profile.engine,
          namespace: ref.namespace,
          name: ref.relation,
          primary: null,
          ordinary: false,
          readOnly: true,
          columns: [],
        };
        if (action === "count") return base;
        if (profile.engine !== "clickhouse" || action !== "columns") {
          try {
            return generationInput(
              profile,
              node,
              await metadataApi.relation(profile.id, node.id),
            );
          } catch (error) {
            if (action !== "columns" || !current()) throw error;
          }
        }
        const listing = await metadataApi.children(profile.id, node.id, true);
        if (listing.truncated)
          throw new Error("The column listing is incomplete.");
        return {
          ...base,
          columns: listing.nodes
            .filter((n) => n.kind === "column")
            .map(({ name }) => ({ name })),
        };
      },
    );
    const live = profileOf(profile.id);
    if (!current() || !live || !result) return;
    const sql = generateSql(
      { ...result, readOnly: result.readOnly || live.readOnly },
      action,
    );
    if (!sql)
      throw new Error(
        "Check the visible columns, write permissions, statement size and complete primary key.",
      );
    emit(
      "console",
      scriptConsole(live, {
        sql,
        title: node.name + " SQL",
        database: route.database,
      }),
    );
  } catch (error) {
    if (current()) notice.value = "Could not generate SQL. " + errorText(error);
  }
}

const join = shallowRef<{
  profile: ConnectionProfile;
  root: string;
  database: string;
  route: string;
  generation: number;
}>();
const joinCurrent = computed(() => {
  const active = join.value;
  if (!active) return false;
  const live = profileOf(active.profile.id);
  return (
    !!live &&
    objectProfileTarget(live) === active.route &&
    tree.generation(live.id) === active.generation
  );
});
watch(joinCurrent, (valid) => {
  if (!valid) join.value = undefined;
});
function openJoinDraft(sql: string) {
  const active = join.value;
  if (!active || !joinCurrent.value) return;
  join.value = undefined;
  emit(
    "console",
    scriptConsole(profileOf(active.profile.id)!, {
      database: active.database,
      sql,
      title: "JOIN query",
    }),
  );
}

function chooseFromMenu(id: string) {
  const target = menuTarget;
  if (!target) return;
  const { profile } = target;
  if (id === "favorite" && target.kind === "object") {
    const entry = entryFor(profile, target.node);
    if (entry && resolveEntry(entry, props.profiles)) library.toggle(entry);
    return;
  }
  if (id === "diagram" && target.kind !== "connection") {
    const request = diagramRequest(profile, target.node);
    if (request) emit("diagram", request);
    return;
  }
  if (id.startsWith("folder:") && target.kind === "connection") {
    emit("moveToFolder", profile.id, id.slice(7));
    return;
  }
  if (id.startsWith("color:")) {
    setColor(profile.id, (id.slice(6) as ConnectionColor) || null);
    return;
  }
  if (target.kind === "connection") {
    if (id === "production") {
      if (!markProduction(profile.id, !isProduction(profile.id)))
        notice.value =
          "Production marker changed for this window only. Local storage is unavailable.";
    } else if (id === "console")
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
  if (id === "generate:join") {
    const database = parseRelationId(node.id)?.database;
    if (database && profileOf(profile.id) === profile)
      join.value = {
        profile,
        root: node.id,
        database,
        route: objectProfileTarget(profile),
        generation: tree.generation(profile.id),
      };
    return;
  }
  if (id.startsWith("generate:"))
    return void openGenerated(target, id.slice(9) as SqlAction);
  if (id.startsWith("design:") && openDesigner(profile, node, id)) return;
  const choice = parseObjectMenuId(id);
  if (choice) void prepareScript(profile, node, choice);
  else if (id === "copy") void copyName(node.name);
  else if (id === "insert" || id === "copy-qualified") {
    const sql = qualifiedName(profile, node);
    if (sql && id === "insert") emit("insert", sql);
    else if (sql) void copyName(sql);
  } else if (id === "open") emit("open", { profile, node });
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
const goTo = useTemplateRef<InstanceType<typeof GoToTable>>("goTo");
const goToProfiles = computed(() =>
  desktop ? props.profiles.filter((profile) => !profile.redshiftDataApi) : [],
);
function goToSources(): GoToSource[] {
  return goToProfiles.value.map((profile) => {
    const databases = opened(profile.id) ? tree.openDatabases(profile.id) : [];
    if (profile.id === props.sessionProfileId && props.sessionDatabase)
      return {
        profile,
        databases: [
          props.sessionDatabase,
          ...databases.filter((name) => name !== props.sessionDatabase),
        ],
      };
    return { profile, databases };
  });
}
const openProfileIds = () =>
  goToProfiles.value
    .filter(({ id }) => opened(id) && !paused(id))
    .map(({ id }) => id);
function searchSource(source: GoToSource, text: string) {
  return tree.searchObjects(source.profile.id, text, source.databases);
}
const refreshProfile = computed(
  () => profileOf(target.value) ?? props.profiles[0],
);
defineExpose({
  collapseAll,
  canRefresh: computed(
    () =>
      desktop &&
      !!refreshProfile.value &&
      !refreshProfile.value.redshiftDataApi,
  ),
  refreshCurrent: () => {
    if (refreshProfile.value) refresh(refreshProfile.value);
  },
  goToTable: () => goTo.value?.open(),
  focusSearch,
  revealTable: (request: { profileId: string; hit: MetadataSearchHit }) =>
    reveal(request.hit, request.profileId),
});

function onSearch(event: Event) {
  searchFor((event.target as HTMLInputElement).value);
}
const searchInput = ref<HTMLInputElement | null>(null);
async function focusSearch() {
  if (
    !goToProfiles.value.some(({ id }) => id === target.value && !paused(id))
  ) {
    const profile = goToProfiles.value.find(({ id }) => !paused(id));
    if (!profile) return;
    selectConnection(profile.id);
    await nextTick();
  }
  searchInput.value?.focus();
}
const hitList = ref<HTMLElement | null>(null);
const searchable = computed(
  () =>
    term.value.trim().length >= MIN_SEARCH_CHARS &&
    !!target.value &&
    !paused(target.value),
);
const searching = computed(
  () =>
    searchable.value &&
    (state.value?.term !== term.value.trim() || state.value?.searching),
);
const hits = computed(() => {
  if (!searchable.value || searching.value) return [];
  return (state.value?.hits ?? []).flatMap((hit) => {
    const node = tree.nodeForHit(target.value, hit);
    return node ? [{ hit, node }] : [];
  });
});
function searchKey(event: KeyboardEvent) {
  const buttons = [
    ...(hitList.value?.querySelectorAll<HTMLButtonElement>(".explorer-hit") ??
      []),
  ];
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "Escape") {
    searchFor("");
    searchInput.value?.focus();
  } else if (!buttons.length) return;
  else if (event.key === "ArrowDown")
    buttons[(at + 1) % buttons.length]?.focus();
  else if (event.key === "ArrowUp")
    buttons[at <= 0 ? buttons.length - 1 : at - 1]?.focus();
  else if (event.key === "Enter" && at === -1) buttons[0]?.click();
  else return;
  event.preventDefault();
  event.stopPropagation();
}
function toggleRow(row: SidebarRow) {
  if (row.kind === "folder") toggleFolder(row.name);
  else if (row.kind === "connection") toggleConnection(row.profile);
  else if (row.row.kind === "node") activate(row.profileId, row.row);
}
const { onRowFocus, itemPositions, tabStop, treeKey } = useTreeKeyboard({
  rows,
  drawn,
  host: treeElement,
  scrollToIndex,
  selectRow(row) {
    if (row.kind === "folder") selectFolder(row.name);
    else if (row.kind === "connection") selectConnection(row.profileId);
    else if (row.row.kind === "node") activate(row.profileId, row.row, false);
  },
  toggleRow,
  openRow(row) {
    if (
      row.kind === "object" &&
      row.row.kind === "node" &&
      nodeActivation(row.row.node)
    ) {
      activate(row.profileId, row.row, false);
      openNode(row.profileId, row.row.node);
    } else toggleRow(row);
  },
});
function rowActions(event: MouseEvent, row: SidebarRow) {
  if (row.kind === "folder") openFolderMenu(event, row.name, row.held);
  else if (row.kind === "connection") openConnectionMenu(event, row.profileId);
  else if (row.row.kind === "node")
    openNodeMenu(event, row.profileId, row.row.node);
}
function hasActions(row: SidebarRow) {
  if (row.kind !== "object") return true;
  const profile = profileOf(row.profileId);
  return (
    !!profile &&
    row.row.kind === "node" &&
    (row.row.node.kind === "database" ||
      objectItems(profile, row.row.node).length > 0)
  );
}
function rowName(row: SidebarRow) {
  return row.kind === "folder"
    ? row.name
    : row.kind === "connection"
      ? row.profile.name
      : row.row.kind === "node"
        ? row.row.node.name
        : "";
}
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
    <p
      v-else-if="profiles.length && targetName"
      class="explorer-scope"
      :title="targetName"
    >
      Search in {{ targetName }}
    </p>
    <input
      v-if="desktop && profiles.length"
      ref="searchInput"
      @keydown="searchKey"
      class="explorer-search"
      type="search"
      aria-label="Search objects"
      :title="shortcutLabel('focusSidebarSearch')"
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
    <p v-if="term.trim().length === 1" class="explorer-message" role="status">
      Type at least {{ MIN_SEARCH_CHARS }} characters to search.
    </p>
    <p v-else-if="searching" class="explorer-message" role="status">
      Searching…
    </p>
    <p
      v-else-if="
        searchable &&
        !hits.length &&
        !state?.searchError &&
        !state?.searchFailures.length
      "
      class="explorer-message"
      role="status"
    >
      No objects match “{{ term.trim() }}”.
    </p>
    <p
      v-if="searchScope && searchable && !searching"
      class="explorer-message"
      role="status"
    >
      Search covers {{ searchScope }}. Expand another database in the tree to
      search it too.
    </p>
    <p v-if="listenerError" class="explorer-message" role="status">
      {{ listenerError }}
      <button
        class="notice-dismiss"
        aria-label="Dismiss automatic update notice"
        @click="listenerError = ''"
      >
        ×
      </button>
    </p>
    <p v-if="notice" class="explorer-message" role="alert">
      {{ notice }}
      <button
        class="notice-dismiss"
        aria-label="Dismiss explorer notice"
        @click="notice = ''"
      >
        ×
      </button>
    </p>
    <p
      v-for="failure in searchable && !searching
        ? (state?.searchFailures ?? [])
        : []"
      :key="`${failure.database ?? ''}/${failure.group}`"
      class="explorer-message"
      role="status"
    >
      Could not search {{ failure.group
      }}{{ failure.database ? ` in ${failure.database}` : "" }}:
      {{ failure.message }}
    </p>
    <div
      v-if="hits.length"
      ref="hitList"
      class="explorer-hits"
      @keydown="searchKey"
    >
      <button
        v-for="{ hit, node } in hits"
        :key="node.id"
        class="explorer-hit"
        :title="`${hitLabel(hit)} · Right-click for actions`"
        :aria-label="hitLabel(hit)"
        :aria-description="`${kindDescription(hit.kind)}. Press Shift+F10 for actions.`"
        :draggable="canDragObject(node)"
        @dragstart="dragObject($event, target, node)"
        @click="$event.detail < 2 && reveal(hit)"
        @dblclick="openNode(target, node)"
        @contextmenu.prevent="openNodeMenu($event, target, node, true)"
        @keydown.shift.f10.prevent="openNodeMenu($event, target, node, true)"
        @keydown.context-menu.prevent="openNodeMenu($event, target, node, true)"
      >
        <MetadataIcon :kind="hit.kind" /><span class="explorer-name">{{
          hit.column || hit.object || hit.namespace || hit.database
        }}</span
        ><small class="explorer-detail">{{
          [
            hit.database,
            hit.namespace,
            hit.column ? hit.object : null,
            hit.detail,
          ]
            .filter(Boolean)
            .join(".")
        }}</small>
      </button>
      <p v-if="state?.hitsTruncated" class="explorer-marker">
        More matches exist. Narrow the search.
      </p>
    </div>
    <p
      v-if="searchable && !searching && state?.searchError"
      class="explorer-message"
      role="status"
    >
      {{ state.searchError }}
    </p>
    <div
      v-if="draggedConnection?.folder"
      class="explorer-folder-drop"
      @dragover="moveOverFolder($event, '')"
      @drop="dropConnection($event, '')"
    >
      Drop here to remove from folder
    </div>
    <div
      ref="treeElement"
      class="explorer-tree"
      role="tree"
      aria-label="Connections and objects"
      @scroll="onScroll"
      @keydown="treeKey"
    >
      <div
        class="tree-spacer"
        aria-hidden="true"
        :style="{ height: `${before}px` }"
      />
      <div
        v-for="{ row, index } in drawn"
        :data-tree-index="index"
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
            :tabindex="row.key === tabStop ? 0 : -1"
            @focus="onRowFocus(row, $event)"
            class="explorer-node folder-node"
            :style="indent(0)"
            :aria-selected="selected(row)"
            :class="{
              selected: selected(row),
              'folder-drop-target':
                draggedConnection && draggedConnection.folder !== row.name,
            }"
            :title="row.name"
            :aria-level="1"
            :aria-setsize="itemPositions[index]?.siblings.size"
            :aria-posinset="itemPositions[index]?.position"
            :aria-expanded="folderOpen(row.name)"
            @dragover="moveOverFolder($event, row.name)"
            @drop="dropConnection($event, row.name)"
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
              :tabindex="row.key === tabStop ? 0 : -1"
              @focus="onRowFocus(row, $event)"
              class="explorer-node connection-node"
              :class="{
                selected: selected(row),
                colored: !!colorOf(row.profileId),
              }"
              :style="indent(row.depth)"
              :title="`${row.profile.name} · ${connectionAddress(row.profile)} · ${engineLabel(row.profile)} · ${connectionLabel(stateOf(row.profileId))}`"
              :aria-level="row.depth + 1"
              :aria-setsize="itemPositions[index]?.siblings.size"
              :aria-posinset="itemPositions[index]?.position"
              :aria-expanded="
                desktop && !row.profile.redshiftDataApi
                  ? opened(row.profileId)
                  : undefined
              "
              :aria-selected="selected(row)"
              :aria-busy="rootOf(row.profileId)?.loading || undefined"
              :draggable="desktop"
              @dragstart="dragConnection($event, row.profile)"
              @dragend="draggedConnection = null"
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
                desktop && !row.profile.redshiftDataApi
                  ? opened(row.profileId)
                    ? "▼"
                    : "▶"
                  : ""
              }}</span>
              <TreeIcon :kind="row.profile.engine" />
              <span class="connection-item-main"
                ><strong>{{ row.profile.name }}</strong
                ><small
                  >{{ connectionAddress(row.profile) }} ·
                  {{ engineLabel(row.profile) }}</small
                ></span
              ><span class="connection-state-badge">
                <span class="prod-badge" v-if="isProduction(row.profileId)"
                  >PROD</span
                >
                <span
                  ><span
                    class="status-dot"
                    :data-state="stateOf(row.profileId)"
                    aria-hidden="true"
                  />
                  {{ connectionLabel(stateOf(row.profileId)) }}</span
                ></span
              ><abbr
                v-if="row.profile.readOnly"
                class="read-only-badge"
                title="Read-only connection"
                >RO</abbr
              ><svg
                v-if="rootOf(row.profileId)?.loading"
                class="explorer-spinner"
                aria-hidden="true"
                viewBox="0 0 16 16"
              >
                <circle
                  cx="8"
                  cy="8"
                  r="6"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-dasharray="27 11"
                />
              </svg>
            </button>
          </div>
          <p
            v-if="opened(row.profileId) && paused(row.profileId)"
            class="explorer-message"
            role="status"
          >
            Objects disconnected.
            <button class="explorer-reconnect" @click="refresh(row.profile)">
              Reconnect
            </button>
          </p>
          <p
            v-if="tree.profiles[row.profileId]?.warning"
            class="explorer-message"
            role="status"
          >
            {{ tree.profiles[row.profileId]?.warning }}
            <button
              class="notice-dismiss"
              aria-label="Dismiss connection warning"
              @click="tree.profiles[row.profileId]!.warning = ''"
            >
              ×
            </button>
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
            :tabindex="row.key === tabStop ? 0 : -1"
            @focus="onRowFocus(row, $event)"
            class="explorer-node"
            :class="{
              selected: selected(row),
              'explorer-group': row.row.node.kind === 'group',
            }"
            :style="indent(row.row.depth)"
            :aria-level="row.row.depth + 1"
            :aria-setsize="itemPositions[index]?.siblings.size"
            :aria-posinset="itemPositions[index]?.position"
            :aria-expanded="
              row.row.node.expandable ? row.row.state.expanded : undefined
            "
            :aria-selected="selected(row)"
            :aria-busy="row.row.state.loading || undefined"
            :title="
              [
                row.row.node.name,
                row.row.node.detail,
                opensRows(row.row.node)
                  ? `Double-click to open the first ${DEFAULT_PAGE_SIZE} rows`
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            "
            :aria-description="kindDescription(row.row.node.kind)"
            :draggable="canDragObject(row.row.node)"
            @dragstart="dragObject($event, row.profileId, row.row.node)"
            @click="
              activate(row.profileId, row.row, !nodeActivation(row.row.node))
            "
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
            <span
              class="explorer-twisty"
              aria-hidden="true"
              @click.stop="activate(row.profileId, row.row)"
              @dblclick.stop
              >{{
                row.row.node.expandable
                  ? row.row.state.expanded
                    ? "▼"
                    : "▶"
                  : ""
              }}</span
            >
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
            <svg
              v-if="row.row.state.loading"
              class="explorer-spinner"
              aria-hidden="true"
              viewBox="0 0 16 16"
            >
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-dasharray="27 11"
              />
            </svg>
          </button>
          <p
            v-else-if="row.row.kind === 'truncated'"
            role="none"
            class="explorer-marker"
            :style="indent(row.row.depth)"
          >
            Only the first {{ cap }} are listed. Use search to find more objects
            and open their menus.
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
        <button
          v-if="hasActions(row)"
          class="explorer-actions"
          tabindex="-1"
          :aria-label="`Actions for ${rowName(row)}`"
          :title="`Actions for ${rowName(row)}`"
          @click="rowActions($event, row)"
        >
          ⋯
        </button>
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
      @rename-folder="emit('renameFolder', $event)"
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
    <JoinBuilder
      v-if="join && joinCurrent"
      :profile="join.profile"
      :root="join.root"
      @cancel="join = undefined"
      @draft="openJoinDraft"
    />
    <TreeMenu ref="treeMenu" @choose="chooseFromMenu" />
    <Teleport to="body">
      <GoToTable
        ref="goTo"
        :sources="goToSources"
        :active-profile-id="sessionProfileId"
        :open-profile-ids="openProfileIds"
        :search="searchSource"
        @open="emit('open', $event)"
      />
    </Teleport>
  </div>
</template>
