import { quoteIdentifier } from "../metadata/tableData";
import type { RelationColumn, RelationInfo } from "../metadata/types";

/**
 * The data editor's model, free of Vue and of IPC: which columns a relation
 * lets a user write, and the one statement a submission becomes. A
 * submission is a single PL/pgSQL `DO` block, which PostgreSQL runs
 * atomically outside a transaction, and in which each row is checked to have
 * matched exactly one row before the next one runs.
 */
export type CellValue = { text: string } | null;
export interface EditableTable {
  from: string;
  key: string[];
  editable: Set<string>;
  columns: Map<string, RelationColumn>;
}
export interface PendingRow {
  key: string[];
  original: Record<string, string | null>;
  changes: Record<string, CellValue>;
  version: RowVersion;
}
export interface RowVersion {
  tableOid: string;
  xmin: string;
  ctid: string;
}
export interface PendingInsert {
  id: number;
  values: Record<string, CellValue>;
}
export interface EditBatch {
  updates: PendingRow[];
  deletes: PendingRow[];
  inserts: PendingInsert[];
}
export type Editability =
  | { editable: true; table: EditableTable }
  | { editable: false; reason: string };

export const EDIT_SAVEPOINT = "sonicdb_edit";
export const RECOVER_SAVEPOINT = `ROLLBACK TO SAVEPOINT ${EDIT_SAVEPOINT};\nRELEASE SAVEPOINT ${EDIT_SAVEPOINT};\n`;
const NO_KEY =
  "No primary key or unique NOT NULL index — rows cannot be identified, so editing is off.";
const VIEW = "Views are read-only here.";

export function editability(from: string, info: RelationInfo): Editability {
  if (info.view) return { editable: false, reason: VIEW };
  if (!info.rowKey) return { editable: false, reason: NO_KEY };
  const columns = new Map(info.columns.map((column) => [column.name, column]));
  const editable = new Set(
    info.columns
      .filter((column) => !column.generated && !column.identityAlways)
      .map((column) => column.name),
  );
  return {
    editable: true,
    table: { from, key: info.rowKey.columns, editable, columns },
  };
}

/**
 * An escape string, so the value means the same whatever
 * `standard_conforming_strings` says, and no cast: an unknown-typed literal
 * takes the column's type by PostgreSQL's own assignment and comparison
 * rules, which also keeps a `varchar(n)` overflow an error rather than the
 * silent truncation an explicit cast would make.
 */
export function literal(value: CellValue): string {
  if (value === null) return "NULL";
  return `E'${value.text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** How a row is named in a message: `id = 5`, `a = 1, b = x`. */
export function keyText(key: string[], columns: string[] = []): string {
  return key
    .map(
      (value, index) =>
        `${columns[index] ?? `key ${index + 1}`} = ${value.length > 64 ? `${value.slice(0, 64)}…` : value}`,
    )
    .join(", ");
}

export function validRowVersion(
  version: RowVersion | undefined | null,
): version is RowVersion {
  const xid = (value: string) =>
    /^\d{1,10}$/.test(value) && BigInt(value) <= 0xffffffffn;
  return (
    !!version &&
    typeof version.tableOid === "string" &&
    typeof version.xmin === "string" &&
    typeof version.ctid === "string" &&
    xid(version.tableOid) &&
    BigInt(version.tableOid) > 0n &&
    xid(version.xmin) &&
    /^\(\d{1,10},\d{1,5}\)$/.test(version.ctid)
  );
}
function versionPredicate(version: RowVersion | undefined): string {
  if (!validRowVersion(version))
    throw new Error("This row has no valid version. Reload it before editing.");
  return `tableoid = ${literal({ text: version.tableOid })}::oid AND xmin = ${literal({ text: version.xmin })}::xid AND ctid = ${literal({ text: version.ctid })}::tid`;
}

function where(table: EditableTable, row: PendingRow): string {
  if (
    row.key.length !== table.key.length ||
    row.key.some((part) => typeof part !== "string")
  )
    throw new Error("This row has no valid key.");
  return table.key
    .map(
      (column, index) =>
        `${quoteIdentifier("postgresql", column)} = ${literal({ text: row.key[index]! })}`,
    )
    .concat(versionPredicate(row.version))
    .join(" AND ");
}

/** One statement, then the check that it touched exactly one row. */
export function checked(
  statement: string,
  described: string,
  conflict = false,
): string {
  return [
    `  ${statement};`,
    "  GET DIAGNOSTICS affected = ROW_COUNT;",
    "  IF affected <> 1 THEN",
    `    RAISE EXCEPTION USING MESSAGE = ${literal({ text: `${described} matched ` })} || affected || ${literal({ text: " rows, so nothing was saved." })}${conflict ? ", ERRCODE = 'SDB01'" : ""};`,
    "  END IF;",
  ].join("\n");
}

function updateStatements(table: EditableTable, rows: PendingRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const names = Object.keys(row.changes);
    if (!names.length) continue;
    for (const name of names)
      if (!table.editable.has(name))
        throw new Error(`${name} cannot be edited.`);
    const set = names
      .map(
        (name) =>
          `${quoteIdentifier("postgresql", name)} = ${literal(row.changes[name]!)}`,
      )
      .join(", ");
    out.push(
      checked(
        `UPDATE ${table.from} SET ${set} WHERE ${where(table, row)}`,
        `The row with ${keyText(row.key, table.key)}`,
        true,
      ),
    );
  }
  return out;
}

/** The block around the statements, with a dollar tag no value contains. */
export function block(statements: string[]): string {
  if (!statements.length) return "";
  const body = [
    "DECLARE",
    "  affected bigint;",
    "BEGIN",
    ...statements,
    "END",
  ].join("\n");
  let tag = "$sonicdb$";
  for (let n = 1; body.includes(tag); n++) tag = `$sonicdb${n}$`;
  return `DO ${tag}\n${body}\n${tag};\n`;
}

export function updateScript(table: EditableTable, rows: PendingRow[]): string {
  return batchScript(table, { updates: rows, deletes: [], inserts: [] });
}

/** Deletes release unique values before updates and inserts claim them. */
export function batchScript(table: EditableTable, batch: EditBatch): string {
  const deletes = batch.deletes.map((row) =>
    checked(
      `DELETE FROM ${table.from} WHERE ${where(table, row)}`,
      `The row with ${keyText(row.key, table.key)}`,
      true,
    ),
  );
  const removed = new Set(batch.deletes.map((row) => JSON.stringify(row.key)));
  const updates = updateStatements(
    table,
    batch.updates.filter((row) => !removed.has(JSON.stringify(row.key))),
  );
  const inserts = batch.inserts.map((insert, index) => {
    for (const name of Object.keys(insert.values))
      if (!table.editable.has(name))
        throw new Error(`${name} cannot be edited.`);
    const columns = [...table.columns.keys()].filter((name) =>
      table.editable.has(name),
    );
    const statement =
      Object.keys(insert.values).length === 0 || columns.length === 0
        ? `INSERT INTO ${table.from} DEFAULT VALUES`
        : `INSERT INTO ${table.from} (${columns.map((name) => quoteIdentifier("postgresql", name)).join(", ")}) VALUES (${columns.map((name) => (name in insert.values ? literal(insert.values[name]!) : "DEFAULT")).join(", ")})`;
    return checked(statement, `New row ${index + 1}`);
  });
  return block([...deletes, ...updates, ...inserts]);
}

/** Inside the user's own transaction: a failure must not end it. */
export function wrapInSavepoint(script: string): string {
  return `SAVEPOINT ${EDIT_SAVEPOINT};\n${script}RELEASE SAVEPOINT ${EDIT_SAVEPOINT};\n`;
}
