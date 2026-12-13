import type { Engine } from "../connections/types";
import type { DiagramRelationship } from "../diagram/model";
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
