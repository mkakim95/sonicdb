import type { TableStructure } from "../ipc/generated/TableStructure";
import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import { listen } from "@tauri-apps/api/event";
import type {
  MetadataApi,
  MetadataChildren,
  MetadataKind,
  MetadataSearchResult,
  ObjectAction,
  ObjectSql,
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

export function onCompletionInvalidated(
  callback: (profileId: string) => void,
): Promise<() => void> {
  return listen<string>("completion-invalidated", (event) =>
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
      relationsOnly: options.relationsOnly ?? false,
    });
  },
  ddl(profileId: string, nodeId: string): Promise<string> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_ddl", { profileId, nodeId });
  },
  definitionSql(profileId: string, nodeId: string): Promise<ObjectSql> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_object_definition", { profileId, nodeId });
  },
  objectSql(
    profileId: string,
    nodeId: string,
    action: ObjectAction,
    createKind: MetadataKind | null,
  ): Promise<ObjectSql> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_object_sql", {
      profileId,
      nodeId,
      action,
      createKind,
    });
  },
  tableStructure(profileId: string, nodeId: string): Promise<TableStructure> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_table_structure", { profileId, nodeId });
  },
  columnTypes(profileId: string, database: string): Promise<string[]> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_column_types", { profileId, database });
  },
  enumLabels(
    profileId: string,
    nodeId: string,
    column: string,
  ): Promise<string[]> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_enum_labels", { profileId, nodeId, column });
  },
  relation(
    profileId: string,
    nodeId: string,
    diagram?: boolean,
  ): Promise<RelationInfo> {
    if (!isTauri()) desktopOnly();
    return invoke("metadata_relation", {
      profileId,
      nodeId,
      ...(diagram && { diagram }),
    });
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
