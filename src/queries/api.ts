import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { invokeCommand as invoke } from "../ipc/commands";
import { resultApi } from "./results";
import type { QueryApi } from "./sessions";
export const queriesAvailable = isTauri;
export function createQueryApi(
  isPrivate?: (tabId: string) => boolean,
): QueryApi {
  return {
    execute: (
      tabId,
      profileId,
      queryId,
      sql,
      database,
      tableRead,
      dangerousConfirmed,
      historySql,
    ) =>
      invoke("execute_query", {
        tabId,
        profileId,
        queryId,
        sql,
        database,
        tableRead,
        dangerousConfirmed,
        historySql,
        ...(isPrivate?.(tabId) && { privateSession: true }),
      }),
    explain: (tabId, profileId, queryId, sql, database, historySql) =>
      invoke("explain_query", {
        tabId,
        profileId,
        queryId,
        sql,
        database,
        historySql,
        ...(isPrivate?.(tabId) && { privateSession: true }),
      }),
    resultDescriptor: resultApi.descriptor,
    resultProgress: resultApi.progress,
    setResultActive: (resultId, active) =>
      invoke("set_result_active", { resultId, active }),
    releaseResult: resultApi.release,
    cancel: (tabId, queryId) => invoke("cancel_query", { tabId, queryId }),
    snapshot: (tabId) => invoke("session_snapshot", { tabId }),
    reconnect: (tabId, profileId, database) =>
      invoke("reconnect_session", { tabId, profileId, database }),
    close: async (tabId) => {
      if (isTauri()) await invoke("close_session", { tabId });
    },
    closeKeepingResults: async (tabId) => {
      if (isTauri()) await invoke("close_session_keep_results", { tabId });
    },
    closeAll: async () => {
      if (isTauri()) await invoke("close_all_sessions");
    },
  };
}

/** A tab whose idle session the backend's heartbeat found dead. */
export function onSessionLost(
  callback: (tabId: string) => void,
): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<string>("query-session-lost", (event) =>
    callback(event.payload),
  );
}
