import { computed, reactive, type Ref } from "vue";
import type { ConnectionProfile } from "../connections/types";
import type { MetadataNode } from "../metadata/types";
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
  totalAfterPage,
  type PageState,
} from "./paging";
import { resultApi } from "./results";
import type { QueryOutcome } from "./sessions";

/**
 * What the pager needs of the session store, and no more: it binds the tab it
 * opens, submits a count of its own, and reads back what a submission
 * returned. Narrow on purpose, so the pager can be driven without one.
 */
export interface TableBrowserSessions {
  select(id: string, profileId: string, database?: string): void;
  run(id: string, sql: string): Promise<void>;
  get(id: string): { outcome: QueryOutcome | null };
}

export interface TableBrowserOptions {
  activeId: Ref<string>;
  /** The text the tab in front holds right now, the user's edits included. */
  activeText: () => string;
  sessions: TableBrowserSessions;
  /** Open a tab on a statement and return the id it was given. */
  openTab: (sql: string, title: string) => string;
  /** Write the pager's statement into the tab it belongs to. */
  setText: (sql: string) => void;
  /** Submit what that tab holds — the same path the Run button takes. */
  runQuery: () => Promise<void>;
  /** The first cell of a result, which is how `count(*)` becomes a number. */
  readCell?: (resultId: string) => Promise<string | undefined>;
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
 * Every verb acts on the tab in front, because the pager only ever draws for
 * that one: `runPage` writes into the active editor and submits it.
 */
export function useTableBrowser(options: TableBrowserOptions) {
  const { activeId, activeText, sessions, openTab, setText, runQuery } =
    options;
  const readCell = options.readCell ?? firstCell;
  /**
   * The relation each tab opened from the tree is paging through. A tab the
   * user opened themselves has no entry and never gets one: the pager owns
   * the statement it writes, and nothing may rewrite SQL somebody typed.
   */
  const pages = reactive<Record<string, PageState>>({});
  /**
   * The pager is drawn only while the tab still holds the statement the pager
   * wrote. Editing that text makes the tab an ordinary SQL tab, because the
   * pager can no longer claim to know what is on screen.
   */
  const activePage = computed(() => {
    const page = pages[activeId.value];
    return page && page.sql === activeText() ? page : null;
  });

  /**
   * Double-clicking a table or view opens its rows in a tab of its own, named
   * after the object, the way DataGrip's data editor does. The statement is
   * the tab's text rather than something hidden: the page is a `LIMIT` and an
   * `OFFSET` a user can read, change and run again. The tree browses a whole
   * server, so the tab binds to the database the object actually lives in
   * rather than to wherever the profile happens to connect.
   */
  function openTableRows(request: {
    profile: ConnectionProfile;
    node: MetadataNode;
  }): Promise<void> {
    const source = tableSource(request.profile, request.node);
    if (!source) return Promise.resolve();
    const page = newPage(source);
    const id = openTab(page.sql, source.title);
    pages[id] = page;
    sessions.select(id, request.profile.id, source.database);
    return runPage(id, page.size, 0);
  }

  /** Write a page's statement into the tab, run it, and record what came back. */
  async function runPage(
    id: string,
    size: number,
    offset: number,
    clauses?: { filter?: string; order?: string },
  ) {
    const page = pages[id];
    if (!page) return;
    page.size = size;
    page.offset = offset;
    // A filter changes which rows exist, so a count taken without it is a
    // number about another relation and is given up rather than shown.
    if (clauses?.filter !== undefined && clauses.filter !== page.filter) {
      page.filter = clauses.filter;
      page.total = -1;
      page.rows = -1;
    }
    if (clauses?.order !== undefined) page.order = clauses.order;
    page.sql = pageSql(page);
    setText(page.sql);
    await runQuery();
    if (pages[id] !== page) return;
    // A failed page leaves the pager where it was rather than claiming zero
    // rows: nothing was read, so nothing is known.
    const outcome = sessions.get(id).outcome;
    if (outcome?.status === "failed") return;
    const rows = outcome?.result?.sets?.[0]?.rowCount ?? 0;
    // A sort changes nothing about how many rows there are, so a count already
    // paid for survives it; only a short page can teach a new one.
    page.total = totalAfterPage(page, rows);
    page.rows = rows;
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
    await sessions.run(id, countSql(page));
    if (pages[id] !== page) return;
    const outcome = sessions.get(id).outcome;
    const resultId = outcome?.result?.resultId;
    if (outcome?.status !== "failed" && resultId) {
      try {
        page.total = readCount(await readCell(resultId));
      } catch {
        // The count is an extra, never the page: an unreadable one leaves the
        // lower bound the pager already had.
      }
    }
    if (pages[id] !== page) return;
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
    return page ? act(activeId.value, page) : Promise.resolve();
  }

  return {
    activePage,
    openTableRows,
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
    },
  };
}
