import type { Completion } from "@codemirror/autocomplete";
import type { ConnectionProfile } from "../connections/types";
import { databaseId, relationId } from "./tree";
import type { MetadataApi, MetadataNode } from "./types";

/**
 * How many schemas of one database are read for completion. Each is a listing
 * of its own, so a database of hundreds of schemas would cost hundreds of
 * reads before the first hint; past this, the rest are left to search.
 */
export const MAX_COMPLETION_NAMESPACES = 50;

/** A table or view the editor can offer, and the schema it lives in. */
export interface RelationHint {
  namespace: string;
  name: string;
  kind: "table" | "view";
}

/** What the editor completes from, for one database of one connection. */
export interface CompletionSchema {
  relations: RelationHint[];
  /** The schema whose relations are offered without qualification. */
  defaultSchema: string | undefined;
  /** Effective PostgreSQL schema lookup order, after $user expansion. */
  searchPath?: string[];
  /** More schemas existed than were read. */
  truncated: boolean;
}

/** A tab can override the role's default path with SET search_path. */
export function completionForSearchPath(
  schema: CompletionSchema,
  searchPath: string[],
): CompletionSchema {
  const available = new Set(
    schema.relations.map((relation) => relation.namespace),
  );
  const visible = searchPath.filter((name) => available.has(name));
  return { ...schema, searchPath: visible, defaultSchema: visible[0] };
}

/** The schemas (PostgreSQL) or database (ClickHouse) completion has read. */
export function namespacesOf(schema: CompletionSchema): string[] {
  return [...new Set(schema.relations.map(({ namespace }) => namespace))];
}

/** The relations of one schema or database, and nothing merged in. */
export function relationsIn(
  schema: CompletionSchema,
  namespace: string,
): RelationHint[] {
  return schema.relations.filter(
    (relation) => relation.namespace === namespace,
  );
}

/** Where an unqualified name is looked up, in the server's order. */
function lookupPath(schema: CompletionSchema): string[] {
  return (
    schema.searchPath ?? (schema.defaultSchema ? [schema.defaultSchema] : [])
  );
}

/**
 * What an unqualified name can mean: each name once, as the first schema
 * on the path that has it — the one the server would pick. A same-named
 * table later on the path is shadowed, and not offered as well.
 */
export function visibleRelations(schema: CompletionSchema): RelationHint[] {
  const seen = new Map<string, RelationHint>();
  for (const namespace of lookupPath(schema))
    for (const relation of relationsIn(schema, namespace))
      if (!seen.has(relation.name)) seen.set(relation.name, relation);
  return [...seen.values()];
}

/**
 * The relation a reference names, from its decoded parts: `name` by the
 * lookup path, `namespace.name` exactly. Anything longer is not resolved —
 * a PostgreSQL session cannot read another database's tables.
 */
export function resolveRelation(
  schema: CompletionSchema,
  parts: string[],
): RelationHint | null {
  if (parts.length === 1)
    return (
      visibleRelations(schema).find(({ name }) => name === parts[0]) ?? null
    );
  if (parts.length === 2)
    return (
      relationsIn(schema, parts[0]).find(({ name }) => name === parts[1]) ??
      null
    );
  return null;
}

/**
 * The database a tab binds to for a console opened on `database`: empty when
 * that is the profile's own, which is how a session says "the one the profile
 * names". A console on another database of the server connects there, on
 * both engines — ClickHouse puts its session on that database with `USE`, so
 * an unqualified name resolves where the console says it does.
 */
export function consoleDatabase(
  profile: Pick<ConnectionProfile, "database">,
  database: string,
): string {
  return database === profile.database ? "" : database;
}

const relations = (nodes: MetadataNode[], namespace: string) =>
  nodes
    .filter((node) => node.kind === "table" || node.kind === "view")
    .map((node) => ({
      namespace,
      name: node.name,
      kind: node.kind as RelationHint["kind"],
    }));

/**
 * Read the tables and views of one database through the metadata connection
 * and its cache — the same reads the tree makes, so a database already
 * browsed costs nothing. PostgreSQL holds schemas under a database, and
 * `public` is what an unqualified name finds there; ClickHouse holds tables
 * directly, and the database itself is where an unqualified name resolves.
 */
export async function loadCompletionSchema(
  api: Pick<MetadataApi, "children" | "searchPath">,
  profile: Pick<ConnectionProfile, "id" | "engine">,
  database: string,
): Promise<CompletionSchema> {
  const parent = databaseId(database);
  if (profile.engine === "clickhouse") {
    const listing = await api.children(profile.id, parent, false);
    return {
      relations: relations(listing.nodes, database),
      defaultSchema: database,
      searchPath: [database],
      truncated: false,
    };
  }
  const searchPath: string[] = await api
    .searchPath(profile.id, database)
    .catch(() => [] as string[]);
  const listing = await api.children(profile.id, parent, false);
  const namespaces = listing.nodes.filter((node) => node.kind === "namespace");
  const read = [
    ...searchPath.flatMap((name) =>
      namespaces.filter((node) => node.name === name),
    ),
    ...namespaces.filter((node) => !searchPath.includes(node.name)),
  ].slice(0, MAX_COMPLETION_NAMESPACES);
  const found: RelationHint[] = [];
  // One at a time: the backend serialises a profile's reads anyway, and
  // queueing fifty at once would only hold the tree's own expansions behind
  // them.
  for (const namespace of read) {
    const children = await api.children(profile.id, namespace.id, false);
    found.push(...relations(children.nodes, namespace.name));
  }
  const visible = searchPath.filter((name) =>
    read.some((item) => item.name === name),
  );
  return {
    relations: found,
    defaultSchema: visible[0],
    searchPath: visible,
    truncated: listing.truncated || namespaces.length > read.length,
  };
}

/** Fetch one relation only when completion actually needs its columns. */
export async function loadRelationColumns(
  api: Pick<MetadataApi, "children">,
  profileId: string,
  database: string,
  relation: RelationHint,
  engine: "postgresql" | "clickhouse" = "postgresql",
): Promise<Completion[]> {
  const parent = relationId(
    engine === "clickhouse" ? null : database,
    relation.namespace,
    relation.name,
  );
  const listing = await api.children(profileId, parent, false);
  return listing.nodes
    .filter((node) => node.kind === "column")
    .map((node) => ({
      label: node.name,
      type: "property",
      detail: node.detail,
    }));
}
