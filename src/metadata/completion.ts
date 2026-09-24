import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import type { ConnectionProfile } from "../connections/types";
import { databaseId } from "./tree";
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
  /** More schemas existed than were read. */
  truncated: boolean;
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
  api: Pick<MetadataApi, "children">,
  profile: Pick<ConnectionProfile, "id" | "engine">,
  database: string,
): Promise<CompletionSchema> {
  const parent = databaseId(database);
  if (profile.engine === "clickhouse") {
    const listing = await api.children(profile.id, parent, false);
    return {
      relations: relations(listing.nodes, database),
      defaultSchema: database,
      truncated: false,
    };
  }
  const listing = await api.children(profile.id, parent, false);
  const namespaces = listing.nodes.filter((node) => node.kind === "namespace");
  const read = namespaces.slice(0, MAX_COMPLETION_NAMESPACES);
  const found: RelationHint[] = [];
  // One at a time: the backend serialises a profile's reads anyway, and
  // queueing fifty at once would only hold the tree's own expansions behind
  // them.
  for (const namespace of read) {
    const children = await api.children(profile.id, namespace.id, false);
    found.push(...relations(children.nodes, namespace.name));
  }
  return {
    relations: found,
    defaultSchema: read.some(({ name }) => name === "public")
      ? "public"
      : undefined,
    truncated: listing.truncated || namespaces.length > read.length,
  };
}

/**
 * The shape `@codemirror/lang-sql` completes from: each schema, and under it
 * each relation, carrying whether it is a table or a view. Columns are left
 * empty; reading them would be one listing per relation.
 */
export function sqlNamespace(schema: CompletionSchema): SQLNamespace {
  const namespaces: Record<
    string,
    { self: Completion; children: Record<string, SQLNamespace> }
  > = {};
  for (const relation of schema.relations) {
    const namespace = (namespaces[relation.namespace] ??= {
      self: { label: relation.namespace, type: "namespace" },
      children: {},
    });
    namespace.children[relation.name] = {
      self: {
        label: relation.name,
        type: relation.kind,
        detail: relation.kind,
      },
      children: [],
    };
  }
  return namespaces;
}
