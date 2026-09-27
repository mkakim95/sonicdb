import type { ConnectionProfile } from "../connections/types";

export {
  MAX_COMPLETION_NAMESPACES,
  type RelationHint,
} from "./completionCatalog";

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
