import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import { listen } from "@tauri-apps/api/event";
import type {
  MetadataApi,
  MetadataChildren,
  MetadataSearchResult,
  RelationInfo,
  SearchOptions,
} from "./types";

export const metadataAvailable = () => isTauri();

export function onMetadataInvalidated(
  callback: (profileId: string) => void,
): Promise<() => void> {
  return listen<string>("metadata-invalidated", (event) =>
    callback(event.payload),
  );
}

export function onMetadataDisconnected(
  callback: (profileId: string) => void,
): Promise<() => void> {
  return listen<string>("metadata-disconnected", (event) =>
    callback(event.payload),
  );
}

function desktopOnly(): never {
  throw new Error("Object browsing is available in the desktop app.");
}

export const metadataApi: MetadataApi = {
  searchPath(profileId: string, database: string): Promise<string[]> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_search_path", { profileId, database });
  },
  children(
    profileId: string,
    parentId: string | null,
    refresh: boolean,
  ): Promise<MetadataChildren> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_children", { profileId, parentId, refresh });
  },
  search(
    profileId: string,
    term: string,
    options: SearchOptions = {},
  ): Promise<MetadataSearchResult> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_search", {
      profileId,
      term,
      databases: options.databases ?? null,
      objectsOnly: options.objectsOnly ?? false,
    });
  },
  ddl(profileId: string, nodeId: string): Promise<string> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_ddl", { profileId, nodeId });
  },
  relation(profileId: string, nodeId: string): Promise<RelationInfo> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_relation", { profileId, nodeId });
  },
  refresh(profileId: string): Promise<void> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_refresh", { profileId });
  },
  disconnect(profileId: string): Promise<void> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_disconnect", { profileId });
  },
};
