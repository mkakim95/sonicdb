import type { ConnectionProfile } from "../connections/types";
import type { ConsoleBinding } from "../editor/workspace";
import { parseRelationId } from "../metadata/tableData";

/**
 * Whether a saved table page still belongs to this connection: the same
 * route, the same engine, and — on PostgreSQL, where a connection reaches one
 * database — the database the relation lives in. A reused profile id alone is
 * not evidence that it is the same server.
 */
export function tableRouteMatches(
  profile: Pick<ConnectionProfile, "engine" | "database" | "targetKey">,
  binding: ConsoleBinding,
  source: { engine: ConnectionProfile["engine"]; nodeId: string },
): boolean {
  return (
    !!profile.targetKey &&
    profile.targetKey === binding.targetKey &&
    profile.engine === source.engine &&
    (source.engine === "clickhouse" ||
      parseRelationId(source.nodeId)?.database ===
        (binding.database || profile.database))
  );
}
