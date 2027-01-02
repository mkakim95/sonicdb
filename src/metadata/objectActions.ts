import { columnTableId } from "../designer/entry";
import type { ConnectionProfile, Engine } from "../connections/types";
import type { TreeMenuItem } from "../components/TreeMenu.vue";
import type { MetadataKind, MetadataNode, ObjectSql } from "./types";

/**
 * Whether a node holds rows the data browser can open. A materialized view
 * reads like a view and a foreign table like a table; neither widens what the
 * editor accepts, because that is decided from the relation itself.
 */
export function isDataRelation(kind: MetadataKind): boolean {
  return relationHintKind(kind) !== null;
}

/** The table-or-view family a relation kind belongs to, for completion. */
export function relationHintKind(kind: MetadataKind): "table" | "view" | null {
  switch (kind) {
    case "table":
    case "foreignTable":
    case "externalTable":
      return "table";
    case "view":
    case "materializedView":
      return "view";
    default:
      return null;
  }
}

const KIND_LABELS: Partial<Record<MetadataKind, string>> = {
  function: "Function",
  procedure: "Procedure",
  sequence: "Sequence",
  enum: "Enum",
  domain: "Domain",
  compositeType: "Composite type",
  rangeType: "Range type",
  trigger: "Trigger",
  constraint: "Constraint",
  extension: "Extension",
  role: "Role",
  user: "User",
  dictionary: "Dictionary",
  materializedView: "Materialized view",
  foreignTable: "Foreign table",
  externalTable: "External table",
  table: "Table",
  view: "View",
  key: "Key",
  foreignKey: "Foreign key",
  index: "Index",
};

const CREATABLE = new Set<string>(Object.keys(KIND_LABELS));

/** The create entries for these kinds: one item, or a submenu of several. */
function createItems(kinds: MetadataKind[]): TreeMenuItem[] {
  const known = kinds.filter((kind) => KIND_LABELS[kind]);
  if (!known.length) return [];
  if (known.length === 1)
    return [
      {
        id: `object:create:${known[0]}`,
        label: `Create ${KIND_LABELS[known[0]]?.toLowerCase()} SQL`,
        icon: "add",
      },
    ];
  return [
    {
      id: "object:create",
      label: "Create SQL",
      icon: "add",
      children: known.map((kind) => ({
        id: `object:create:${kind}`,
        label: KIND_LABELS[kind] ?? kind,
      })),
    },
  ];
}

function generationActions(
  node: MetadataNode,
  readOnly: boolean,
  engine: Engine,
) {
  const items = [
    { id: "generate:columns", label: "SELECT with columns" },
    { id: "generate:count", label: "COUNT" },
  ];
  // Redshift currently reports placeholder generated and identity flags.
  if (node.kind !== "table" || engine === "redshift") return items;
  if (engine === "postgresql")
    items.push({ id: "generate:byKey", label: "SELECT by primary key" });
  if (!readOnly) {
    items.push({ id: "generate:insert", label: "INSERT" });
    if (engine === "postgresql")
      items.push(
        { id: "generate:update", label: "UPDATE by primary key" },
        { id: "generate:delete", label: "DELETE by primary key" },
      );
  }
  return items;
}

/**
 * The menu of a node. Scripts only open in a console: choosing one never runs
 * it. A read-only profile loses every entry that would prepare a change, but
 * keeps reading a definition, and the server refuses the request regardless.
 */
export function objectMenu(
  node: MetadataNode,
  readOnly: boolean,
  parent?: MetadataNode,
  engine: Engine = "postgresql",
): TreeMenuItem[] {
  const copy: TreeMenuItem = { id: "copy", label: "Copy name", icon: "copy" };
  const caps = node.capabilities;
  if (node.kind === "group") {
    return caps && !readOnly ? createItems(caps.createKinds) : [];
  }
  if (isDataRelation(node.kind)) {
    const items: TreeMenuItem[] = [
      { id: "open", label: "Open data", icon: "table", hint: "double-click" },
      { id: "select", label: "SELECT * in console", icon: "commands" },
      {
        id: "generate",
        label: "Generate SQL",
        icon: "generate",
        children: generationActions(node, readOnly, engine),
      },
      { id: "ddl", label: "Show DDL", icon: "ddl" },
    ];
    if (caps && !readOnly) {
      if (caps.designTable)
        items.push(
          { id: "design:add-column", label: "Add column…", icon: "add" },
          { id: "design:add-index", label: "Add index…", icon: "add" },
          { id: "design:modify", label: "Modify table…", icon: "edit" },
        );
      if (caps.editSql)
        items.push({ id: "object:edit", label: "Edit SQL", icon: "edit" });
      if (caps.dropSql)
        items.push({
          id: "object:drop",
          label: "Drop SQL",
          icon: "trash",
          danger: true,
        });
      items.push(...createItems(caps.createKinds));
    }
    items.push({ ...copy, separated: true });
    return items;
  }
  if (
    node.kind === "column" &&
    !readOnly &&
    parent?.id === columnTableId(node) &&
    parent?.capabilities?.designTable
  )
    return [
      { id: "design:edit-column", label: "Edit column…", icon: "edit" },
      {
        id: "design:drop-column",
        label: "Drop column…",
        icon: "trash",
        danger: true,
      },
      { ...copy, separated: true },
    ];
  if (!caps) return [copy];
  const items: TreeMenuItem[] = [];
  if (caps.showDdl)
    items.push({
      id: "ddl",
      label: "Show DDL",
      icon: "ddl",
      hint: "double-click",
    });
  if (!readOnly) {
    if (caps.editSql)
      items.push({ id: "object:edit", label: "Edit SQL", icon: "edit" });
    if (caps.dropSql)
      items.push({
        id: "object:drop",
        label: "Drop SQL",
        icon: "trash",
        danger: true,
      });
  }
  items.push({ ...copy, separated: items.length > 0 });
  return items;
}

/**
 * Menu entries a schema or database offers for the relations it can hold.
 * PostgreSQL's schemas hold all four; ClickHouse's databases hold tables,
 * views and materialized views; a PostgreSQL database holds only schemas.
 */
export function containerMenu(
  node: MetadataNode,
  engine: Engine,
  readOnly: boolean,
): TreeMenuItem[] {
  if (readOnly) return [];
  if (engine === "postgresql" && node.kind === "namespace")
    return [
      { id: "design:new", label: "New table…", icon: "add" },
      ...createItems(["table", "view", "materializedView", "foreignTable"]),
    ];
  if (engine === "redshift" && node.kind === "namespace")
    return createItems(node.capabilities?.createKinds ?? []);
  if (engine === "clickhouse" && node.kind === "database")
    return [
      { id: "design:new", label: "New table…", icon: "add" },
      ...createItems(["table", "view", "materializedView"]),
    ];
  return [];
}

export type ObjectMenuChoice =
  | { action: "edit" }
  | { action: "drop" }
  | { action: "create"; kind: MetadataKind };

/** Read a menu id back; ids that choose no script action return null. */
export function parseObjectMenuId(id: string): ObjectMenuChoice | null {
  if (id === "object:edit") return { action: "edit" };
  if (id === "object:drop") return { action: "drop" };
  const prefix = "object:create:";
  if (id.startsWith(prefix)) {
    const kind = id.slice(prefix.length);
    if (CREATABLE.has(kind))
      return { action: "create", kind: kind as MetadataKind };
  }
  return null;
}

/**
 * What double-clicking a node does: relations open their rows, other objects
 * their definition, and groups and columns leave the click to the tree.
 */
export function nodeActivation(
  node: MetadataNode,
): "rows" | "definition" | null {
  if (isDataRelation(node.kind)) return "rows";
  if (node.kind === "group" || node.kind === "column") return null;
  return node.capabilities?.showDdl ? "definition" : null;
}

/**
 * Everything that decides where a script may run: the route a profile reaches
 * its server by, in a fixed order. Labels, folders, colours and whether a
 * password is stored change nothing about it and are left out.
 */
export function objectProfileTarget(profile: ConnectionProfile): string {
  return JSON.stringify([
    profile.engine,
    profile.host,
    profile.port,
    profile.database,
    profile.username,
    profile.tlsMode,
    profile.caCertificatePem ?? null,
    profile.awsCaBundle ?? null,
    profile.clientCertificatePath ?? "",
    profile.clientKeyPath ?? "",
    profile.clientCertificateAuth ?? false,
    profile.ssh
      ? [
          profile.ssh.host,
          profile.ssh.port,
          profile.ssh.username,
          profile.ssh.auth,
          profile.ssh.privateKeyPath,
          profile.ssh.agentSocketPath ?? "",
        ]
      : null,
    profile.ssm ?? null,
    profile.kube
      ? [
          profile.kube.context,
          profile.kube.namespace,
          profile.kube.target,
          profile.kube.kubeconfig,
        ]
      : null,
    profile.aws ?? null,
    profile.targetKey ?? null,
    profile.readOnly,
  ]);
}

export interface StaleGuard {
  /** The profile as it is now, or undefined once it was deleted. */
  profile: () => ConnectionProfile | undefined;
  /** The tree's generation, which moves on a refresh or a target change. */
  generation: () => number;
}

/**
 * Run a request and hand back its reply only if the profile, its route and
 * the tree are still what they were when it began. A late reply is dropped
 * (null) instead of opening SQL against a target the user has since changed.
 * A rejection is not a stale reply and passes through.
 */
export async function guardedScript<T>(
  profile: ConnectionProfile,
  guard: StaleGuard,
  load: () => Promise<T>,
): Promise<T | null> {
  const target = objectProfileTarget(profile);
  const generation = guard.generation();
  const reply = await load();
  const current = guard.profile();
  if (
    !current ||
    objectProfileTarget(current) !== target ||
    guard.generation() !== generation
  )
    return null;
  return reply;
}

/** The console request for a prepared script, routed by the backend. */
export function scriptConsole(profile: ConnectionProfile, script: ObjectSql) {
  return {
    profile,
    database: script.database,
    sql: script.sql.endsWith("\n") ? script.sql : `${script.sql}\n`,
    title: script.title,
  };
}
