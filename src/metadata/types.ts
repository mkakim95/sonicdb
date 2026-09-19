/**
 * The IPC contract of `src-tauri/src/metadata`. Field names and the node-id
 * encoding are fixed by the backend; `tests/metadata-tree.test.ts` pins the
 * encoding so a change on either side fails a test rather than quietly
 * breaking reveal.
 */
export type MetadataKind =
  "database" | "namespace" | "table" | "view" | "column";
export type MetadataSource = "cache" | "server";

export interface MetadataNode {
  id: string;
  kind: MetadataKind;
  name: string;
  /** Native column type, or a ClickHouse table engine. Empty otherwise. */
  detail: string;
  expandable: boolean;
}
export interface MetadataChildren {
  nodes: MetadataNode[];
  /** More children exist than the per-node cap. */
  truncated: boolean;
  source: MetadataSource;
  loadedAtMs: number;
  /** The cache was unusable and the tree fell back to the server. */
  warning: string | null;
}
export interface MetadataSearchHit {
  /** Null on an engine whose databases are the `namespace` below. */
  database: string | null;
  namespace: string;
  object: string;
  /** Null when the object itself matched rather than one of its columns. */
  column: string | null;
  kind: MetadataKind;
  /**
   * The hit's ancestors, outermost first, ending at the hit itself. Built by
   * the backend, which is the side that knows how deep an engine's tree is.
   */
  path: string[];
}
export interface MetadataSearchResult {
  hits: MetadataSearchHit[];
  truncated: boolean;
  /**
   * The databases the search covered. Empty when that is the whole server;
   * PostgreSQL reads one database's catalog per connection, so a tree showing
   * more databases than this searched them not at all.
   */
  scope: string[];
}

export interface MetadataApi {
  children(
    profileId: string,
    parentId: string | null,
    refresh: boolean,
  ): Promise<MetadataChildren>;
  search(profileId: string, term: string): Promise<MetadataSearchResult>;
  refresh(profileId: string): Promise<void>;
  disconnect(profileId: string): Promise<void>;
}

export const MIN_SEARCH_CHARS = 2;
export const MAX_CHILDREN = 1000;
/**
 * How many rows the tree draws at once. `MAX_CHILDREN` bounds one listing;
 * this bounds the whole tree, which is otherwise the sum of every branch a
 * user has opened. Chosen by measurement — see the M2 render-bound benchmark.
 */
export const MAX_ROWS = 2000;
