import type { ConnectionProfile } from "../connections/types";
import { relationHintKind } from "../metadata/objectActions";
import { parseRelationId } from "../metadata/tableData";
import { SEPARATOR } from "../metadata/tree";
import type { MetadataNode } from "../metadata/types";

export interface DiagramTarget {
  profileId: string;
  targetKey: string | null;
  database: string | null;
  namespace: string;
}

export interface DiagramRequest {
  target: DiagramTarget;
  tableId?: string;
}

export function parseDiagramTarget(value: unknown): value is DiagramTarget {
  if (!value || typeof value !== "object") return false;
  const { profileId, targetKey, database, namespace } = value as DiagramTarget;
  return (
    typeof profileId === "string" &&
    !!profileId &&
    (targetKey === null || (typeof targetKey === "string" && !!targetKey)) &&
    (database === null || validName(database)) &&
    validName(namespace)
  );
}

export const validName = (value: unknown): value is string =>
  typeof value === "string" && !!value && !value.includes(SEPARATOR);

export function diagramRequest(
  profile: ConnectionProfile,
  node: MetadataNode,
): DiagramRequest | null {
  const clickhouse = profile.engine === "clickhouse";
  const [kind, ...parts] = node.id.split(SEPARATOR);
  let database: string | null;
  let namespace: string;
  let tableId: string | undefined;
  if (
    clickhouse &&
    node.kind === "database" &&
    kind === "d" &&
    parts.length === 1
  ) {
    database = null;
    namespace = parts[0]!;
  } else if (
    !clickhouse &&
    node.kind === "namespace" &&
    kind === "n" &&
    parts.length === 2
  ) {
    [database, namespace] = parts as [string, string];
  } else if (relationHintKind(node.kind) === "table") {
    const table = parseRelationId(node.id);
    if (!table || clickhouse !== (table.database === null)) return null;
    ({ database, namespace } = table);
    tableId = node.id;
  } else return null;
  const target = {
    profileId: profile.id,
    targetKey: profile.targetKey || null,
    database,
    namespace,
  };
  return parseDiagramTarget(target) ? { target, tableId } : null;
}
