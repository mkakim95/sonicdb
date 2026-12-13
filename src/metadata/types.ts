import type { TableStructure } from "../ipc/generated/TableStructure";
/**
 * The IPC contract of `src-tauri/src/metadata`. Field names and the node-id
 * encoding are fixed by the backend; `tests/metadata-tree.test.ts` pins the
 * encoding so a change on either side fails a test rather than quietly
 * breaking reveal.
 */
export type MetadataKind =
  | "database"
  | "namespace"
  | "table"
  | "view"
  | "column"
  | "group"
  | "key"
  | "foreignKey"
  | "index"
  | "function"
  | "procedure"
  | "sequence"
  | "enum"
  | "domain"
  | "compositeType"
  | "rangeType"
  | "trigger"
  | "constraint"
  | "extension"
  | "role"
  | "user"
  | "dictionary"
  | "materializedView"
  | "foreignTable"
  | "externalTable";
export type ObjectAction = "create" | "edit" | "drop";
/** What an object's menu may offer; the backend decides from its origin. */
export interface ObjectCapabilities {
  createKinds: MetadataKind[];
  showDdl: boolean;
  editSql: boolean;
  dropSql: boolean;
  designTable: boolean;
}
/** A prepared script and the database whose console should open it. */
export interface ObjectSql {
  sql: string;
  title: string;
  database: string;
}
export type MetadataSource = "cache" | "server";

export interface MetadataNode {
  id: string;
  kind: MetadataKind;
  name: string;
  /** Native column type, or a ClickHouse table engine. Empty otherwise. */
  detail: string;
  expandable: boolean;
  primaryKey?: boolean;
  /** Present on objects such as routines, sequences and roles. */
  capabilities?: ObjectCapabilities;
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
  /** A routine's signature or an object's origin; empty for tables. */
  detail?: string;
}
/** A group the search could not read, reported beside the hits that were. */
export interface MetadataSearchFailure {
  /** Null for a server-wide group such as roles. */
  database: string | null;
  group: string;
  message: string;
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
  /** Groups that failed; an empty list means every group was searched. */
  failures: MetadataSearchFailure[];
}

/** What a search covers beyond its term. */
export interface SearchOptions {
  /**
   * The databases to search, which on PostgreSQL are read one by one. Empty
   * or absent is the one the profile connects to; ClickHouse ignores it and
   * searches every database.
   */
  databases?: string[];
  /** Tables and views only, leaving matching columns out. */
  objectsOnly?: boolean;
  /**
   * Relations only: no columns and no other objects. Go to Table asks for
   * this so a role or function can never be sent down the table-data path.
   */
  relationsOnly?: boolean;
}

export type RowKeyKind = "primary" | "unique";
export interface RelationColumn {
  name: string;
  dataType: string;
  notNull: boolean;
  hasDefault: boolean;
  generated: boolean;
  identityAlways: boolean;
  encoding?: string;
  distKey?: boolean;
  sortKeyOrder?: number;
}
export interface RowKey {
  kind: RowKeyKind;
  name: string;
  columns: string[];
}
export interface RelationKey {
  name: string;
  kind: RowKeyKind;
  columns: string[];
}
export interface ForeignKey {
  name: string;
  columns: string[];
  targetNamespace: string;
  targetRelation: string;
  targetColumns: string[];
}
export interface Reference {
  name: string;
  sourceNamespace: string;
  sourceRelation: string;
  columns: string[];
  targetColumns: string[];
}
export interface RelationIndex {
  name: string;
  columns: string[];
  definition: string;
  unique: boolean;
  primary: boolean;
  method: string;
}
export interface RedshiftTableInfo {
  distStyle: string;
  distKey: string | null;
  sortStyle: string | null;
  sortKeys: string[];
  external: boolean;
  externalLocation: string | null;
  externalFormat: string | null;
  partitionColumns: string[];
}
export interface RelationInfo {
  redshift?: RedshiftTableInfo;
  view: boolean;
  columns: RelationColumn[];
  rowKey: RowKey | null;
  keys: RelationKey[];
  foreignKeys: ForeignKey[];
  referencedBy: Reference[];
  indexes: RelationIndex[];
}

export interface MetadataApi {
  /** One table's structure for the designer, read fresh from the server. */
  tableStructure(profileId: string, nodeId: string): Promise<TableStructure>;
  /** Type names the server offers, for the designer's suggestions. */
  columnTypes(profileId: string, database: string): Promise<string[]>;
  /** Effective schema lookup order for this role in a PostgreSQL database. */
  searchPath(profileId: string, database: string): Promise<string[]>;
  children(
    profileId: string,
    parentId: string | null,
    refresh: boolean,
  ): Promise<MetadataChildren>;
  search(
    profileId: string,
    term: string,
    options?: SearchOptions,
  ): Promise<MetadataSearchResult>;
  /** The `CREATE` statement of a table or view, read from the server. */
  ddl(profileId: string, nodeId: string): Promise<string>;
  /** A definition for a console, with the database that console belongs to. */
  definitionSql(profileId: string, nodeId: string): Promise<ObjectSql>;
  /**
   * A Create, Edit or Drop script. For Create, `nodeId` names the owning
   * group or container; `createKind` picks one of its kinds. Preparing a
   * script never runs it.
   */
  objectSql(
    profileId: string,
    nodeId: string,
    action: ObjectAction,
    createKind: MetadataKind | null,
  ): Promise<ObjectSql>;
  enumLabels(
    profileId: string,
    nodeId: string,
    column: string,
  ): Promise<string[]>;
  relation(
    profileId: string,
    nodeId: string,
    diagram?: boolean,
  ): Promise<RelationInfo>;
  refresh(profileId: string): Promise<void>;
  disconnect(profileId: string): Promise<void>;
}

export const MIN_SEARCH_CHARS = 2;
export const MAX_CHILDREN = 1000;
