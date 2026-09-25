import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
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

type Token = { text: string; start: number; kind: "word" | "quoted" | "mark" };
const identifier = (token: Token | undefined) =>
  token?.kind === "quoted"
    ? token.text.slice(1, -1).replace(/""/g, '"')
    : token?.kind === "word"
      ? token.text.toLowerCase()
      : null;

/** Only SQL code is tokenized: names inside a comment or literal cannot bind an alias. */
function tokens(sql: string, ignored: [number, number][]): Token[] {
  const found: Token[] = [];
  for (let i = 0; i < sql.length;) {
    const start = i;
    if (/\s/.test(sql[i])) {
      i++;
    } else if (sql.startsWith("--", i)) {
      i = sql.indexOf("\n", i + 2);
      if (i < 0) i = sql.length;
      ignored.push([start, i]);
    } else if (sql.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      ignored.push([start, i]);
    } else if (sql[i] === "'") {
      const escaped =
        /[eE]/.test(sql[i - 1] ?? "") &&
        (i < 2 || !/[A-Za-z0-9_$]/.test(sql[i - 2]));
      i++;
      while (i < sql.length) {
        if (escaped && sql[i] === "\\" && i + 1 < sql.length) i += 2;
        else if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      ignored.push([start, i]);
    } else if (sql[i] === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i++] === '"' && sql[i] !== '"') break;
        if (sql[i - 1] === '"' && sql[i] === '"') i++;
      }
      found.push({ text: sql.slice(start, i), start, kind: "quoted" });
    } else if (/[A-Za-z_]/.test(sql[i])) {
      i++;
      while (i < sql.length && /[A-Za-z_0-9$]/.test(sql[i])) i++;
      found.push({ text: sql.slice(start, i), start, kind: "word" });
    } else if (
      sql[i] === "$" &&
      /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i))
    ) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))![0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? sql.length : end + tag.length;
      ignored.push([start, i]);
    } else {
      i++;
      found.push({ text: sql.slice(start, i), start, kind: "mark" });
    }
  }
  return found;
}

const ALIAS_STOP = new Set([
  "where",
  "join",
  "left",
  "right",
  "full",
  "inner",
  "cross",
  "on",
  "group",
  "order",
  "limit",
  "offset",
  "having",
  "union",
  "returning",
  "using",
]);

/** Resolve `o.` from a FROM/JOIN on either side of the cursor. */
export function relationForQualifier(
  sql: string,
  position: number,
  qualifier: string,
  schema: CompletionSchema,
): RelationHint | null {
  const ignored: [number, number][] = [];
  const all = tokens(sql, ignored);
  if (ignored.some(([start, end]) => start < position && position <= end))
    return null;
  const before = [...all]
    .reverse()
    .find((token) => token.text === ";" && token.start < position);
  const after = all.find(
    (token) => token.text === ";" && token.start >= position,
  );
  const scope = all.filter(
    (token) =>
      token.start > (before?.start ?? -1) &&
      token.start < (after?.start ?? sql.length),
  );
  const wanted = qualifier.startsWith('"')
    ? qualifier.slice(1, -1).replace(/""/g, '"')
    : qualifier.toLowerCase();
  for (let i = 0; i < scope.length; i++) {
    if (!/^(from|join)$/i.test(scope[i].text) || scope[i].kind !== "word")
      continue;
    let part = identifier(scope[i + 1]);
    if (!part) continue;
    let namespace: string | null = null;
    let name = part;
    let end = i + 1;
    if (scope[end + 1]?.text === ".") {
      part = identifier(scope[end + 2]);
      if (!part) continue;
      namespace = name;
      name = part;
      end += 2;
    }
    let alias = name;
    const next = scope[end + 1];
    const explicit = next?.kind === "word" && next.text.toLowerCase() === "as";
    const maybeAlias = identifier(scope[end + (explicit ? 2 : 1)]);
    if (maybeAlias && (explicit || !ALIAS_STOP.has(maybeAlias)))
      alias = maybeAlias;
    if (alias !== wanted && name !== wanted) continue;
    const matches = schema.relations.filter(
      (r) => r.name === name && (!namespace || r.namespace === namespace),
    );
    const path =
      schema.searchPath ?? (schema.defaultSchema ? [schema.defaultSchema] : []);
    return namespace
      ? (matches[0] ?? null)
      : (path
          .map((entry) => matches.find((r) => r.namespace === entry))
          .find(Boolean) ?? null);
  }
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
  // The language package accepts one default schema. Add all visible search
  // path relations there, in server lookup order, while keeping explicit
  // `other_schema.table` completion in the original namespaces.
  const first = schema.defaultSchema;
  if (first) {
    namespaces[first] ??= {
      self: { label: first, type: "namespace" },
      children: {},
    };
    const merged = { ...namespaces[first].children };
    for (const name of schema.searchPath ?? [])
      for (const [relation, hint] of Object.entries(
        namespaces[name]?.children ?? {},
      ))
        merged[relation] ??= hint;
    namespaces[first].children = merged;
  }
  return namespaces;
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
