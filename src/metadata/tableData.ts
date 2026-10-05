import type { ConnectionProfile, Engine } from "../connections/types";
import type { MetadataNode } from "./types";
import { isDataRelation } from "./objectActions";
import { SEPARATOR } from "./tree";

export interface RelationRef {
  /** Null on an engine whose databases are the `namespace` level. */
  database: string | null;
  namespace: string;
  relation: string;
}

/**
 * Decode a relation node id, mirroring `NodeId::parse` in
 * src-tauri/src/metadata/model.rs. Any other level returns null, so a
 * database, a schema or a column is simply not a thing that opens.
 */
export function parseRelationId(id: string): RelationRef | null {
  const [tag, ...parts] = id.split(SEPARATOR);
  if (tag !== "t" || parts.some((part) => !part)) return null;
  if (parts.length === 2)
    return { database: null, namespace: parts[0]!, relation: parts[1]! };
  if (parts.length === 3)
    return { database: parts[0]!, namespace: parts[1]!, relation: parts[2]! };
  return null;
}

/**
 * Quote an identifier the server reported, always rather than only when the
 * name needs it: a name that is a keyword, upper case, or holds a dot is
 * exactly the one that would otherwise read as valid SQL naming something
 * else. PostgreSQL doubles the quote inside; ClickHouse escapes with a
 * backslash, which is why the two are not one expression.
 */
export function quoteIdentifier(engine: Engine, name: string): string {
  return engine === "clickhouse"
    ? `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``
    : `"${name.replace(/"/g, '""')}"`;
}

/** Everything a tab needs to read a relation, and to keep reading it. */
export interface TableSource {
  nodeId: string;
  /** The relation, quoted for its engine and ready to interpolate. */
  from: string;
  /** Kept so a column can be quoted later, for an `ORDER BY` the tree
   *  knows nothing about when it opens the table. */
  engine: Engine;
  /** The tab's name: the object as the tree spells it. */
  title: string;
  /**
   * The database the tab has to connect to, empty when the profile's own
   * connection already reaches this object.
   */
  database: string;
}

/**
 * What a table or view the tree is showing is read from, or null when the
 * node is not one. The caller opens a tab on a statement built from it and
 * binds that tab to the connection the object was opened from, in the
 * database named here; the pager rebuilds the statement from the same source.
 */
export function tableSource(
  profile: ConnectionProfile,
  node: MetadataNode,
): TableSource | null {
  if (!isDataRelation(node.kind)) return null;
  const ref = parseRelationId(node.id);
  if (!ref) return null;
  return {
    nodeId: node.id,
    from: [ref.namespace, ref.relation]
      .map((part) => quoteIdentifier(profile.engine, part))
      .join("."),
    engine: profile.engine,
    title: `${ref.namespace}.${ref.relation}`,
    database: connectTo(profile, ref),
  };
}

/**
 * A PostgreSQL session stays in the database it connected to, so a table the
 * tree browses in another one cannot be read on the profile's own connection:
 * the statement would name a schema in the wrong database, which is an error
 * at best and another table of the same name at worst. The tab connects to
 * that database instead — one connection per database is what the metadata
 * tree already does to browse them. ClickHouse reaches its whole server on
 * one connection and its databases are the level named above, so the
 * qualified name is enough and nothing there is out of reach.
 */
function connectTo(profile: ConnectionProfile, ref: RelationRef): string {
  if (profile.engine === "clickhouse") return "";
  return !ref.database || ref.database === profile.database ? "" : ref.database;
}
