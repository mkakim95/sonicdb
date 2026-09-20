import { invoke, isTauri } from "@tauri-apps/api/core";
import { resultApi } from "./results";
import type { QueryApi } from "./sessions";
export const queriesAvailable = isTauri;
export const queryApi: QueryApi = {
  execute: (tabId, profileId, queryId, sql, database) =>
    invoke("execute_query", { tabId, profileId, queryId, sql, database }),
  resultDescriptor: resultApi.descriptor,
  setResultActive: (resultId, active) =>
    invoke("set_result_active", { resultId, active }),
  cancel: (tabId, queryId) => invoke("cancel_query", { tabId, queryId }),
  snapshot: (tabId) => invoke("session_snapshot", { tabId }),
  close: async (tabId) => {
    if (isTauri()) await invoke("close_session", { tabId });
  },
  closeAll: async () => {
    if (isTauri()) await invoke("close_all_sessions");
  },
};
