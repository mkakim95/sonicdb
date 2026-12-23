import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import type { DiagnosticOrder } from "../ipc/generated/DiagnosticOrder";
import type { DiagnosticSection } from "../ipc/generated/DiagnosticSection";
import type { SessionIdentity } from "../ipc/generated/SessionIdentity";
import type { TerminationOutcome } from "../ipc/generated/TerminationOutcome";
export type { DiagnosticOrder } from "../ipc/generated/DiagnosticOrder";
export type { DiagnosticSection } from "../ipc/generated/DiagnosticSection";
export type { DatabaseDiagnostics } from "../ipc/generated/DatabaseDiagnostics";

export function databaseDiagnostics(
  profileId: string,
  targetKey: string,
  section: DiagnosticSection,
  order?: DiagnosticOrder,
) {
  if (!isTauri())
    throw new Error("Database diagnostics are available in the desktop app.");
  return invoke("database_diagnostics", {
    profileId,
    targetKey,
    section,
    order,
  });
}

export function terminateSession(
  profileId: string,
  targetKey: string,
  session: SessionIdentity,
): Promise<TerminationOutcome> {
  if (!isTauri())
    throw new Error("Session termination is available in the desktop app.");
  return invoke("terminate_session", { profileId, targetKey, session });
}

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
  query: Pick<
    ActiveQuery,
    "id" | "startedAt" | "user" | "client" | "clientPort"
  >,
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
