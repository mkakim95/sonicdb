import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";

export interface ActiveQuery {
  id: string;
  startedAt: string;
  user: string;
  database: string;
  elapsedMs: number;
  application: string;
  client: string;
  clientPort: number;
  query: string;
}

export function listActiveQueries(
  profileId: string,
  targetKey: string,
): Promise<ActiveQuery[]> {
  if (!isTauri())
    throw new Error("Active queries are available in the desktop app.");
  return invoke("list_active_queries", { profileId, targetKey });
}

export function cancelActiveQuery(
  profileId: string,
  targetKey: string,
  query: ActiveQuery,
): Promise<boolean> {
  if (!isTauri())
    throw new Error("Active queries are available in the desktop app.");
  return invoke("cancel_active_query", {
    profileId,
    targetKey,
    id: query.id,
    startedAt: query.startedAt,
    user: query.user,
    client: query.client,
    clientPort: query.clientPort,
  });
}
