import type { ConnectionProfile } from "../connections/types";
import { SEPARATOR } from "../metadata/tree";
import type { MetadataNode } from "../metadata/types";

export interface DiagramTarget {
  profileId: string;
  targetKey: string | null;
  database: string | null;
  namespace: string;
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

export function diagramTarget(
  profile: ConnectionProfile,
  node: MetadataNode,
): DiagramTarget | null {
  const [kind, ...parts] = node.id.split(SEPARATOR);
  let database: string | null;
  let namespace: string;
  if (
    profile.engine === "clickhouse" &&
    node.kind === "database" &&
    kind === "d" &&
    parts.length === 1
  ) {
    database = null;
    namespace = parts[0]!;
  } else if (
    profile.engine !== "clickhouse" &&
    node.kind === "namespace" &&
    kind === "n" &&
    parts.length === 2
  ) {
    [database, namespace] = parts as [string, string];
  } else return null;
  const target = {
    profileId: profile.id,
    targetKey: profile.targetKey || null,
    database,
    namespace,
  };
  return parseDiagramTarget(target) ? target : null;
}
