import { computed, reactive, watch, type Ref } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { ConsoleBinding } from "../editor/workspace";
import type { useWorkspace } from "../editor/useWorkspace";
import { metadataApi } from "../metadata/api";
import { parseRelationId, quoteIdentifier } from "../metadata/tableData";
import { relationId } from "../metadata/tree";
import type { CsvImportTarget } from "./csvImport";
import type { RowTarget } from "./references";
import { resultApi } from "./results";
import type { QuerySessions, QueryTab } from "./sessions";
import { canRunQuery } from "./status";
import { tableRouteMatches } from "./tableRoute";
import { restoreTablePage } from "./tableTabSnapshot";
import { useTableBrowser, type TableBrowserOptions } from "./useTableBrowser";
import {
  useTableEdits,
  type GridEdits,
  type TableEditsDeps,
} from "./useTableEdits";

export interface TableWorkspaceOptions {
  workspace: Pick<
    ReturnType<typeof useWorkspace>,
    | "tabs"
    | "activeId"
    | "getState"
    | "getBinding"
    | "getTable"
    | "setBinding"
    | "setText"
    | "setPage"
    | "setTable"
  >;
  profiles: Ref<ConnectionProfile[]>;
  activeProfile: Ref<ConnectionProfile | undefined>;
  session: Ref<QueryTab>;
  sessions: Pick<QuerySessions, "get" | "run" | "select" | "rebind" | "states">;
  desktop: boolean;
  openTab: TableBrowserOptions["openTab"];
  runQuery: TableBrowserOptions["runQuery"];
  defaultPageSize?: TableBrowserOptions["defaultPageSize"];
  editsApi?: Pick<
    TableEditsDeps,
    "relation" | "copyRange" | "readVersion" | "readRows"
  >;
}

/** Coordinates table pages, row edits, restored tabs and import eligibility. */
export function useTableWorkspace(options: TableWorkspaceOptions) {
  const { workspace, profiles, activeProfile, session, sessions, desktop } =
    options;
  const {
    tabs,
    activeId,
    getState,
    getBinding,
    getTable,
    setBinding,
    setText,
    setPage,
    setTable,
  } = workspace;
  const browser = useTableBrowser({
    activeId,
    text: (id) => getState(id)?.doc.toString(),
    sessions,
    openTab: options.openTab,
    setText,
    setPage,
    runQuery: options.runQuery,
    defaultPageSize: options.defaultPageSize,
    onOpened: (id, source, profile) => {
      if (profile.targetKey)
        setBinding(id, {
          profileId: profile.id,
          database: source.database,
          targetKey: profile.targetKey,
        });
      void beginTableEdits(id, profile, source);
    },
  });
  const {
    activePage,
    restorePage,
    loadPage,
    reloadPage,
    openTableRows,
    closePage,
  } = browser;
  const selectSources = reactive<
    Record<
      string,
      {
        nodeId: string;
        engine: "postgresql";
        from: string;
        sql: string;
        binding: ConsoleBinding;
        projection: string[];
      }
    >
  >({});
  function editRouteCurrent(id: string) {
    const state = sessions.get(id);
    const profile = profiles.value.find((item) => item.id === state.profileId);
    const source = selectSources[id] ?? getTable(id);
    const binding = selectSources[id]?.binding ?? getBinding(id);
    const result = state.outcome?.result;
    return (
      !!profile &&
      !profile.readOnly &&
      !state.busy &&
      !state.checking &&
      !state.closing &&
      !!state.snapshot?.connected &&
      !!source &&
      !!binding &&
      binding.profileId === state.profileId &&
      tableRouteMatches(profile, binding, source) &&
      parseRelationId(source.nodeId)?.database ===
        (state.database || profile.database) &&
      result?.tableNodeId === source.nodeId &&
      result.resultId === state.latestResultId &&
      result.status === "completed" &&
      result.sets.length === 1 &&
      result.sets[0]?.rowVersions === true
    );
  }
  for (const tab of tabs.value) restoreTable(tab.id);
  function restoreTable(id: string) {
    const table = getTable(id);
    const binding = getBinding(id);
    const page = table
      ? restoreTablePage(table, getState(id)?.doc.toString() ?? "", binding)
      : null;
    if (page) restorePage(id, page);
  }
  async function loadRestoredPage() {
    const id = activeId.value;
    const page = activePage.value;
    const profile = profiles.value.find(
      (item) => item.id === sessions.get(id).profileId,
    );
    const binding = getBinding(id);
    if (
      !page ||
      !profile ||
      !binding ||
      !tableRouteMatches(profile, binding, page.source) ||
      !canRunQuery(sessions.get(id), desktop, !!getState(id)?.doc.length)
    )
      return;
    await loadPage();
    const state = sessions.get(id);
    if (
      activeId.value !== id ||
      activePage.value !== page ||
      state.outcome?.result?.resultId !== state.latestResultId ||
      state.outcome?.status !== "completed"
    )
      return;
    if (!edits.tabs[id]) await beginTableEdits(id, profile, page.source);
  }
  /**
   * Start editing a table page as far as its connection allows: read-only
   * connections and ClickHouse stay read-only, PostgreSQL reads the table's keys.
   */
  function beginTableEdits(
    id: string,
    profile: ConnectionProfile,
    source: { nodeId: string; from: string },
  ): Promise<void> {
    if (profile.readOnly) edits.readonly(id, "This connection is read-only.");
    else if (profile.engine === "postgresql")
      return edits.load(id, profile.id, source.nodeId, source.from);
    else edits.readonly(id, "ClickHouse tables are read-only here.");
    return Promise.resolve();
  }
  const edits = useTableEdits({
    canEdit: editRouteCurrent,
    ...(options.editsApi ?? {
      relation: metadataApi.relation,
      copyRange: resultApi.copyRange,
      readVersion: resultApi.rowVersion,
      readRows: resultApi.editRows,
    }),
    currentResult: (id) => {
      const state = sessions.get(id);
      return state.outcome?.result?.resultId === state.latestResultId
        ? state.latestResultId
        : "__no_current_table_result__";
    },
    run: (id, sql) => sessions.run(id, sql),
    session: (id) => ({
      outcome: sessions.get(id).latestExecution,
      snapshot: sessions.get(id).snapshot,
      error: sessions.get(id).error,
    }),
    reloadPage: async (id) => {
      const source = selectSources[id];
      if (source) {
        // Refresh what produced this result, including a selection inside a
        // larger document. Applying edits never runs newly typed editor text.
        const profile = profiles.value.find(
          (item) => item.id === source.binding.profileId,
        );
        const state = sessions.get(id);
        if (
          !profile ||
          state.profileId !== profile.id ||
          (state.database || profile.database) !==
            (source.binding.database || profile.database) ||
          !tableRouteMatches(profile, source.binding, source)
        )
          return;
        await sessions.run(id, source.sql);
      } else await reloadPage(id);
    },
  });
  watch(
    [
      activeId,
      () => session.value.outcome?.result?.resultId,
      () => session.value.outcome?.status,
      () => session.value.outcome?.result?.status,
      () => edits.tabs[activeId.value]?.submitting,
    ],
    ([_activeId, resultId, outcomeStatus, resultStatus]) => {
      const id = activeId.value;
      const page = activePage.value;
      const result = session.value.outcome?.result;
      if (
        !resultId ||
        resultId !== session.value.latestResultId ||
        !result ||
        outcomeStatus !== "completed" ||
        resultStatus !== "completed"
      )
        return;
      if (edits.tabs[id]?.submitting) return;
      if (!page) {
        const profile = profiles.value.find(
          (item) => item.id === sessions.get(id).profileId,
        );
        const binding = getBinding(id);
        const ref = result.tableNodeId
          ? parseRelationId(result.tableNodeId)
          : null;
        const sql = session.value.outcome?.exportSource?.sql;
        const source =
          ref && result.tableNodeId
            ? {
                nodeId: result.tableNodeId,
                engine: "postgresql" as const,
                from: `${quoteIdentifier("postgresql", ref.namespace)}.${quoteIdentifier("postgresql", ref.relation)}`,
              }
            : null;
        const versioned =
          result.sets.length === 1 && result.sets[0]?.rowVersions === true;
        if (
          !profile ||
          !binding ||
          !source ||
          !sql ||
          !versioned ||
          profile.engine !== "postgresql" ||
          binding.profileId !== profile.id ||
          !tableRouteMatches(profile, binding, source)
        ) {
          if (!edits.count(id)) {
            delete selectSources[id];
            edits.readonly(
              id,
              profile?.readOnly
                ? ""
                : profile?.engine === "clickhouse"
                  ? "ClickHouse query results are read-only."
                  : "Editing requires a plain SELECT from one table, without WHERE or other clauses.",
            );
          }
          return;
        }
        const projection = result.sets[0]!.columns.map((column) => column.name);
        const previous = selectSources[id];
        const sameSource =
          previous?.nodeId === source.nodeId &&
          previous.binding.profileId === binding.profileId &&
          previous.binding.targetKey === binding.targetKey;
        // A draft never changes table just because another result is shown.
        if (edits.count(id) && !sameSource) return;
        selectSources[id] = {
          ...source,
          sql,
          binding: { ...binding },
          projection,
        };
        if (edits.count(id)) {
          void edits.relocate(
            id,
            resultId,
            result.sets[0]!.rowCount,
            projection,
          );
        } else if (
          !sameSource ||
          !edits.tabs[id] ||
          JSON.stringify(previous.projection) !== JSON.stringify(projection) ||
          edits.tabs[id]?.state === "readonly"
        ) {
          if (profile.readOnly) edits.readonly(id, "");
          else
            void edits.load(
              id,
              profile.id,
              source.nodeId,
              source.from,
              projection,
            );
        }
        return;
      }
      if (selectSources[id] && !edits.count(id)) {
        delete selectSources[id];
        edits.forget(id);
      }
      if (edits.count(id) > 0) {
        void edits.relocate(
          id,
          resultId,
          result.sets[0]?.rowCount ?? 0,
          result.sets[0]?.columns.map((column) => column.name) ?? [],
        );
        return;
      }
      // A restored tab also supports the ordinary Run action. It must first
      // finish reading the page before fetching keys and enabling edits.
      if (edits.tabs[id]) return;
      const profile = profiles.value.find(
        (item) => item.id === sessions.get(id).profileId,
      );
      const binding = getBinding(id);
      if (
        !profile ||
        !binding ||
        !tableRouteMatches(profile, binding, page.source)
      )
        return;
      void beginTableEdits(id, profile, page.source);
    },
  );
  const activeEdits = computed<GridEdits | null>(() => {
    const id = activeId.value;
    const tab = edits.tabs[id];
    if (!tab) return null;
    const result = session.value.outcome?.result;
    const source = activePage.value?.source ?? selectSources[id];
    const canModifyRows = !!activePage.value;
    const ownsResult =
      !!source &&
      session.value.outcome?.status === "completed" &&
      result?.status === "completed" &&
      result.resultId === session.value.latestResultId &&
      result.tableNodeId === source.nodeId &&
      tab.nodeId === source.nodeId;
    const ownsDrafts =
      ownsResult &&
      (tab.resultId === null || tab.resultId === result?.resultId);
    const versioned = ownsResult && editRouteCurrent(id);
    const readOnly = !!activeProfile.value?.readOnly;
    const guardedState = versioned && !readOnly ? tab.state : "readonly";
    const guardedReason = readOnly
      ? ""
      : versioned || tab.state === "readonly"
        ? tab.reason
        : "This result has no reliable row versions. Load the table again to edit.";
    return {
      state: tab.relocating ? "loading" : guardedState,
      reason: guardedReason,
      error: tab.error,
      submitting: tab.submitting,
      count: edits.count(id),
      summary: edits.summary(id),
      info: ownsResult ? tab.info : null,
      inserts: ownsResult ? edits.inserts(id) : [],
      canModifyRows,
      deleted: (row) => ownsDrafts && edits.deleted(id, row),
      addRow: () => (canModifyRows ? edits.addRow(id) : -1),
      duplicate: async (row) => {
        if (!canModifyRows) return null;
        const result = sessions.get(id).outcome?.result;
        return result?.resultId
          ? edits.duplicateRow(
              id,
              result.resultId,
              row,
              result.sets[0]?.columns.map((item) => item.name) ?? [],
            )
          : null;
      },
      deleteRows: async (rows) => {
        if (!canModifyRows) return;
        const result = sessions.get(id).outcome?.result;
        if (result?.resultId)
          await edits.deleteRows(
            id,
            result.resultId,
            rows,
            result.sets[0]?.columns.map((item) => item.name) ?? [],
          );
      },
      restoreRow: (row) => edits.restoreRow(id, row),
      setNew: (insertId, column, value) =>
        edits.setNew(id, insertId, column, value),
      removeInsert: (insertId) => edits.removeInsert(id, insertId),
      editable: (column) =>
        versioned && !readOnly && !tab.relocating && edits.editable(id, column),
      value: (row, column) =>
        ownsDrafts ? edits.value(id, row, column) : undefined,
      begin: async (row, column) => {
        if (!versioned || readOnly) return undefined;
        const result = sessions.get(id).outcome?.result;
        if (!result?.resultId) return undefined;
        const pending = await edits.begin(
          id,
          result.resultId,
          row,
          result.sets[0]?.columns.map((item) => item.name) ?? [],
          [column],
        );
        return pending?.original[column];
      },
      prepareRows: async (rows, wanted) => {
        if (!versioned || readOnly)
          return "This result is no longer editable. Reload the table.";
        const result = sessions.get(id).outcome?.result;
        if (!result?.resultId)
          return "The table result is no longer available.";
        const ready = await edits.prepareRows(
          id,
          result.resultId,
          rows,
          result.sets[0]?.columns.map((item) => item.name) ?? [],
          wanted,
        );
        return ready
          ? null
          : edits.tabs[id]?.error ||
              "Could not prepare the selected rows for editing.";
      },
      release: (row) => edits.release(id, row),
      set: (row, column, value) => edits.set(id, row, column, value),
      revertCell: (row, column) => edits.revertCell(id, row, column),
      revertAll: () => edits.revertAll(id),
      submit: () => edits.submit(id),
      script: () => edits.script(id),
    };
  });
  const activeCsvTarget = computed<CsvImportTarget | null>(() => {
    const page = activePage.value;
    const profile = activeProfile.value;
    const binding = getBinding(activeId.value);
    if (
      !page ||
      !profile ||
      !binding ||
      profile.engine !== "postgresql" ||
      profile.readOnly ||
      !profile.targetKey ||
      binding.profileId !== profile.id ||
      !tableRouteMatches(profile, binding, page.source)
    )
      return null;
    return {
      profileId: profile.id,
      expectedTargetKey: profile.targetKey,
      nodeId: page.source.nodeId,
    };
  });
  const csvImportDisabledReason = computed(() => {
    if (session.value.busy) return "Wait for the current query to finish.";
    if (session.value.snapshot?.transaction !== "none")
      return "Finish the current transaction before importing CSV.";
    if (activeEdits.value?.count)
      return "Apply or revert pending changes before importing CSV.";
    return "";
  });
  function openRelatedRow(target: RowTarget) {
    const source = activePage.value?.source ?? selectSources[activeId.value];
    const profile = activeProfile.value;
    const binding =
      selectSources[activeId.value]?.binding ?? getBinding(activeId.value);
    if (
      !source ||
      !profile ||
      !binding ||
      !tableRouteMatches(profile, binding, source)
    )
      return;
    const database = parseRelationId(source.nodeId)?.database ?? null;
    void openTableRows(
      {
        profile,
        node: {
          id: relationId(database, target.namespace, target.relation),
          kind: "table",
          name: target.relation,
          detail: "",
          expandable: true,
        },
      },
      target.filter,
    );
  }
  function syncConnectionModes(
    available: ConnectionProfile[],
    previous: ConnectionProfile[],
  ): Promise<void> {
    const updates: Promise<void>[] = [];
    for (const profile of available) {
      const before = previous.find((item) => item.id === profile.id);
      if (!before || !!before.readOnly === !!profile.readOnly) continue;
      for (const [id, state] of Object.entries(sessions.states)) {
        if (state.profileId !== profile.id) continue;
        updates.push(
          sessions
            .rebind(id, profile.id, state.database)
            .then(() => {
              if (profile.readOnly) return;
              // A draft staged before read-only was enabled belongs to its old
              // result. Keep it until the user submits or reverts it explicitly.
              if (edits.tabs[id]?.state === "editable" && edits.count(id))
                return;
              const table = getTable(id);
              const page = table
                ? restoreTablePage(
                    table,
                    getState(id)?.doc.toString() ?? "",
                    getBinding(id),
                  )
                : null;
              if (page)
                void edits.load(
                  id,
                  profile.id,
                  page.source.nodeId,
                  page.source.from,
                );
              else edits.forget(id);
            })
            .catch(() => {
              // Session cleanup reports its own error beside the toolbar.
            }),
        );
      }
    }
    return Promise.all(updates).then(() => {});
  }
  function reconcileConnection(
    id: string,
    profileId: string,
    previousBinding: ConsoleBinding | undefined,
  ) {
    const table = getTable(id);
    const chosen = profiles.value.find((profile) => profile.id === profileId);
    if (
      table &&
      (!chosen ||
        chosen.engine !== table.engine ||
        chosen.targetKey !== previousBinding?.targetKey)
    ) {
      closePage(id);
      setTable(id, null);
      edits.forget(id);
    }
    if (
      !profileId ||
      !profiles.value.find((profile) => profile.id === profileId)?.targetKey
    )
      setBinding(id, null);
    const select = selectSources[id];
    if (
      select &&
      (!chosen ||
        chosen.id !== select.binding.profileId ||
        !tableRouteMatches(chosen, select.binding, select))
    ) {
      delete selectSources[id];
      edits.forget(id);
    }
  }

  function closeTable(id: string) {
    closePage(id);
    delete selectSources[id];
    edits.forget(id);
  }
  return {
    ...browser,
    edits,
    activeEdits,
    activeCsvTarget,
    csvImportDisabledReason,
    loadRestoredPage,
    restoreTable,
    closeTable,
    reconcileConnection,
    syncConnectionModes,
    openRelatedRow,
  };
}
