import {
  columnDependencies,
  dependencyItem,
  type ColumnDependency,
} from "./dependencies";
import type { Engine } from "../connections/types";
import { builtinsFor } from "../editor/sqlBuiltins";
import type { ForeignKeyAction } from "../ipc/generated/ForeignKeyAction";
import type { IdentityKind } from "../ipc/generated/IdentityKind";
import type { TableStructure } from "../ipc/generated/TableStructure";

export type { ForeignKeyAction, IdentityKind, TableStructure };

/**
 * The table designer's model, free of Vue and of IPC. Every item has a uid
 * that stays put while the dialog is open; keys, foreign keys and indexes
 * refer to columns by uid, so renaming a column never touches them. An item
 * read from the server keeps its server name in `original` and is marked
 * `dropped` rather than removed, so the script can say what goes away.
 */
export type DefaultKind = "DEFAULT" | "MATERIALIZED" | "ALIAS" | "EPHEMERAL";

interface Item {
  uid: number;
  original: string | null;
  name: string;
  dropped: boolean;
  /** Column removals that automatically selected this object. */
  dropSources?: number[];
  manualDrop?: boolean;
}
export interface ColumnDraft extends Item {
  dataType: string;
  notNull: boolean;
  defaultKind: DefaultKind;
  defaultExpression: string;
  identity: IdentityKind | null;
  /** Explicit start when enabling identity on an existing column. */
  identityStart: string;
  /** ClickHouse: explicitly materialize the expression for stored rows. */
  materialize: boolean;
  generated: string;
  collation: string;
  comment: string;
  codec: string;
  /** PostgreSQL `USING` for a type change; empty is an implicit cast. */
  using: string;
  locked: string | null;
}
export interface KeyDraft extends Item {
  primary: boolean;
  columns: number[];
  definition: string;
  editable: boolean;
  referenced: boolean;
}
export interface ForeignKeyDraft extends Item {
  columns: number[];
  targetNamespace: string;
  targetTable: string;
  targetColumns: string[];
  onUpdate: ForeignKeyAction;
  onDelete: ForeignKeyAction;
  deferrable: boolean;
  initiallyDeferred: boolean;
  definition: string;
  editable: boolean;
}
export interface CheckDraft extends Item {
  expression: string;
  definition: string;
  editable: boolean;
}
export interface IndexKeyOptions {
  order?: "ASC" | "DESC";
  nulls?: "FIRST" | "LAST";
  operatorClass?: string;
}
export type IndexPartDraft = ({ column: number } | { expression: string }) &
  IndexKeyOptions;
export interface IndexDraft extends Item {
  unique: boolean;
  include: number[];
  concurrently: boolean;
  /** PostgreSQL access method, or a ClickHouse skipping index TYPE. */
  method: string;
  parts: IndexPartDraft[];
  predicate: string;
  granularity: number;
  /** ClickHouse: build the new index for rows already stored. */
  materialize: boolean;
  definition: string;
  editable: boolean;
}
export interface ConstraintDraft extends Item {
  definition: string;
}
export interface ClickHouseDraft {
  engine: string;
  orderBy: string;
  partitionBy: string;
  primaryKey: string;
  sampleBy: string;
  ttl: string;
  settings: string;
}
export interface TableDraft {
  engine: Engine;
  database: string;
  namespace: string;
  originalName: string | null;
  name: string;
  comment: string;
  columns: ColumnDraft[];
  keys: KeyDraft[];
  foreignKeys: ForeignKeyDraft[];
  checks: CheckDraft[];
  indexes: IndexDraft[];
  constraints: ConstraintDraft[];
  /** Used only when creating a ClickHouse table. */
  clickhouse: ClickHouseDraft;
  /** A clause shown and never changed: a partition key, an engine clause. */
  fixed: string | null;
  nextUid: number;
  columnDependencies: ColumnDependency[];
}
export type ItemList =
  "keys" | "foreignKeys" | "checks" | "indexes" | "constraints";

const POSTGRES_TYPES = [
  "bigint",
  "integer",
  "smallint",
  "numeric",
  "real",
  "double precision",
  "boolean",
  "text",
  "character varying",
  "character",
  "uuid",
  "date",
  "time without time zone",
  "timestamp without time zone",
  "timestamp with time zone",
  "interval",
  "jsonb",
  "json",
  "bytea",
  "inet",
];

/** Suggestions until the server's own list arrives, or when it cannot. */
export function fallbackTypes(engine: Engine): string[] {
  return engine === "clickhouse"
    ? [...builtinsFor("clickhouse").types]
    : POSTGRES_TYPES;
}

function emptyDraft(
  engine: Engine,
  database: string,
  namespace: string,
): TableDraft {
  return {
    engine,
    database,
    namespace,
    originalName: null,
    name: "",
    comment: "",
    columns: [],
    keys: [],
    foreignKeys: [],
    checks: [],
    indexes: [],
    constraints: [],
    clickhouse: {
      engine: "MergeTree",
      orderBy: "",
      partitionBy: "",
      primaryKey: "",
      sampleBy: "",
      ttl: "",
      settings: "",
    },
    fixed: null,
    nextUid: 1,
    columnDependencies: [],
  };
}

const uid = (draft: TableDraft) => draft.nextUid++;

export function addColumn(draft: TableDraft): ColumnDraft {
  const column: ColumnDraft = {
    uid: uid(draft),
    original: null,
    name: "",
    dropped: false,
    dataType: draft.engine === "clickhouse" ? "String" : "text",
    notNull: false,
    defaultKind: "DEFAULT",
    defaultExpression: "",
    identity: null,
    identityStart: "",
    materialize: false,
    generated: "",
    collation: "",
    comment: "",
    codec: "",
    using: "",
    locked: null,
  };
  draft.columns.push(column);
  return column;
}

export function addKey(draft: TableDraft, primary: boolean): KeyDraft {
  const key: KeyDraft = {
    uid: uid(draft),
    original: null,
    name: "",
    dropped: false,
    primary,
    columns: [],
    definition: "",
    editable: true,
    referenced: false,
  };
  draft.keys.push(key);
  return key;
}

export function addForeignKey(draft: TableDraft): ForeignKeyDraft {
  const fk: ForeignKeyDraft = {
    uid: uid(draft),
    original: null,
    name: "",
    dropped: false,
    columns: [],
    targetNamespace: draft.namespace,
    targetTable: "",
    targetColumns: [],
    onUpdate: "noAction",
    onDelete: "noAction",
    deferrable: false,
    initiallyDeferred: false,
    definition: "",
    editable: true,
  };
  draft.foreignKeys.push(fk);
  return fk;
}

export function addCheck(draft: TableDraft): CheckDraft {
  const check: CheckDraft = {
    uid: uid(draft),
    original: null,
    name: "",
    dropped: false,
    expression: "",
    definition: "",
    editable: true,
  };
  draft.checks.push(check);
  return check;
}

export function addIndex(draft: TableDraft): IndexDraft {
  const clickhouse = draft.engine === "clickhouse";
  const index: IndexDraft = {
    uid: uid(draft),
    original: null,
    name: "",
    dropped: false,
    unique: false,
    include: [],
    concurrently: false,
    method: clickhouse ? "minmax" : "btree",
    parts: clickhouse ? [{ expression: "" }] : [],
    predicate: "",
    granularity: 1,
    materialize: false,
    definition: "",
    editable: true,
  };
  draft.indexes.push(index);
  return index;
}

export function blankDraft(
  engine: Engine,
  database: string,
  namespace: string,
): TableDraft {
  const draft = emptyDraft(engine, database, namespace);
  const id = addColumn(draft);
  id.name = "id";
  if (engine === "clickhouse") {
    id.dataType = "UInt64";
    draft.clickhouse.orderBy = "id";
  } else {
    id.dataType = "bigint";
    id.identity = "always";
    id.notNull = true;
    addKey(draft, true).columns = [id.uid];
  }
  return draft;
}

export function draftFromStructure(structure: TableStructure): TableDraft {
  const draft = emptyDraft(
    structure.engine,
    structure.database,
    structure.namespace,
  );
  draft.columnDependencies = structure.columnDependencies ?? [];
  draft.originalName = structure.name;
  draft.name = structure.name;
  draft.comment = structure.comment ?? "";
  for (const column of structure.columns)
    draft.columns.push({
      uid: uid(draft),
      original: column.name,
      name: column.name,
      dropped: false,
      dataType: column.dataType,
      notNull: column.notNull,
      defaultKind: (column.defaultKind ?? "DEFAULT") as DefaultKind,
      defaultExpression: column.defaultExpression ?? "",
      identity: column.identity,
      identityStart: "",
      materialize: false,
      generated: column.generated ?? "",
      collation: column.collation ?? "",
      comment: column.comment ?? "",
      codec: column.codec ?? "",
      using: "",
      locked: column.locked,
    });
  const ref = (name: string) =>
    draft.columns.find((item) => item.original === name)?.uid ?? -1;
  for (const key of structure.keys)
    draft.keys.push({
      uid: uid(draft),
      original: key.name,
      name: key.name,
      dropped: false,
      primary: key.primary,
      columns: key.columns.map(ref),
      definition: key.definition,
      editable: key.editable,
      referenced: key.referenced,
    });
  for (const fk of structure.foreignKeys)
    draft.foreignKeys.push({
      uid: uid(draft),
      original: fk.name,
      name: fk.name,
      dropped: false,
      columns: fk.columns.map(ref),
      targetNamespace: fk.targetNamespace,
      targetTable: fk.targetTable,
      targetColumns: [...fk.targetColumns],
      onUpdate: fk.onUpdate,
      onDelete: fk.onDelete,
      deferrable: fk.deferrable,
      initiallyDeferred: fk.initiallyDeferred,
      definition: fk.definition,
      editable: fk.editable,
    });
  for (const check of structure.checks)
    draft.checks.push({
      uid: uid(draft),
      original: check.name,
      name: check.name,
      dropped: false,
      expression: check.expression,
      definition: check.definition,
      editable: check.editable,
    });
  for (const constraint of structure.constraints)
    draft.constraints.push({
      uid: uid(draft),
      original: constraint.name,
      name: constraint.name,
      dropped: false,
      definition: constraint.definition,
    });
  for (const index of structure.indexes)
    draft.indexes.push({
      uid: uid(draft),
      original: index.name,
      name: index.name,
      dropped: false,
      unique: index.unique,
      include: (index.include ?? []).map(ref),
      concurrently: false,
      method: index.method,
      parts: index.parts.map((part, position) => ({
        ...("column" in part
          ? { column: ref(part.column) }
          : { expression: part.expression }),
        ...((index.options?.[position] ?? {}) as IndexKeyOptions),
      })),
      predicate: index.predicate ?? "",
      granularity: index.granularity ?? 1,
      materialize: false,
      definition: index.definition,
      editable: index.editable,
    });
  draft.fixed =
    structure.clickhouse?.engineClause ??
    (structure.partitionKey ? `PARTITION BY ${structure.partitionKey}` : null);
  if (!structure.columnDependencies)
    draft.columnDependencies = draft.columns.flatMap((column) =>
      columnDependencies(draft, column),
    );
  return draft;
}

export const columnName = (draft: TableDraft, uid: number) =>
  draft.columns.find((item) => item.uid === uid)?.name ?? "";

/** Recompute automatic drops without changing separately requested removals. */
function syncColumnDrops(draft: TableDraft) {
  const objects = [
    ...draft.keys,
    ...draft.foreignKeys,
    ...draft.indexes,
    ...draft.checks,
    ...draft.constraints,
  ];
  for (const item of objects) {
    if (!item.dropSources?.length && item.dropped) item.manualDrop = true;
    item.dropSources = [];
  }
  for (const column of draft.columns.filter((c) => c.dropped))
    for (const dep of columnDependencies(draft, column)) {
      if (!dep.automatic) continue;
      const item = dependencyItem(draft, dep);
      // The old definition still goes, but an edited replacement may survive.
      const current = columnDependencies(
        { ...draft, columnDependencies: [] },
        column,
      );
      if (
        item &&
        "editable" in item &&
        item.editable &&
        item.original !== null &&
        !current.some((d) => d.kind === dep.kind && d.name === dep.name)
      )
        continue;
      if (item) item.dropSources?.push(column.uid);
    }
  for (const item of objects) {
    item.dropped = !!item.manualDrop || !!item.dropSources?.length;
    if (!item.dropSources?.length) delete item.dropSources;
    if (!item.manualDrop) delete item.manualDrop;
  }
}

export function removeColumn(draft: TableDraft, uid: number) {
  const column = draft.columns.find((item) => item.uid === uid);
  if (!column) return;
  if (column.original === null) {
    for (const item of [...draft.keys, ...draft.foreignKeys])
      item.columns = item.columns.filter((value) => value !== uid);
    for (const item of draft.indexes) {
      item.parts = item.parts.filter(
        (p) => !("column" in p) || p.column !== uid,
      );
      item.include = item.include.filter((id) => id !== uid);
    }
    draft.columns.splice(draft.columns.indexOf(column), 1);
  } else column.dropped = true;
  syncColumnDrops(draft);
}

export function restoreColumn(draft: TableDraft, uid: number) {
  const column = draft.columns.find((item) => item.uid === uid);
  if (column) column.dropped = false;
  syncColumnDrops(draft);
}

export function removeItem(draft: TableDraft, list: ItemList, uid: number) {
  const items = draft[list] as Item[];
  const item = items.find((entry) => entry.uid === uid);
  if (!item) return;
  if (item.original === null) items.splice(items.indexOf(item), 1);
  else {
    item.dropped = true;
    item.manualDrop = true;
  }
}

export function restoreItem(draft: TableDraft, list: ItemList, uid: number) {
  const item = (draft[list] as Item[]).find((entry) => entry.uid === uid);
  if (item) {
    delete item.manualDrop;
    item.dropped = !!item.dropSources?.length;
  }
}

/**
 * While creating, any column moves. PostgreSQL appends added columns, so in
 * a modify dialog a new column moves only among new ones; a ClickHouse
 * column can be added anywhere, but existing ones stay where they are.
 */
export function canMoveColumn(
  draft: TableDraft,
  uid: number,
  delta: -1 | 1,
): boolean {
  const index = draft.columns.findIndex((item) => item.uid === uid);
  const neighbour = draft.columns[index + delta];
  if (index < 0 || !neighbour) return false;
  if (draft.originalName === null) return true;
  if (draft.columns[index]!.original !== null) return false;
  return draft.engine === "clickhouse" || neighbour.original === null;
}

export function moveColumn(draft: TableDraft, uid: number, delta: -1 | 1) {
  if (!canMoveColumn(draft, uid, delta)) return;
  const index = draft.columns.findIndex((item) => item.uid === uid);
  const [column] = draft.columns.splice(index, 1);
  draft.columns.splice(index + delta, 0, column!);
}

/** A primary key that remains in the draft requires every member to be non-null. */
export const isPrimaryColumn = (draft: TableDraft, column: ColumnDraft) =>
  draft.keys.some(
    (key) => !key.dropped && key.primary && key.columns.includes(column.uid),
  );

/**
 * The column grid's PK box: adds the column to the primary key, creating the
 * key when there is none, or takes it out and drops a key left empty.
 */
export function setPrimaryColumn(
  draft: TableDraft,
  column: ColumnDraft,
  primary: boolean,
) {
  let key = draft.keys.find((item) => item.primary && !item.dropped);
  if (primary) {
    key ??= addKey(draft, true);
    if (!key.columns.includes(column.uid)) key.columns.push(column.uid);
    column.notNull = true;
  } else if (key) {
    key.columns = key.columns.filter((uid) => uid !== column.uid);
    if (!key.columns.length) removeItem(draft, "keys", key.uid);
  }
}

/** Move one member of an ordered key without changing its other members. */
export function moveAdjacent<T>(items: T[], position: number, step: -1 | 1) {
  const to = position + step;
  if (position < 0 || position >= items.length || to < 0 || to >= items.length)
    return;
  [items[position], items[to]] = [items[to]!, items[position]!];
}
