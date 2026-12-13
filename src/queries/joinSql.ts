import type { Engine } from "../connections/types";
import { aliasFor, projectionSql } from "../editor/projectionSql";
import { parseRelationId, quoteIdentifier } from "../metadata/tableData";
import type { DiagramRelationship, DiagramTable } from "../diagram/model";
import { validName } from "../diagram/target";
import { identifierSql } from "../editor/completionApply";
import type { RelationHint } from "../metadata/completionCatalog";
import { relationId } from "../metadata/tree";
import type { RelationInfo } from "../metadata/types";

export type JoinEdge = DiagramRelationship;

export function edgeIdentity(edge: Omit<JoinEdge, "id">) {
  return JSON.stringify([
    edge.source,
    edge.target,
    edge.name,
    edge.pairs.map((p) => [p.source, p.target]),
  ]);
}

export function edgesFor(
  database: string,
  relation: RelationHint,
  info: RelationInfo,
): JoinEdge[] {
  if (
    !validName(database) ||
    !validName(relation.namespace) ||
    !validName(relation.name) ||
    info.view
  )
    return [];
  const own = relationId(database, relation.namespace, relation.name);
  const edges = new Map<string, JoinEdge>();
  function add(
    name: string,
    namespace: string,
    table: string,
    from: string[],
    to: string[],
    incoming: boolean,
  ) {
    if (
      ![name, namespace, table].every(validName) ||
      !from?.length ||
      from.length !== to?.length ||
      !from.every(validName) ||
      !to.every(validName)
    )
      return;
    const other = relationId(database, namespace, table);
    const edge = {
      name,
      source: incoming ? other : own,
      target: incoming ? own : other,
      pairs: from.map((source, i) => ({ source, target: to[i] })),
    };
    const id = edgeIdentity(edge);
    edges.set(id, { ...edge, id });
  }
  for (const fk of info.foreignKeys ?? [])
    add(
      fk.name,
      fk.targetNamespace,
      fk.targetRelation,
      fk.columns,
      fk.targetColumns,
      false,
    );
  for (const fk of info.referencedBy ?? [])
    add(
      fk.name,
      fk.sourceNamespace,
      fk.sourceRelation,
      fk.columns,
      fk.targetColumns,
      true,
    );
  return [...edges.values()];
}

export function edgeVisible(
  edge: JoinEdge,
  source: readonly string[],
  target: readonly string[],
) {
  const left = new Set(source),
    right = new Set(target);
  return (
    edge.pairs.length > 0 &&
    edge.pairs.every(
      (p) =>
        validName(p.source) &&
        validName(p.target) &&
        left.has(p.source) &&
        right.has(p.target),
    )
  );
}
export function renderOn(
  engine: Engine,
  edge: JoinEdge,
  sourceAlias: string,
  targetAlias: string,
) {
  if (
    !sourceAlias ||
    !targetAlias ||
    sourceAlias === targetAlias ||
    !edge.pairs.length ||
    edge.pairs.some((p) => !p.source || !p.target)
  )
    return null;
  const ref = (a: string, c: string) =>
    identifierSql(engine, a) + "." + identifierSql(engine, c);
  return edge.pairs
    .map((p) => ref(sourceAlias, p.source) + " = " + ref(targetAlias, p.target))
    .join(" AND ");
}

/** Only explicitly selected edges may introduce another table. */
export function joinScript(
  engine: Engine,
  root: string,
  tables: DiagramTable[],
  edges: JoinEdge[],
): string | null {
  if (
    engine === "clickhouse" ||
    !edges.length ||
    new Set(edges.map((e) => e.id)).size !== edges.length
  )
    return null;
  const byId = new Map(tables.map((t) => [t.id, t]));
  if (byId.size !== tables.length) return null;
  const database = parseRelationId(root)?.database;
  const aliases = new Map<string, string>();
  const projections: string[] = [];
  const clauses: string[] = [];
  function add(id: string) {
    const table = byId.get(id);
    if (
      !table ||
      table.unavailable ||
      !validName(table.namespace) ||
      !validName(table.name)
    )
      return null;
    const ref = parseRelationId(id);
    if (
      ref?.database !== database ||
      (ref &&
        (ref.namespace !== table.namespace || ref.relation !== table.name))
    )
      return null;
    const alias = aliasFor(table.name, [...aliases.values()]);
    const projection = projectionSql(engine, alias, table.columns);
    if (!projection) return null;
    aliases.set(id, alias);
    projections.push(projection);
    return (
      [table.namespace, table.name]
        .map((part) => quoteIdentifier(engine, part))
        .join(".") +
      " AS " +
      alias
    );
  }
  const first = add(root);
  if (!first) return null;
  clauses.push("FROM " + first);
  const remaining = [...edges];
  while (remaining.length) {
    const index = remaining.findIndex(
      (e) =>
        aliases.has(e.source) !== aliases.has(e.target) ||
        (edges.length === 1 && e.source === root && e.target === root),
    );
    if (index < 0) return null;
    const [edge] = remaining.splice(index, 1);
    const source = byId.get(edge.source),
      target = byId.get(edge.target);
    if (
      !source ||
      !target ||
      !edge.id ||
      !edge.name ||
      !edgeVisible(
        edge,
        source.columns.map((c) => c.name),
        target.columns.map((c) => c.name),
      )
    )
      return null;
    const existing = aliases.get(edge.source);
    const joined = add(existing ? edge.target : edge.source);
    if (!joined) return null;
    const predicate = renderOn(
      engine,
      edge,
      existing ?? aliases.get(edge.source)!,
      aliases.get(edge.target)!,
    );
    if (!predicate) return null;
    clauses.push("INNER JOIN " + joined + " ON " + predicate);
  }
  const sql =
    "SELECT " +
    projections.join(",\n       ") +
    "\n" +
    clauses.join("\n") +
    ";";
  return new TextEncoder().encode(sql + "\n").length <= 1048576 ? sql : null;
}
