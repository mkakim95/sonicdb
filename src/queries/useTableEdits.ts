import { reactive } from "vue";
import { errorText } from "../connections/errors";
import type { RelationInfo } from "../metadata/types";
import { copyCellText, type CopyCell } from "./results";
import type { QueryOutcome, SessionSnapshot } from "./sessions";
import type { EditRow } from "./results";
import { readEditRows } from "./tableEditReads";
import {
  editability,
  RECOVER_SAVEPOINT,
  batchScript,
  wrapInSavepoint,
  type CellValue,
  type EditableTable,
  type PendingRow,
  type PendingInsert,
  type RowVersion,
  validRowVersion,
} from "./tableEdits";

export interface TableEditsDeps {
  canEdit?(id: string): boolean;
  relation(profileId: string, nodeId: string): Promise<RelationInfo>;
  copyRange(
    resultId: string,
    set: number,
    rowStart: number,
    rowEnd: number,
    columnStart: number,
    columnEnd: number,
  ): Promise<CopyCell[][]>;
  run(id: string, sql: string): Promise<QueryOutcome | undefined>;
  session(id: string): {
    outcome: QueryOutcome | null;
    snapshot: SessionSnapshot | null;
    transactionMode: "auto" | "manual";
    error?: string;
  };
  reloadPage(id: string): Promise<void>;
  readVersion(
    tabId: string,
    resultId: string,
    nodeId: string,
    row: number,
  ): Promise<RowVersion | null>;
  readRows(
    tabId: string,
    resultId: string,
    nodeId: string,
    rows: number[],
    columns: number[],
  ): Promise<EditRow[]>;
  currentResult?(id: string): string | null;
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
  insertsById: Map<number, PendingInsert>;
  error: string;
  submitting: boolean;
  textQueue: { done: Promise<boolean> } | null;
  relocationToken: number;
  relocating: boolean;
  /**
   * The result `rows` and `deletes` are indexed into. A row number means
   * nothing on another page, so a pending row is only ever found by its
   * number on the result it was read from.
   */
  resultId: string | null;
  nodeId: string;
}
/** What the active table grid and its toolbar need of the tab state. */
export interface GridEdits {
  state: TabEdits["state"];
  reason: string;
  error: string;
  submitting: boolean;
  preparingText: boolean;
  count: number;
  summary: string;
  info: RelationInfo | null;
  inserts: PendingInsert[];
  /** SQL result editing updates existing cells; Open Data also changes rows. */
  canModifyRows?: boolean;
  deleted(row: number): boolean;
  addRow(): number;
  duplicate(row: number): Promise<number | null>;
  deleteRows(rows: number[]): Promise<void>;
  restoreRow(row: number): void;
  setNew(insertId: number, column: string, value: CellValue | undefined): void;
  removeInserts(insertIds: readonly number[]): void;
  editable(column: string): boolean;
  value(row: number, column: string): CellValue | undefined;
  begin(row: number, column: string): Promise<string | null | undefined>;
  /** Null when all rows are ready, otherwise the reason preparation failed. */
  prepareRows(rows: number[], columns: string[]): Promise<string | null>;
  /** Forget a row an editor was opened on and closed without a change. */
  release(row: number): void;
  reorderBlocked: boolean;
  beforeReorder(): boolean;
  set(row: number, column: string, value: CellValue): void;
  setRow(row: number, values: Record<string, CellValue>): void;
  replaceText(row: number, column: string, text: string): void;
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
  insertsById: new Map(),
  error: "",
  submitting: false,
  textQueue: null,
  relocationToken: 0,
  relocating: false,
  resultId: null,
  nodeId: "",
});
const changed = (row: PendingRow) => Object.keys(row.changes).length > 0;
const keyId = (key: string[]) => JSON.stringify(key);
function indexRows(rows: PendingRow[]): Map<string, PendingRow> {
  const indexed = new Map<string, PendingRow>();
  for (const row of rows) {
    const key = keyId(row.key);
    if (!indexed.has(key)) indexed.set(key, row);
  }
  return indexed;
}
const cell = (value: CopyCell): string | null =>
  value.isNull ? null : copyCellText(value);

export function useTableEdits(deps: TableEditsDeps) {
  const tabs = reactive<Record<string, TabEdits>>({});
  let nextInsertId = 1;
  async function load(
    id: string,
    profileId: string,
    nodeId: string,
    from: string,
    projection?: string[],
  ) {
    const tab = empty();
    tab.nodeId = nodeId;
    tabs[id] = tab;
    const current = tabs[id]!;
    try {
      const info = await deps.relation(profileId, nodeId);
      if (tabs[id] !== current) return;
      current.info = info;
      const result = editability(from, info);
      if (
        result.editable &&
        projection &&
        (new Set(projection).size !== projection.length ||
          result.table.key.some((column) => !projection.includes(column)))
      ) {
        current.state = "readonly";
        current.reason =
          "Include every primary key or unique key column once in the SELECT to edit rows.";
        return;
      }
      current.state = result.editable ? "editable" : "readonly";
      current.table = result.editable ? result.table : null;
      if (current.table && projection)
        current.table.editable = new Set(
          [...current.table.editable].filter((column) =>
            projection.includes(column),
          ),
        );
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
  /**
   * Rows indexed into another result are carried by key alone: those with a
   * change wait in `elsewhere` for a relocation to place them again, and
   * those without one are dropped, so no later edit can reach them by number.
   */
  function adopt(tab: TabEdits, resultId: string) {
    if (tab.resultId === resultId) return;
    if (tab.resultId !== null) {
      tab.elsewhere.push(...Object.values(tab.rows).filter(changed));
      tab.deletedElsewhere.push(...Object.values(tab.deletes));
      tab.rows = {};
      tab.deletes = {};
    }
    tab.resultId = resultId;
  }
  /**
   * Exact values of the named cells of one row, read cell by cell: a copy is
   * bounded at 1 MiB, and a large value in a column nobody is editing must
   * not stop the row from being edited.
   */
  async function readCells(
    resultId: string,
    row: number,
    columns: string[],
    names: string[],
  ): Promise<Record<string, string | null>> {
    const read = await Promise.all(
      names.map(async (name) => {
        const index = columns.indexOf(name);
        if (index < 0) throw new Error(`${name} is not in this result.`);
        const copied = (
          await deps.copyRange(resultId, 0, row, row + 1, index, index + 1)
        )[0]?.[0];
        if (!copied) throw new Error("The row is no longer in this result.");
        return [name, cell(copied)] as const;
      }),
    );
    return Object.fromEntries(read);
  }
  /**
   * The pending row an edit of `row` belongs to, reading the key and the
   * `wanted` columns' exact values that are not known yet. Null when the tab
   * cannot edit, or the row cannot be read — which the tab then says.
   */
  async function begin(
    id: string,
    resultId: string,
    row: number,
    columns: string[],
    wanted: string[] = columns,
  ): Promise<PendingRow | null> {
    const tab = tabs[id];
    if (!tab?.table || tab.state !== "editable" || tab.deletes[row])
      return null;
    if (deps.currentResult?.(id) && deps.currentResult(id) !== resultId)
      return null;
    adopt(tab, resultId);
    const table = tab.table;
    const rows = tab.rows;
    const current = () =>
      tabs[id] === tab &&
      tab.rows === rows &&
      tab.resultId === resultId &&
      !tab.deletes[row] &&
      (!deps.currentResult?.(id) || deps.currentResult(id) === resultId);
    const known = tab.rows[row]?.original ?? {};
    const names = [
      ...new Set([...(tab.rows[row] ? [] : table.key), ...wanted]),
    ].filter((name) => !(name in known));
    let read: Record<string, string | null>;
    try {
      read = await readCells(resultId, row, columns, names);
    } catch (error) {
      if (current()) tab.error = `Could not read this row: ${errorText(error)}`;
      return null;
    }
    if (!current()) return null;
    let pending = tab.rows[row];
    if (!pending) {
      const key = table.key.map((name) => read[name]);
      if (key.some((part) => part === null || part === undefined)) return null;
      // A change made to this row while another page was on screen.
      const earlier = tab.elsewhere.findIndex(
        (item) => keyId(item.key) === keyId(key as string[]),
      );
      if (earlier >= 0) pending = tab.elsewhere.splice(earlier, 1)[0]!;
      else {
        let version: RowVersion | null;
        try {
          version = await deps.readVersion(id, resultId, tab.nodeId, row);
        } catch (error) {
          if (current())
            tab.error = `Could not read this row's version: ${errorText(error)}`;
          return null;
        }
        if (!current()) return null;
        // Another edit start may have created and changed this draft while
        // the version IPC was pending. Keep its original version and changes.
        pending = tab.rows[row];
        if (!pending) {
          if (!validRowVersion(version)) {
            tab.error =
              "This row has no reliable version. Reload the page before editing.";
            return null;
          }
          pending = {
            key: key as string[],
            original: {},
            changes: {},
            version,
          };
        }
      }
      tab.rows[row] = pending;
    }
    for (const [name, value] of Object.entries(read))
      if (!(name in pending.original)) pending.original[name] = value;
    return pending;
  }
  /** Stage all exact reads before installing any drafts for a bulk action. */
  async function prepareRows(
    id: string,
    resultId: string,
    rows: number[],
    columns: string[],
    wanted: string[],
    onError?: (message: string) => void,
  ): Promise<boolean> {
    const tab = tabs[id];
    if (!tab?.table || tab.state !== "editable") return false;
    if (tab.textQueue && !(await tab.textQueue.done)) return false;
    const table = tab.table;
    const current = () =>
      tabs[id] === tab &&
      tab.table === table &&
      tab.state === "editable" &&
      tab.resultId === resultId &&
      !tab.relocating &&
      (!deps.canEdit || deps.canEdit(id)) &&
      (!deps.currentResult?.(id) || deps.currentResult(id) === resultId);
    if (
      (deps.currentResult?.(id) && deps.currentResult(id) !== resultId) ||
      (deps.canEdit && !deps.canEdit(id))
    )
      return false;
    adopt(tab, resultId);
    if (!current()) return false;
    const groups = new Map<string, { names: string[]; rows: number[] }>();
    const staged = new Map<
      number,
      { original: Record<string, string | null>; version: RowVersion }
    >();
    const targets = [...new Set(rows)];
    try {
      for (const row of targets) {
        if (!Number.isSafeInteger(row) || row < 0 || tab.deletes[row])
          throw new Error("A selected row is no longer editable.");
        const pending = tab.rows[row];
        const names = [
          ...new Set([...(pending ? [] : table.key), ...wanted]),
        ].filter((name) => !(name in (pending?.original ?? {})));
        if (!names.length) continue;
        const key = JSON.stringify(names);
        if (!groups.has(key)) groups.set(key, { names, rows: [] });
        groups.get(key)!.rows.push(row);
      }
      for (const group of groups.values()) {
        const indexes = group.names.map((name) => {
          const index = columns.indexOf(name);
          if (index < 0) throw new Error(`${name} is not in this result.`);
          return index;
        });
        const size = Math.min(256, Math.floor(10_000 / indexes.length));
        if (!size)
          throw new Error("Read at most 10,000 exact cells per edit request.");
        for (let start = 0; start < group.rows.length; start += size) {
          const reply = await readEditRows(
            (batch, fields) =>
              deps.readRows(id, resultId, tab.nodeId, batch, fields),
            group.rows.slice(start, start + size),
            indexes,
            current,
          );
          for (const item of reply)
            staged.set(item.row, {
              original: Object.fromEntries(
                group.names.map((name, index) => [
                  name,
                  cell(item.cells[index]!),
                ]),
              ),
              version: item.version,
            });
        }
      }
      if (!current()) return false;
      // Recheck cached destinations too: another action may have removed them.
      for (const row of targets) {
        if (tab.deletes[row])
          throw new Error(
            "A selected row was marked for deletion while preparing edits.",
          );
        if (
          !tab.rows[row] &&
          table.key.some((name) => staged.get(row)?.original[name] == null)
        )
          throw new Error(
            "A selected row has no reliable key. Reload the page before editing.",
          );
        const known = tab.rows[row]?.original ?? {};
        if (
          wanted.some(
            (name) =>
              !(name in known) && !(name in (staged.get(row)?.original ?? {})),
          )
        )
          throw new Error(
            "A selected row's draft changed while preparing edits. Try again.",
          );
      }
      for (const [row, read] of staged) {
        let pending = tab.rows[row];
        if (!pending) {
          const key = table.key.map((name) => read.original[name]!) as string[];
          const earlier = tab.elsewhere.findIndex(
            (item) => keyId(item.key) === keyId(key),
          );
          pending =
            earlier >= 0
              ? tab.elsewhere.splice(earlier, 1)[0]!
              : { key, original: {}, changes: {}, version: read.version };
          tab.rows[row] = pending;
        }
        for (const [name, value] of Object.entries(read.original))
          if (!(name in pending.original)) pending.original[name] = value;
      }
      return true;
    } catch (error) {
      if (current()) {
        const message = `Could not prepare the selected rows: ${errorText(error)}`;
        if (onError) onError(message);
        else tab.error = message;
      }
      return false;
    }
  }
  function release(id: string, row: number) {
    const pending = tabs[id]?.rows[row];
    if (pending && !changed(pending)) delete tabs[id]!.rows[row];
  }
  function setRow(id: string, row: number, values: Record<string, CellValue>) {
    const pending = tabs[id]?.rows[row];
    if (!pending) return;
    for (const [column, value] of Object.entries(values)) {
      if (!editable(id, column)) continue;
      if (pending.original[column] === (value === null ? null : value.text))
        delete pending.changes[column];
      else pending.changes[column] = value;
    }
    release(id, row);
  }
  function set(id: string, row: number, column: string, value: CellValue) {
    setRow(id, row, { [column]: value });
  }
  /** Stage confirmed replacements in order, even if the user moves on while reading. */
  function replaceText(
    id: string,
    resultId: string,
    row: number,
    columns: string[],
    column: string,
    text: string,
  ) {
    const tab = tabs[id];
    if (!tab || tab.submitting) return;
    tab.textQueue ??= { done: Promise.resolve(true) };
    const queue = tab.textQueue;
    const current = () => tabs[id] === tab && tab.textQueue === queue;
    const done = queue.done.then(async (previousOk) => {
      if (!current()) return false;
      const pending = await begin(id, resultId, row, columns, [column]);
      if (
        !current() ||
        !pending ||
        tab.resultId !== resultId ||
        (deps.canEdit && !deps.canEdit(id))
      )
        return false;
      set(id, row, column, { text });
      return previousOk;
    });
    queue.done = done;
    void done.then(() => {
      if (current() && queue.done === done) tab.textQueue = null;
    });
  }
  function revertCell(id: string, row: number, column: string) {
    const tab = tabs[id];
    if (!tab || tab.submitting || tab.textQueue) return;
    const pending = tab.rows[row];
    if (!pending) return;
    delete pending.changes[column];
    if (!Object.keys(pending.changes).length) delete tab.rows[row];
  }
  function revertAll(id: string) {
    const tab = tabs[id];
    if (!tab || tab.submitting) return;
    clear(tab);
  }
  function clear(tab: TabEdits) {
    tab.textQueue = null;
    tab.rows = {};
    tab.elsewhere = [];
    tab.deletes = {};
    tab.deletedElsewhere = [];
    tab.insertsById.clear();
    tab.newRows = [];
    tab.error = "";
  }
  function allRows(id: string): PendingRow[] {
    const tab = tabs[id];
    return tab
      ? [...Object.values(tab.rows), ...tab.elsewhere].filter(changed)
      : [];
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
      (tab?.deletedElsewhere.length ?? 0) +
      Number(!!tab?.textQueue)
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
    const tab = tabs[id];
    if (tab?.table) {
      const insert: PendingInsert = { id: insertId, values: {} };
      tab.insertsById.set(insertId, insert);
      tab.newRows.push(insert);
    }
    return insertId;
  }
  function inserts(id: string): PendingInsert[] {
    return tabs[id]?.newRows ?? [];
  }
  function removeInserts(id: string, insertIds: readonly number[]) {
    const tab = tabs[id];
    if (!tab || !insertIds.length) return;
    const removed = new Set(
      insertIds.filter((insertId) => tab.insertsById.delete(insertId)),
    );
    if (removed.size)
      tab.newRows = tab.newRows.filter((insert) => !removed.has(insert.id));
  }
  function setNew(
    id: string,
    insertId: number,
    column: string,
    value: CellValue | undefined,
  ) {
    const tab = tabs[id];
    const insert = tab?.insertsById.get(insertId);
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
    if (tab.textQueue && !(await tab.textQueue.done)) return null;
    if (tabs[id] !== tab || !tab.table) return null;
    const table = tab.table;
    const had = !!tab.rows[row];
    const displayed = new Set(columns);
    const key = new Set(table.key);
    const fields = (tab.info?.columns ?? []).flatMap(({ name, hasDefault }) =>
      displayed.has(name) &&
      table.editable.has(name) &&
      !(hasDefault && key.has(name))
        ? [name]
        : [],
    );
    if (!(await prepareRows(id, resultId, [row], columns, fields))) return null;
    if (
      tabs[id] !== tab ||
      tab.table !== table ||
      tab.resultId !== resultId ||
      tab.state !== "editable" ||
      tab.relocating ||
      (deps.canEdit && !deps.canEdit(id)) ||
      (deps.currentResult?.(id) && deps.currentResult(id) !== resultId)
    )
      return null;
    const original = tab.rows[row];
    if (!original) return null;
    if (!had) release(id, row);
    const insertId = addRow(id);
    for (const name of fields) {
      const value = original.original[name];
      if (value !== undefined)
        setNew(id, insertId, name, value === null ? null : { text: value });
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
    const targets = [...new Set(rows)].filter((row) => !tab.deletes[row]);
    if (!(await prepareRows(id, resultId, targets, columns, []))) return;
    if (
      tabs[id] !== tab ||
      tab.resultId !== resultId ||
      tab.state !== "editable" ||
      tab.relocating ||
      (deps.canEdit && !deps.canEdit(id)) ||
      (deps.currentResult?.(id) && deps.currentResult(id) !== resultId) ||
      targets.some((row) => !tab.rows[row] || tab.deletes[row])
    )
      return;
    for (const row of targets) {
      const pending = tab.rows[row];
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
    const state = deps.session(id);
    return sql &&
      (state.snapshot?.transaction === "active" ||
        state.transactionMode === "manual")
      ? wrapInSavepoint(sql)
      : sql;
  }
  async function submit(id: string): Promise<boolean> {
    const tab = tabs[id];
    while (tab?.textQueue) {
      if (!(await tab.textQueue.done) || tabs[id] !== tab) return false;
    }
    if (!tab || !count(id)) return true;
    if (deps.canEdit && !deps.canEdit(id)) {
      tab.error =
        "This connection is read-only or this result is no longer editable. Revert the pending changes or reload the original result.";
      return false;
    }
    if (tab.submitting) return false;
    if (deps.session(id).snapshot?.transaction === "failed") {
      tab.error =
        "This session's transaction has failed. Roll it back before submitting changes.";
      return false;
    }
    let sql: string;
    try {
      sql = script(id);
    } catch (error) {
      tab.error = errorText(error);
      return false;
    }
    const wrapped = sql.startsWith("SAVEPOINT ");
    tab.submitting = true;
    const refresh = async () => {
      try {
        await deps.reloadPage(id);
      } catch (error) {
        tab.error += ` Could not refresh the page: ${errorText(error)}`;
      }
    };
    const recover = async () => {
      if (!wrapped) return;
      try {
        const outcome = await deps.run(id, RECOVER_SAVEPOINT);
        const state = deps.session(id);
        if (
          outcome?.status !== "completed" ||
          state.snapshot?.transaction !== "active"
        )
          tab.error +=
            " Savepoint recovery was not confirmed; check this transaction before continuing.";
      } catch (error) {
        tab.error += ` Savepoint recovery failed: ${errorText(error)}`;
      }
    };
    try {
      const outcome = await deps.run(id, sql);
      if (!outcome) {
        tab.error =
          deps.session(id).error ||
          "The changes were not submitted. Try again.";
        return false;
      }
      if (outcome?.status === "completed") {
        clear(tab);
        await refresh();
        return true;
      }
      const message = outcome?.messages.find(
        (message) => message.kind === "error",
      );
      tab.error =
        message?.text || outcome?.message || "The changes could not be saved.";
      if (message?.sqlState === "SDB01")
        tab.error +=
          " This row changed or is no longer available. None of this submission's changes were saved. Review the refreshed data, then discard and reapply your edits.";
      await recover();
      await refresh();
      return false;
    } catch (error) {
      tab.error = errorText(error);
      await recover();
      await refresh();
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
        const pendingByKey = indexRows(pending);
        const deletedByKey = indexRows(pendingDeletes);
        for (let row = 0; row < rowCount; row++) {
          const key = parts.map((cells) => cell(cells[row]![0]!));
          if (key.some((part) => part === null)) continue;
          const encodedKey = keyId(key as string[]);
          const match = pendingByKey.get(encodedKey);
          if (match) {
            next[row] = match;
            found.add(encodedKey);
          }
          const deletedMatch = deletedByKey.get(encodedKey);
          if (deletedMatch) {
            nextDeletes[row] = deletedMatch;
            foundDeletes.add(encodedKey);
          }
        }
        tab.rows = next;
        tab.resultId = resultId;
        tab.elsewhere = pending.filter((row) => !found.has(keyId(row.key)));
        tab.deletes = nextDeletes;
        tab.deletedElsewhere = pendingDeletes.filter(
          (row) => !foundDeletes.has(keyId(row.key)),
        );
        return;
      }
      if (tabs[id] !== tab || tab.relocationToken !== token) return;
      tab.resultId = resultId;
      tab.elsewhere = [...allRows(id)];
      tab.deletedElsewhere = [
        ...Object.values(tab.deletes),
        ...tab.deletedElsewhere,
      ];
      tab.rows = {};
      tab.deletes = {};
    } catch (error) {
      if (tabs[id] === tab && tab.relocationToken === token) {
        tab.resultId = resultId;
        tab.elsewhere = [...allRows(id)];
        tab.deletedElsewhere = [
          ...Object.values(tab.deletes),
          ...tab.deletedElsewhere,
        ];
        tab.rows = {};
        tab.deletes = {};
        const relocationError = `Could not match pending rows to this page: ${errorText(error)}`;
        tab.error = tab.error
          ? `${tab.error} ${relocationError}`
          : relocationError;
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
    prepareRows,
    release,
    set,
    setRow,
    replaceText,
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
    removeInserts,
    setNew,
    duplicateRow,
    deleteRows,
    deleted,
    restoreRow,
  };
}
