import type { ConnectionProfile } from "../connections/types";
import type { ConsoleBinding } from "./workspace";
import { tableRouteMatches } from "../queries/tableRoute";
import { parseRelationId, type TableSource } from "../metadata/tableData";
export function currentConsoleTarget(
  profile: ConnectionProfile | undefined,
  binding: ConsoleBinding | undefined,
  database: string,
  confirmed: string | null | undefined,
  table?: TableSource,
) {
  if (
    !profile?.targetKey ||
    !binding ||
    binding.profileId !== profile.id ||
    binding.targetKey !== profile.targetKey ||
    (binding.database || profile.database) !== database
  )
    return null;
  if (table) {
    const ref = parseRelationId(table.nodeId);
    if (
      !ref ||
      !tableRouteMatches(profile, binding, table) ||
      (table.database || profile.database) !== database ||
      (profile.engine === "clickhouse") !== (ref.database === null)
    )
      return null;
  }
  if (profile.engine === "clickhouse") {
    if (confirmed === null) return null;
    database = table
      ? (parseRelationId(table.nodeId)?.namespace ?? "")
      : (confirmed ?? database);
  }
  return database.trim() ? { profile, database } : null;
}
