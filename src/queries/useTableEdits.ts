import { reactive } from "vue";
import { errorText } from "../connections/errors";
import type { RelationInfo } from "../metadata/types";
import type { CopyCell } from "./results";
import type { QueryOutcome, SessionSnapshot } from "./sessions";
import {
  editability,
  RECOVER_SAVEPOINT,
  batchScript,
  wrapInSavepoint,
  type CellValue,
  type EditableTable,
  type PendingRow,
  type PendingInsert,
} from "./tableEdits";

export interface TableEditsDeps {
  relation(profileId: string, nodeId: string): Promise<RelationInfo>;
  copyRange(
    resultId: string,
    set: number,
    rowStart: number,
    rowEnd: number,
    columnStart: number,
    columnEnd: number,
  ): Promise<CopyCell[][]>;
  run(id: string, sql: string): Promise<void>;
  session(id: string): {
    outcome: QueryOutcome | null;
    snapshot: SessionSnapshot | null;
  };
  reloadPage(id: string): Promise<void>;
}
export interface TabEdits {
  state: "loading" | "editable" | "readonly";
  reason: string;
  table: EditableTable | null;
  info: RelationInfo | null;
  rows: Record<number, PendingRow>;
  elsewhere: PendingRow[];
  deletes: Record<number, PendingRow>;
  deletedElsewhere: PendingRow[];
  newRows: PendingInsert[];
  error: string;
  submitting: boolean;
  relocationToken: number;
  relocating: boolean;
}
/** What the active table grid and its toolbar need of the tab state. */
export interface GridEdits {
  state: TabEdits["state"];
  reason: string;
  error: string;
  submitting: boolean;
  count: number;
  summary: string;
  info: RelationInfo | null;
  inserts: PendingInsert[];
  deleted(row: number): boolean;
  addRow(): number;
  duplicate(row: number): Promise<number | null>;
  deleteRows(rows: number[]): Promise<void>;
  restoreRow(row: number): void;
  setNew(insertId: number, column: string, value: CellValue | undefined): void;
  removeInsert(insertId: number): void;
  editable(column: string): boolean;
  value(row: number, column: string): CellValue | undefined;
  begin(row: number, column: string): Promise<string | null | undefined>;
  set(row: number, column: string, value: CellValue): void;
  revertCell(row: number, column: string): void;
  revertAll(): void;
  submit(): Promise<boolean>;
  script(): string;
}
const empty = (): TabEdits => ({
  state: "loading",
  reason: "",
  table: null,
  info: null,
  rows: {},
  elsewhere: [],
  deletes: {},
  deletedElsewhere: [],
  newRows: [],
  error: "",
  submitting: false,
  relocationToken: 0,
  relocating: false,
});
const keyId = (key: string[]) => JSON.stringify(key);
const cell = (value: CopyCell): string | null =>
  value.isNull ? null : value.data;

export function useTableEdits(deps: TableEditsDeps) {
  const tabs = reactive<Record<string, TabEdits>>({});
  let nextInsertId = 1;
  async function load(
    id: string,
    profileId: string,
    nodeId: string,
    from: string,
  ) {
    const tab = empty();
    tabs[id] = tab;
    const current = tabs[id]!;
    try {
      const info = await deps.relation(profileId, nodeId);
      if (tabs[id] !== current) return;
      current.info = info;
      const result = editability(from, info);
      current.state = result.editable ? "editable" : "readonly";
      current.table = result.editable ? result.table : null;
      current.reason = result.editable ? "" : result.reason;
    } catch (error) {
      if (tabs[id] !== current) return;
      current.state = "readonly";
      current.reason = `Could not read the table's keys: ${errorText(error)}`;
    }
  }
  function readonly(id: string, reason: string) {
    tabs[id] = { ...empty(), state: "readonly", reason };
  }
  function editable(id: string, column: string) {
    const tab = tabs[id];
    return tab?.state === "editable" && !!tab.table?.editable.has(column);
  }
  function value(
    id: string,
    row: number,
    column: string,
  ): CellValue | undefined {
    return tabs[id]?.relocating
      ? undefined
      : tabs[id]?.rows[row]?.changes[column];
  }
  async function begin(
    id: string,
    resultId: string,
    row: number,
    columns: string[],
  ): Promise<PendingRow | null> {
    const tab = tabs[id];
    if (!tab?.table || tab.state !== "editable") return null;
    if (tab.rows[row]) return tab.rows[row];
    const copied = (
      await deps.copyRange(resultId, 0, row, row + 1, 0, columns.length)
    )[0];
    if (tabs[id] !== tab) return null;
    if (!copied || copied.length !== columns.length) return null;
    const original: Record<string, string | null> = {};
    for (let i = 0; i < columns.length; i++)
      original[columns[i]!] = cell(copied[i]!);
    const key = tab.table.key.map((name) => original[name]);
    if (key.some((part) => part === null || part === undefined)) return null;
    const pending: PendingRow = { key: key as string[], original, changes: {} };
    tab.rows[row] = pending;
    return pending;
  }
  function set(id: string, row: number, column: string, value: CellValue) {
    const pending = tabs[id]?.rows[row];
    if (!pending || !editable(id, column)) return;
    const original = pending.original[column];
    if (original === (value === null ? null : value.text))
      delete pending.changes[column];
    else pending.changes[column] = value;
    if (!Object.keys(pending.changes).length) delete tabs[id]!.rows[row];
  }
  function revertCell(id: string, row: number, column: string) {
    const pending = tabs[id]?.rows[row];
    if (!pending) return;
    delete pending.changes[column];
    if (!Object.keys(pending.changes).length) delete tabs[id]!.rows[row];
  }
  function revertAll(id: string) {
    const tab = tabs[id];
    if (!tab) return;
    tab.rows = {};
    tab.elsewhere = [];
    tab.deletes = {};
    tab.deletedElsewhere = [];
    tab.newRows = [];
    tab.error = "";
  }
  function allRows(id: string): PendingRow[] {
    const tab = tabs[id];
    return tab ? [...Object.values(tab.rows), ...tab.elsewhere] : [];
  }
  function count(id: string) {
    const tab = tabs[id];
    return (
      allRows(id).reduce(
        (total, row) => total + Object.keys(row.changes).length,
        0,
      ) +
      (tab?.newRows.length ?? 0) +
      Object.keys(tab?.deletes ?? {}).length +
      (tab?.deletedElsewhere.length ?? 0)
    );
  }
  function summary(id: string) {
    const tab = tabs[id];
    if (!tab) return "";
    const parts = [
      [allRows(id).length, "update"],
      [tab.newRows.length, "insert"],
      [Object.keys(tab.deletes).length + tab.deletedElsewhere.length, "delete"],
    ] as const;
    return parts
      .filter(([amount]) => amount > 0)
      .map(([amount, label]) => `${amount} ${label}${amount === 1 ? "" : "s"}`)
      .join(" · ");
  }
  function addRow(id: string) {
    const insertId = nextInsertId++;
    if (tabs[id]?.table) tabs[id]!.newRows.push({ id: insertId, values: {} });
    return insertId;
  }
  function inserts(id: string): PendingInsert[] {
    return tabs[id]?.newRows ?? [];
  }
  function removeInsert(id: string, insertId: number) {
    const tab = tabs[id];
    if (tab) tab.newRows = tab.newRows.filter((item) => item.id !== insertId);
  }
  function setNew(
    id: string,
    insertId: number,
    column: string,
    value: CellValue | undefined,
  ) {
    const tab = tabs[id];
    const insert = tab?.newRows.find((item) => item.id === insertId);
    if (!insert || !editable(id, column)) return;
    if (value === undefined) delete insert.values[column];
    else insert.values[column] = value;
  }
  async function duplicateRow(
    id: string,
    resultId: string,
    row: number,
    columns: string[],
  ): Promise<number | null> {
    const tab = tabs[id];
    if (!tab?.table) return null;
    const original = await begin(id, resultId, row, columns);
    if (!original) return null;
    const insertId = addRow(id);
    for (const column of tab.info?.columns ?? []) {
      if (
        !tab.table.editable.has(column.name) ||
        (tab.table.key.includes(column.name) && column.hasDefault)
      )
        continue;
      const value = original.original[column.name];
      if (value !== undefined)
        setNew(
          id,
          insertId,
          column.name,
          value === null ? null : { text: value },
        );
    }
    return insertId;
  }
  async function deleteRows(
    id: string,
    resultId: string,
    rows: number[],
    columns: string[],
  ) {
    const tab = tabs[id];
    if (!tab?.table) return;
    for (const row of rows) {
      if (tab.deletes[row]) continue;
      const pending = await begin(id, resultId, row, columns);
      if (!pending) continue;
      tab.deletes[row] = pending;
      delete tab.rows[row];
    }
  }
  function deleted(id: string, row: number) {
    return !!tabs[id]?.deletes[row];
  }
  function restoreRow(id: string, row: number) {
    const tab = tabs[id];
    const pending = tab?.deletes[row];
    if (!tab || !pending) return;
    delete tab.deletes[row];
    if (Object.keys(pending.changes).length) tab.rows[row] = pending;
  }
  function script(id: string) {
    const tab = tabs[id];
    if (!tab?.table) return "";
    const sql = batchScript(tab.table, {
      updates: allRows(id),
      deletes: [...Object.values(tab.deletes), ...tab.deletedElsewhere],
      inserts: tab.newRows,
    });
    return sql && deps.session(id).snapshot?.transaction === "active"
      ? wrapInSavepoint(sql)
      : sql;
  }
  async function submit(id: string): Promise<boolean> {
    const tab = tabs[id];
    if (!tab || !count(id)) return true;
    if (tab.submitting) return false;
    if (deps.session(id).snapshot?.transaction === "failed") {
      tab.error =
        "This session's transaction has failed. Roll it back before submitting changes.";
      return false;
    }
    const sql = script(id);
    const wrapped = sql.startsWith("SAVEPOINT ");
    tab.submitting = true;
    try {
      await deps.run(id, sql);
      const outcome = deps.session(id).outcome;
      if (outcome?.status === "completed") {
        revertAll(id);
        await deps.reloadPage(id);
        return true;
      }
      tab.error =
        outcome?.messages.find((message) => message.kind === "error")?.text ||
        outcome?.message ||
        "The changes could not be saved.";
      if (wrapped) await deps.run(id, RECOVER_SAVEPOINT);
      await deps.reloadPage(id);
      return false;
    } catch (error) {
      tab.error = errorText(error);
      if (wrapped) {
        try {
          await deps.run(id, RECOVER_SAVEPOINT);
        } catch {
          /* keep the first error */
        }
      }
      await deps.reloadPage(id);
      return false;
    } finally {
      tab.submitting = false;
    }
  }
  async function relocate(
    id: string,
    resultId: string,
    rowCount: number,
    columns: string[],
  ) {
    const tab = tabs[id];
    if (!tab?.table || !count(id)) return;
    const token = ++tab.relocationToken;
    tab.relocating = true;
    try {
      const indexes = tab.table.key.map((name) => columns.indexOf(name));
      const next: Record<number, PendingRow> = {};
      const nextDeletes: Record<number, PendingRow> = {};
      const found = new Set<string>();
      const foundDeletes = new Set<string>();
      if (indexes.every((index) => index >= 0) && rowCount > 0) {
        const parts = await Promise.all(
          indexes.map((index) =>
            deps.copyRange(resultId, 0, 0, rowCount, index, index + 1),
          ),
        );
        if (tabs[id] !== tab || tab.relocationToken !== token) return;
        const pending = allRows(id);
        const pendingDeletes = [
          ...Object.values(tab.deletes),
          ...tab.deletedElsewhere,
        ];
        for (let row = 0; row < rowCount; row++) {
          const key = parts.map((cells) => cell(cells[row]![0]!));
          if (key.some((part) => part === null)) continue;
          const match = pending.find(
            (item) => keyId(item.key) === keyId(key as string[]),
          );
          if (match) {
            next[row] = match;
            found.add(keyId(match.key));
          }
          const deletedMatch = pendingDeletes.find(
            (item) => keyId(item.key) === keyId(key as string[]),
          );
          if (deletedMatch) {
            nextDeletes[row] = deletedMatch;
            foundDeletes.add(keyId(deletedMatch.key));
          }
        }
        tab.rows = next;
        tab.elsewhere = pending.filter((row) => !found.has(keyId(row.key)));
        tab.deletes = nextDeletes;
        tab.deletedElsewhere = pendingDeletes.filter(
          (row) => !foundDeletes.has(keyId(row.key)),
        );
        return;
      }
      if (tabs[id] !== tab || tab.relocationToken !== token) return;
      tab.elsewhere = [...allRows(id)];
      tab.deletedElsewhere = [
        ...Object.values(tab.deletes),
        ...tab.deletedElsewhere,
      ];
      tab.rows = {};
      tab.deletes = {};
    } catch (error) {
      if (tabs[id] === tab && tab.relocationToken === token) {
        tab.elsewhere = [...allRows(id)];
        tab.deletedElsewhere = [
          ...Object.values(tab.deletes),
          ...tab.deletedElsewhere,
        ];
        tab.rows = {};
        tab.deletes = {};
        tab.error = `Could not match pending rows to this page: ${errorText(error)}`;
      }
    } finally {
      if (tabs[id] === tab && tab.relocationToken === token)
        tab.relocating = false;
    }
  }
  function forget(id: string) {
    delete tabs[id];
  }
  return {
    tabs,
    load,
    readonly,
    editable,
    value,
    begin,
    set,
    revertCell,
    revertAll,
    count,
    summary,
    script,
    submit,
    relocate,
    forget,
    addRow,
    inserts,
    removeInsert,
    setNew,
    duplicateRow,
    deleteRows,
    deleted,
    restoreRow,
  };
}
