import { relationHintKind } from "../metadata/objectActions";
import { parseRelationId } from "../metadata/tableData";
import { databaseId, namespaceId, relationId } from "../metadata/tree";
import {
  MAX_CHILDREN,
  type MetadataApi,
  type RelationKey,
} from "../metadata/types";
import { validName, type DiagramTarget } from "./target";

export type ColumnKey = "PK" | "UK" | "FK";
export interface DiagramColumn {
  name: string;
  type: string;
  keys: ColumnKey[];
  notNull?: boolean;
}

export interface DiagramTable {
  id: string;
  namespace: string;
  name: string;
  columns: DiagramColumn[];
  keys: RelationKey[];
  external: boolean;
  unavailable: boolean;
}

export interface DiagramRelationship {
  id: string;
  name: string;
  source: string;
  target: string;
  pairs: { source: string; target: string }[];
}

export interface Diagram {
  tables: DiagramTable[];
  relationships: DiagramRelationship[];
  partial: boolean;
}

const REFERENCE_LIMIT = 200;

export const qualifiedTable = (table: DiagramTable) =>
  `${table.namespace}.${table.name}`;

interface TableRef {
  id: string;
  namespace: string;
  name: string;
}

export async function loadDiagram(
  api: Pick<MetadataApi, "children" | "relation">,
  scope: DiagramTarget,
  refresh: boolean,
  signal: AbortSignal,
  focusTable?: string,
): Promise<Diagram> {
  const { profileId, database, namespace } = scope;
  const clickhouse = database === null;
  const container = clickhouse
    ? databaseId(namespace)
    : namespaceId(database, namespace);
  const listing = await api.children(profileId, container, refresh);
  signal.throwIfAborted();
  let partial = listing.truncated;
  const tables = new Map<string, DiagramTable>();
  const relationships = new Map<string, DiagramRelationship>();
  const ref = (schema: string, name: string): TableRef => ({
    id: relationId(database, schema, name),
    namespace: schema,
    name,
  });
  const scoped = listing.nodes.flatMap((node) => {
    const item = parseRelationId(node.id);
    return relationHintKind(node.kind) === "table" &&
      item?.database === database &&
      item.namespace === namespace
      ? [ref(namespace, item.relation)]
      : [];
  });
  if (focusTable && !scoped.some(({ id }) => id === focusTable)) {
    const table = parseRelationId(focusTable);
    if (table && table.database === database && table.namespace === namespace)
      scoped.push(ref(namespace, table.relation));
  }
  const related = new Map<string, TableRef>();
  const addRelationship = (
    name: string,
    source: TableRef,
    target: TableRef,
    from: string[],
    to: string[],
  ) => {
    if (
      !from.length ||
      from.length !== to.length ||
      !validName(source.name) ||
      !validName(target.name) ||
      !validName(source.namespace) ||
      !validName(target.namespace)
    )
      return;
    const id = JSON.stringify([source.id, target.id, name]);
    relationships.set(id, {
      id,
      name,
      source: source.id,
      target: target.id,
      pairs: from.map((column, index) => ({
        source: column,
        target: to[index]!,
      })),
    });
    for (const table of [source, target])
      if (!tables.has(table.id)) related.set(table.id, table);
  };

  async function read(
    table: TableRef,
    external: boolean,
  ): Promise<DiagramTable> {
    try {
      if (clickhouse) {
        const result = await api.children(profileId, table.id, true);
        partial ||= result.truncated;
        const columns = result.nodes
          .filter(({ kind }) => kind === "column")
          .map((node): DiagramColumn => ({
            name: node.name,
            type: node.detail,
            keys: node.primaryKey ? ["PK"] : [],
          }));
        return {
          ...table,
          external,
          unavailable: false,
          columns,
          keys: [],
        };
      }
      const info = await api
        .relation(profileId, table.id, !external)
        .catch((cause: unknown) => {
          signal.throwIfAborted();
          if (external) throw cause;
          partial = true;
          return api.relation(profileId, table.id);
        });
      signal.throwIfAborted();
      if (info.redshift && info.columns.length > MAX_CHILDREN) partial = true;
      if (!external) {
        partial ||=
          info.referencedBy.length >= REFERENCE_LIMIT ||
          (!!info.redshift &&
            info.keys.length + info.foreignKeys.length >= REFERENCE_LIMIT);
        for (const key of info.foreignKeys)
          addRelationship(
            key.name,
            table,
            ref(key.targetNamespace, key.targetRelation),
            key.columns,
            key.targetColumns,
          );
        for (const key of info.referencedBy)
          addRelationship(
            key.name,
            ref(key.sourceNamespace, key.sourceRelation),
            table,
            key.columns,
            key.targetColumns,
          );
      }
      const keys = new Map<string, Set<ColumnKey>>();
      const mark = (columns: string[], key: ColumnKey) => {
        for (const name of columns) {
          const existing = keys.get(name) ?? new Set<ColumnKey>();
          existing.add(key);
          keys.set(name, existing);
        }
      };
      for (const key of info.keys)
        mark(key.columns, key.kind === "primary" ? "PK" : "UK");
      for (const key of info.foreignKeys) mark(key.columns, "FK");
      return {
        ...table,
        external,
        unavailable: false,
        keys: info.keys,
        columns: info.columns.map((column) => ({
          name: column.name,
          type: column.dataType,
          notNull: column.notNull,
          keys: [...(keys.get(column.name) ?? [])],
        })),
      };
    } catch {
      signal.throwIfAborted();
      partial = true;
      return { ...table, external, unavailable: true, columns: [], keys: [] };
    }
  }

  // Avoid queueing the entire schema on the shared metadata session.
  async function readAll(refs: TableRef[], external: boolean) {
    for (let start = 0; start < refs.length; start += 6) {
      signal.throwIfAborted();
      const batch = await Promise.all(
        refs.slice(start, start + 6).map((table) => read(table, external)),
      );
      for (const table of batch) tables.set(table.id, table);
    }
  }

  await readAll(scoped, false);
  const outside = [...related.values()].filter(
    (table) => !tables.has(table.id),
  );
  if (outside.length > MAX_CHILDREN) partial = true;
  await readAll(outside.slice(0, MAX_CHILDREN), true);
  signal.throwIfAborted();
  const ordered = (left: DiagramTable, right: DiagramTable) =>
    Number(left.external) - Number(right.external) ||
    left.namespace.localeCompare(right.namespace) ||
    left.name.localeCompare(right.name);
  return {
    tables: [...tables.values()].sort(ordered),
    relationships: [...relationships.values()]
      .filter(({ source, target }) => tables.has(source) && tables.has(target))
      .sort((left, right) => left.id.localeCompare(right.id)),
    partial,
  };
}
