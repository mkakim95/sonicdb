import { tableView, recordUndo, remember } from "./tableViewState";
import { computed, reactive, type Ref } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { MetadataNode, RowKey } from "../metadata/types";
import { tableSource } from "../metadata/tableData";
import {
  alignOffset,
  clauseText,
  countSql,
  lastOffset,
  newPage,
  nextSort,
  orderSort,
  orderText,
  pageSql,
  readCount,
  rowKeyOrder,
  totalAfterPage,
  type PageState,
} from "./paging";
import { resultApi } from "./results";
import { tableSnapshot, type TableTabSnapshot } from "./tableTabSnapshot";
import type { QueryOutcome, TableReadContext } from "./sessions";
import type { ExecutionOrigin } from "./errors";

/**
 * What the pager needs of the session store, and no more: it binds the tab it
 * opens, submits a count of its own, and reads back what a submission
 * returned. Narrow on purpose, so the pager can be driven without one.
 */
export interface TableBrowserSessions {
  select(id: string, profileId: string, database?: string): void;
  run(id: string, sql: string): Promise<QueryOutcome | undefined>;
  get(id: string): {
    outcome: QueryOutcome | null;
    busy?: boolean;
    closing?: boolean;
  };
}

export interface TableBrowserOptions {
  activeId: Ref<string>;
  /** Current text by tab, including edits made while a count is pending. */
  text: (id: string) => string | undefined;
  sessions: TableBrowserSessions;
  /** Open a tab on a statement and return the id it was given. */
  openTab: (sql: string, title: string) => string;
  /** Write the pager's statement into the tab it belongs to. */
  setText: (id: string, sql: string) => void;
  setPage?: (id: string, sql: string, table: TableTabSnapshot) => void;
  /** Submit what that tab holds — the same path the Run button takes. */
  runQuery: (
    id: string,
    fullDocument?: boolean,
    tableRead?: TableReadContext,
    chosenOrigin?: ExecutionOrigin,
  ) => Promise<{ sql: string; outcome: QueryOutcome | null } | undefined>;
  /** The first cell of a result, which is how `count(*)` becomes a number. */
  readCell?: (resultId: string) => Promise<string | undefined>;
  onRelationOpened?: (profile: ConnectionProfile, node: MetadataNode) => void;
  onOpened?: (
    id: string,
    source: ReturnType<typeof tableSource> & {},
    profile: ConnectionProfile,
  ) => void;
  /**
   * The size a newly opened tab starts on, read when it opens so a changed
   * setting reaches the next tab. A tab already open, or restored, keeps the
   * size it has.
   */
  defaultPageSize?: () => number;
  /** Read current usable key metadata only after the user requests a stable order. */
  readRowKey?: (
    id: string,
    source: PageState["source"],
  ) => Promise<RowKey | null>;
}

async function firstCell(resultId: string): Promise<string | undefined> {
  const view = await resultApi.viewport(resultId, 0, 0, 1, 0, 1);
  return view.rows[0]?.[0]?.text;
}

/**
 * Paging through a relation the tree opened. The pager owns the statement in
 * the tab and the arithmetic behind it; the view binds buttons to the four
 * verbs below and renders `activePage`.
 *
 * A verb starts on the tab in front and keeps that identity across awaits.
 */
export function useTableBrowser(options: TableBrowserOptions) {
  const { activeId, text, sessions, openTab, setText, runQuery } = options;
  const readCell = options.readCell ?? firstCell;
  /**
   * The relation each tab opened from the tree is paging through. A tab the
   * user opened themselves has no entry and never gets one: the pager owns
   * the statement it writes, and nothing may rewrite SQL somebody typed.
   */
  const pages = reactive<Record<string, PageState>>({});
  const displayedSql = reactive<Record<string, string>>({});
  const unloaded = new Set<string>();
  const ordering = reactive(new Map<string, symbol>());
  const orderErrors = reactive<Record<string, string>>({});
  const orderBusy = computed(() => ordering.has(activeId.value));
  const orderError = computed(() => orderErrors[activeId.value] ?? "");
  /**
   * The pager is drawn only while the tab still holds the statement the pager
   * wrote. Editing that text makes the tab an ordinary SQL tab, because the
   * pager can no longer claim to know what is on screen.
   */
  const activePage = computed(() => {
    const page = pages[activeId.value];
    return page &&
      page.sql === text(activeId.value) &&
      (!displayedSql[activeId.value] ||
        displayedSql[activeId.value] === page.sql)
      ? page
      : null;
  });

  /** Both Run and pager actions reconcile the result with the SQL submitted. */
  async function execute(
    id: string,
    fullDocument = false,
    chosenOrigin?: ExecutionOrigin,
  ) {
    const page = pages[id];
    const sql = page?.sql;
    const pageOffset = sql === text(id) ? page?.offset : undefined;
    const tableRead =
      page?.source.engine === "postgresql" && sql === text(id)
        ? {
            nodeId: page.source.nodeId,
            filter: page.filter,
            order: page.order,
            size: page.size,
            offset: page.offset,
          }
        : undefined;
    const result = await runQuery(id, fullDocument, tableRead, chosenOrigin);
    if (result?.outcome && result.sql === sql && pageOffset !== undefined)
      result.outcome.pageOffset = pageOffset;
    if (!page || pages[id] !== page || page.sql !== sql || !result) return;
    displayedSql[id] = result.sql;
    if (result.sql !== sql || text(id) !== sql) return;
    const outcome = result.outcome;
    if (!outcome || outcome.status === "failed") return;
    const rows = outcome.result?.sets?.[0]?.rowCount;
    if (rows === undefined) return;
    // Explicit Run refreshes the data: a previously counted end may have
    // grown. Navigation and sorting still retain their relation's count.
    if (!fullDocument) page.total = -1;
    page.complete =
      outcome.status === "completed" && outcome.result.status === "completed";
    if (page.complete) page.total = totalAfterPage(page, rows);
    page.rows = rows;
    unloaded.delete(id);
    return page.complete;
  }

  /**
   * Double-clicking a table or view opens its rows in a tab of its own, named
   * after the object, the way DataGrip's data editor does. The statement is
   * the tab's text rather than something hidden: the page is a `LIMIT` and an
   * `OFFSET` a user can read, change and run again. The tree browses a whole
   * server, so the tab binds to the database the object actually lives in
   * rather than to wherever the profile happens to connect.
   */
  function openTableRows(
    request: {
      profile: ConnectionProfile;
      node: MetadataNode;
    },
    filter?: string,
  ): Promise<void> {
    const source = tableSource(request.profile, request.node);
    if (!source) return Promise.resolve();
    const page = newPage(source, options.defaultPageSize?.());
    if (filter) {
      page.filter = filter;
      page.sql = pageSql(page);
    }
    const id = openTab(page.sql, source.title);
    pages[id] = page;
    sessions.select(id, request.profile.id, source.database);
    options.onOpened?.(id, source, request.profile);
    const owner = pages[id]!;
    const sql = owner.sql;
    return runPage(id, page.size, 0).then(() => {
      if (
        pages[id] === owner &&
        owner.sql === sql &&
        text(id) === sql &&
        owner.complete &&
        sessions.get(id).outcome?.status === "completed"
      )
        options.onRelationOpened?.(request.profile, request.node);
    });
  }

  /** Write a page's statement into the tab, run it, and record what came back. */
  async function runPage(
    id: string,
    size: number,
    offset: number,
    clauses?: { filter?: string; order?: string },
    load = false,
  ) {
    const page = pages[id];
    if (!page) return;
    const previous = page.filter;
    const view = clauses?.filter !== undefined ? tableView(page) : undefined;
    const priorDraft = view?.draft.filter;
    page.size = size;
    page.offset = offset;
    // A filter changes which rows exist, so a count taken without it is a
    // number about another relation and is given up rather than shown.
    if (clauses?.filter !== undefined && clauses.filter !== page.filter) {
      page.filter = clauses.filter;
      page.total = -1;
      page.rows = -1;
    }
    if (clauses?.order !== undefined && page.order !== clauses.order) {
      page.order = clauses.order;
      delete page.verifiedOrder;
    }
    delete orderErrors[id];
    page.sql = pageSql(page);
    if (options.setPage) options.setPage(id, page.sql, tableSnapshot(page));
    else setText(id, page.sql);
    if (clauses?.order === "") tableView(page).draft.order = "";
    if (view) {
      tableView(page);
      view.draft.filter = page.filter;
    }
    const undo =
      priorDraft !== undefined && priorDraft !== page.filter
        ? priorDraft
        : previous;
    if (unloaded.has(id) && !load) {
      if (view && undo !== page.filter) recordUndo(view, undo);
      return;
    }
    const completed = await execute(id, true);
    if (view && completed) {
      if (undo !== page.filter) recordUndo(view, undo);
      remember(view, page.filter);
    } else if (
      view &&
      !completed &&
      clauses?.filter === "" &&
      priorDraft &&
      pages[id] === page &&
      text(id) === page.sql &&
      !page.filter &&
      !view.draft.filter
    ) {
      // Clear may reload an unchanged WHERE. A failed read must not lose the draft.
      view.draft.filter = priorDraft;
    }
    if (load && page.rows >= 0) unloaded.delete(id);
  }

  /**
   * Ask the server for the exact row count, then draw `offset`. The count is a
   * submission of its own and a submission replaces the tab's result, so the
   * page is drawn again afterwards rather than being kept — which is also why
   * this is only ever run when the user asks for it.
   */
  async function countRows(id: string, offset: (total: number) => number) {
    const page = pages[id];
    if (!page) return;
    const sql = page.sql;
    const current = () =>
      pages[id] === page &&
      page.sql === sql &&
      text(id) === sql &&
      !sessions.get(id).closing;
    const outcome = await sessions.run(id, countSql(page));
    if (!current() || !outcome) return;
    const resultId = outcome?.result?.resultId;
    let total = page.total;
    if (outcome?.status === "completed" && resultId) {
      try {
        const counted = readCount(await readCell(resultId));
        if (counted >= 0) total = counted;
      } catch {
        // The count is an extra, never the page: an unreadable one leaves the
        // lower bound the pager already had.
      }
    }
    if (
      !current() ||
      sessions.get(id).busy ||
      sessions.get(id).outcome !== outcome
    )
      return;
    page.total = total;
    await runPage(
      id,
      page.size,
      page.total < 0 ? page.offset : offset(page.total),
    );
  }

  /**
   * Run `act` on the page the tab in front is *showing*, which is stricter
   * than the page it holds: a tab whose text has been edited is paged by
   * nobody, so every verb below refuses it rather than trusting the view to
   * have hidden its buttons. The promise is returned rather than dropped, so
   * a caller can wait for the page to land.
   */
  function onActivePage(
    act: (id: string, page: PageState) => Promise<void>,
  ): Promise<void> {
    const page = activePage.value;
    const session = sessions.get(activeId.value);
    return page &&
      !session.busy &&
      !session.closing &&
      !ordering.has(activeId.value)
      ? act(activeId.value, page)
      : Promise.resolve();
  }

  async function stabilizeOrder() {
    const id = activeId.value;
    const page = activePage.value;
    const state = sessions.get(id);
    if (
      !page ||
      state.busy ||
      state.closing ||
      ordering.has(id) ||
      page.source.engine !== "postgresql"
    )
      return;
    const sql = page.sql;
    const token = Symbol();
    const current = () =>
      ordering.get(id) === token &&
      pages[id] === page &&
      page.sql === sql &&
      text(id) === sql &&
      !sessions.get(id).busy &&
      !sessions.get(id).closing;
    ordering.set(id, token);
    delete orderErrors[id];
    try {
      const key = await options.readRowKey?.(id, page.source);
      if (!current()) return;
      if (!key?.columns.length) {
        orderErrors[id] =
          "This table has no key that guarantees unique ordering across all selected rows.";
        return;
      }
      const order = rowKeyOrder(page.source, page.order, key.columns);
      await runPage(id, page.size, 0, { order });
      if (
        pages[id] === page &&
        page.order === order &&
        text(id) === page.sql &&
        sessions.get(id).outcome?.status === "completed" &&
        sessions.get(id).outcome?.result?.status === "completed"
      )
        page.verifiedOrder = order;
    } catch (error) {
      if (current())
        orderErrors[id] =
          error instanceof Error
            ? error.message
            : "Could not read the row key.";
    } finally {
      if (ordering.get(id) === token) ordering.delete(id);
    }
  }

  return {
    activePage,
    stabilizeOrder,
    orderBusy,
    orderError,
    restorePage: (id: string, page: PageState) => {
      pages[id] = page;
      delete displayedSql[id];
      unloaded.add(id);
    },
    loadPage: () =>
      onActivePage((id, page) =>
        runPage(id, page.size, page.offset, undefined, true),
      ),
    openTableRows,
    reloadPage: (id: string) => {
      const page = pages[id];
      return page ? runPage(id, page.size, page.offset) : Promise.resolve();
    },
    runQuery: (fullDocument = false, chosenOrigin?: ExecutionOrigin) =>
      execute(activeId.value, fullDocument, chosenOrigin),
    goToPage: (offset: number) =>
      onActivePage((id, page) => runPage(id, page.size, Math.max(0, offset))),
    // Resizing keeps the first row of the page in view where it can: the row a
    // user is looking at should not move because the page around it grew.
    resizePage: (size: number) =>
      onActivePage((id, page) =>
        runPage(id, size, alignOffset(page.offset, size)),
      ),
    /**
     * Sorting starts the relation over: the row that was on page three is not
     * on page three of a different order, so staying there would show rows the
     * user never asked to skip to. A click writes into the same `ORDER BY` the
     * box over the grid shows, so the two are one clause and not two.
     */
    sortPage: (column: string) =>
      onActivePage((id, page) =>
        runPage(id, page.size, 0, {
          order: orderText(
            page.source,
            nextSort(orderSort(page.order), column),
          ),
        }),
      ),
    /**
     * The `WHERE` and `ORDER BY` boxes over the grid, which is how DataGrip's
     * data editor is filtered and sorted. A clause the user changed starts the
     * relation over, because the rows it selects are not the rows the current
     * page holds; the same clause again is a reload of the page on screen, and
     * keeps it.
     */
    applyClauses: (draft: { filter: string; order: string }) =>
      onActivePage((id, page) => {
        const filter = clauseText("where", draft.filter),
          order = clauseText("order", draft.order);
        return runPage(
          id,
          page.size,
          page.filter === filter && page.order === order ? page.offset : 0,
          { filter, order },
        );
      }),
    filterPage: (typed: string) =>
      onActivePage((id, page) => {
        const filter = clauseText("where", typed);
        return runPage(
          id,
          page.size,
          filter === page.filter ? page.offset : 0,
          { filter },
        );
      }),
    orderPage: (typed: string) =>
      onActivePage((id, page) => {
        const order = clauseText("order", typed);
        return runPage(id, page.size, order === page.order ? page.offset : 0, {
          order,
        });
      }),
    // Pressing the last page before anything is counted means both, in order.
    countPage: (last: boolean) =>
      onActivePage((id, page) =>
        countRows(id, (total) =>
          last ? lastOffset(total, page.size) : page.offset,
        ),
      ),
    /** A closed tab pages through nothing; its relation goes with it. */
    closePage: (id: string) => {
      delete pages[id];
      delete displayedSql[id];
      unloaded.delete(id);
      delete orderErrors[id];
      ordering.delete(id);
    },
  };
}
