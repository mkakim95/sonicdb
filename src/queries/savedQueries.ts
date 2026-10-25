import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";

export interface SavedQuerySummary {
  id: string;
  name: string;
  profileId: string | null;
  targetKey: string | null;
  database: string;
  sqlPreview: string;
  sqlTruncated: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}
export interface SavedQueryDraft {
  id: string | null;
  name: string;
  sql: string;
  profileId: string | null;
  targetKey: string | null;
  database: string;
}
export const savedQueriesAvailable = () => isTauri();
function desktopOnly(): never {
  throw new Error("Saved queries are available in the desktop app.");
}
export const savedQueriesApi = {
  async list(
    profileId: string | null,
    filter: string,
  ): Promise<SavedQuerySummary[]> {
    if (!isTauri()) desktopOnly();
    return invoke("saved_query_list", { profileId, filter });
  },
  async sql(id: string): Promise<string> {
    if (!isTauri()) desktopOnly();
    return invoke("saved_query_sql", { id });
  },
  async save(draft: SavedQueryDraft): Promise<SavedQuerySummary> {
    if (!isTauri()) desktopOnly();
    return invoke("saved_query_save", { draft });
  },
  async delete(id: string): Promise<void> {
    if (!isTauri()) desktopOnly();
    await invoke("saved_query_delete", { id });
  },
};
