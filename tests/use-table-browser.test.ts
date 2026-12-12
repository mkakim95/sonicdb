import { describe, expect, it } from "vitest";
import { reactive, ref } from "vue";
import { databaseId, relationId } from "../src/metadata/tree";
import type { MetadataKind, MetadataNode, RowKey } from "../src/metadata/types";
import type { ConnectionProfile, Engine } from "../src/connections/types";
import type { QueryOutcome } from "../src/queries/sessions";
import { useTableBrowser } from "../src/queries/useTableBrowser";
import { restoreTablePage } from "../src/queries/tableTabSnapshot";

const node = (
  id: string,
  kind: MetadataKind = "table",
  name = "orders",
): MetadataNode => ({ id, kind, name, detail: "", expandable: true });

const profile = (
  engine: Engine = "postgresql",
  database = "postgres",
): ConnectionProfile => ({
  id: "p1",
  name: "Warehouse",
  engine,
  host: "db.example.test",
  port: engine === "postgresql" ? 5432 : 8123,
  database,
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  databases: [],
  hasPassword: true,
  readOnly: false,
  folder: "",
});

const orders = node(relationId("analytics", "public", "orders"));

/** What a `LIMIT`/`OFFSET` page of a relation of `total` rows comes back with.
 *  A statement with a `WHERE` is reading a smaller relation, which is how the
 *  filter is observed here rather than interpreted. */
function rowsFor(sql: string, total: number): number {
  const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 0);
  const offset = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
  return Math.max(0, Math.min(limit, total - offset));
}

/**
 * The pager over a relation of a known size — 1,203 rows, so the third page of
 * 500 is short — with an editor, a workspace and a session store that do only
 * what the pager asks of them. Every submission lands in `submitted`, in
 * order, and that list is what the pager's decisions are read from.
 */
function browser(
  options: {
    onRelationOpened?: () => void;
    rows?: number;
    filtered?: number;
    failing?: RegExp;
    defaultPageSize?: () => number;
    refuseCounts?: boolean;
    firstCell?: string;
    readRowKey?: (
      id: string,
      source: import("../src/metadata/tableData").TableSource,
    ) => Promise<RowKey | null>;
  } = {},
) {
  const total = options.rows ?? 1203;
  /** How many rows a filtered statement selects, whatever the filter says. */
  const filtered = options.filtered ?? 42;
  const relation = (sql: string) => (/\bWHERE\b/.test(sql) ? filtered : total);
  const activeId = ref("");
  // Reactive, because the real editor's text is: the pager stops drawing as
  // soon as the tab no longer holds the statement it wrote.
  const tabs = reactive<Record<string, { title: string; text: string }>>({});
  const outcomes: Record<string, QueryOutcome | null> = {};
  const bound: Record<string, { profileId: string; database: string }> = {};
  const counts: Record<string, number> = {};
  const submitted: string[] = [];
  const readContexts: unknown[] = [];
  let tabCount = 0;
  let resultCount = 0;

  function submit(id: string, sql: string) {
    submitted.push(sql);
    if (options.failing?.test(sql)) {
      outcomes[id] = { status: "failed" } as QueryOutcome;
      return;
    }
    const resultId = `result-${++resultCount}`;
    const counting = /count\(\*\)/.test(sql);
    if (counting) counts[resultId] = relation(sql);
    outcomes[id] = {
      status: "completed",
      result: {
        status: "completed",
        resultId,
        sets: [{ rowCount: counting ? 1 : rowsFor(sql, relation(sql)) }],
      },
    } as QueryOutcome;
  }

  const pager = useTableBrowser({
    onRelationOpened: options.onRelationOpened,
    activeId,
    text: (id) => tabs[id]?.text,
    sessions: {
      select: (id, profileId, database = "") => {
        bound[id] = { profileId, database };
      },
      run: async (id, sql) => {
        if (options.refuseCounts && /count\(\*\)/.test(sql)) return undefined;
        submit(id, sql);
        return outcomes[id] ?? undefined;
      },
      get: (id) => ({ outcome: outcomes[id] ?? null }),
    },
    openTab: (sql, title) => {
      const id = `tab-${++tabCount}`;
      tabs[id] = { title, text: sql };
      activeId.value = id;
      return id;
    },
    setText: (id, sql) => {
      tabs[id].text = sql;
    },
    runQuery: async (id, _fullDocument, context) => {
      const sql = tabs[id].text;
      readContexts.push(context);
      submit(id, sql);
      return { sql, outcome: outcomes[id] };
    },
    readCell: async (resultId) =>
      resultId in counts ? String(counts[resultId]) : options.firstCell,
    defaultPageSize: options.defaultPageSize,
    readRowKey: options.readRowKey,
  });

  return {
    ...pager,
    activeId,
    tabs,
    bound,
    submitted,
    readContexts,
    /** The statement the tab in front is holding, pager-written or not. */
    text: () => tabs[activeId.value].text,
    type: (sql: string) => {
      tabs[activeId.value].text = sql;
    },
  };
}

describe("opening a relation from the tree", () => {
  it("reads keys only on demand and appends them to visible ordering", async () => {
    const calls: string[] = [];
    const pager = browser({
      readRowKey: async (id) => {
        calls.push(id);
        return { kind: "primary", name: "pk", columns: ["id"] };
      },
    });
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(calls).toEqual([]);
    await pager.orderPage("status DESC");
    await pager.stabilizeOrder();
    expect(calls).toEqual([pager.activeId.value]);
    expect(pager.text()).toContain('ORDER BY status DESC, "id" ASC LIMIT 500');
    expect(pager.activePage.value?.verifiedOrder).toBe('status DESC, "id" ASC');
    await pager.orderPage("status ASC");
    expect(pager.activePage.value?.verifiedOrder).toBeUndefined();
  });
  it("reports a missing row key without changing SQL", async () => {
    const pager = browser({ readRowKey: async () => null });
    await pager.openTableRows({ profile: profile(), node: orders });
    const sql = pager.text();
    await pager.stabilizeOrder();
    expect(pager.text()).toBe(sql);
    expect(pager.orderError.value).toMatch(/no.*key/i);
  });
  it("ignores a late row-key response after editing the SQL", async () => {
    let resolve!: (key: RowKey) => void;
    const pager = browser({
      readRowKey: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    await pager.openTableRows({ profile: profile(), node: orders });
    const ordering = pager.stabilizeOrder();
    pager.type("SELECT 42");
    resolve({ kind: "primary", name: "pk", columns: ["id"] });
    await ordering;
    expect(pager.text()).toBe("SELECT 42");
  });
  it("keeps other tabs usable while one tab reads its row key", async () => {
    let resolve!: (key: RowKey) => void;
    const pager = browser({
      readRowKey: () => new Promise((done) => (resolve = done)),
    });
    await pager.openTableRows({ profile: profile(), node: orders });
    const first = pager.activeId.value;
    const pending = pager.stabilizeOrder();
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.orderBusy.value).toBe(false);
    await pager.goToPage(500);
    expect(pager.activePage.value?.offset).toBe(500);
    await pager.filterPage("id > 10");
    expect(pager.activePage.value?.filter).toBe("id > 10");
    resolve({ kind: "primary", name: "pk", columns: ["id"] });
    await pending;
    expect(pager.activePage.value?.verifiedOrder).toBeUndefined();
    pager.activeId.value = first;
    expect(pager.activePage.value?.verifiedOrder).toBe('"id" ASC');
  });
  it("tracks simultaneous key reads independently across tabs", async () => {
    const pendingKeys = new Map<string, (key: RowKey) => void>();
    const pager = browser({
      readRowKey: (id) =>
        new Promise((resolve) => pendingKeys.set(id, resolve)),
    });
    await pager.openTableRows({ profile: profile(), node: orders });
    const first = pager.activeId.value;
    const firstRead = pager.stabilizeOrder();
    await pager.openTableRows({ profile: profile(), node: orders });
    const second = pager.activeId.value;
    const secondRead = pager.stabilizeOrder();
    expect(pager.orderBusy.value).toBe(true);
    pendingKeys.get(first)!({ kind: "primary", name: "pk", columns: ["id"] });
    await firstRead;
    expect(pager.orderBusy.value).toBe(true);
    await pager.goToPage(500);
    expect(pager.activePage.value?.offset).toBe(0);
    pendingKeys.get(second)!({ kind: "primary", name: "pk", columns: ["id"] });
    await secondRead;
    expect(pager.orderBusy.value).toBe(false);
    expect(pager.activePage.value?.verifiedOrder).toBe('"id" ASC');
  });
  it("restores a page without reading and loads its saved parameters only on demand", async () => {
    const pager = browser();
    const sql =
      'SELECT * FROM "public"."orders" WHERE status = \'paid\' ORDER BY id DESC LIMIT 100 OFFSET 200';
    const page = restoreTablePage(
      {
        engine: "postgresql",
        nodeId: orders.id,
        sql,
        size: 100,
        offset: 200,
        filter: "status = 'paid'",
        order: "id DESC",
      },
      sql,
      { profileId: "p1", database: "analytics", targetKey: "route" },
    )!;
    pager.tabs["sql-9"] = { title: "orders", text: sql };
    pager.activeId.value = "sql-9";
    pager.restorePage("sql-9", page);
    expect(pager.submitted).toEqual([]);
    expect(pager.activePage.value).toMatchObject({
      rows: -1,
      total: -1,
      complete: false,
      offset: 200,
    });
    await pager.resizePage(500);
    expect(pager.submitted).toEqual([]);
    await pager.loadPage();
    expect(pager.submitted).toEqual([
      'SELECT * FROM "public"."orders" WHERE status = \'paid\' ORDER BY id DESC LIMIT 500',
    ]);
  });
  it("ordinary Run of a restored page enables subsequent pager reads", async () => {
    const pager = browser();
    const sql = 'SELECT * FROM "public"."orders" LIMIT 100';
    const page = restoreTablePage(
      {
        engine: "postgresql",
        nodeId: orders.id,
        sql,
        size: 100,
        offset: 0,
        filter: "",
        order: "",
      },
      sql,
      { profileId: "p1", database: "analytics", targetKey: "route" },
    )!;
    pager.tabs["sql-9"] = { title: "orders", text: sql };
    pager.activeId.value = "sql-9";
    pager.restorePage("sql-9", page);
    await pager.runQuery();
    await pager.goToPage(100);
    expect(pager.submitted).toEqual([
      sql,
      'SELECT * FROM "public"."orders" LIMIT 100 OFFSET 100',
    ]);
  });
  it("keeps an empty restored offset visible and lets the user return to the first page", async () => {
    const pager = browser({ rows: 3 });
    const sql = 'SELECT * FROM "public"."orders" LIMIT 100 OFFSET 200';
    const page = restoreTablePage(
      {
        engine: "postgresql",
        nodeId: orders.id,
        sql,
        size: 100,
        offset: 200,
        filter: "",
        order: "",
      },
      sql,
      { profileId: "p1", database: "analytics", targetKey: "route" },
    )!;
    pager.tabs["sql-9"] = { title: "orders", text: sql };
    pager.activeId.value = "sql-9";
    pager.restorePage("sql-9", page);
    await pager.loadPage();
    expect(pager.activePage.value).toMatchObject({ rows: 0, offset: 200, sql });
    await pager.goToPage(0);
    expect(pager.submitted).toEqual([
      sql,
      'SELECT * FROM "public"."orders" LIMIT 100',
    ]);
  });
  it("sends an explicit versioned read context only for a PostgreSQL page", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.readContexts[0]).toEqual({
      nodeId: orders.id,
      filter: "",
      order: "",
      size: 500,
      offset: 0,
    });
  });
  it("opens a target with its filter in the first page statement", async () => {
    const pager = browser();
    await pager.openTableRows(
      { profile: profile(), node: orders },
      `"id" = E'42'`,
    );
    expect(pager.submitted[0]).toBe(
      `SELECT * FROM "public"."orders" WHERE "id" = E'42' LIMIT 500`,
    );
    expect(pager.activePage.value?.filter).toBe(`"id" = E'42'`);
  });
  it("opens a tab named after the object, bound to its database, and reads the first page", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });

    expect(pager.tabs[pager.activeId.value].title).toBe("public.orders");
    expect(pager.text()).toBe(`SELECT * FROM "public"."orders" LIMIT 500`);
    expect(pager.submitted).toEqual([pager.text()]);
    // The tree browses a whole server, so the tab connects where the object
    // lives rather than where the profile happens to.
    expect(pager.bound[pager.activeId.value]).toEqual({
      profileId: "p1",
      database: "analytics",
    });
    expect(pager.activePage.value).toMatchObject({
      offset: 0,
      size: 500,
      rows: 500,
      total: -1,
    });
  });

  it("asks for no second database when the object is in the profile's own", async () => {
    const pager = browser();
    await pager.openTableRows({
      profile: profile("postgresql", "analytics"),
      node: orders,
    });
    expect(pager.bound[pager.activeId.value].database).toBe("");
  });

  it("opens nothing for a node that is not a relation", async () => {
    const pager = browser();
    await pager.openTableRows({
      profile: profile(),
      node: node(databaseId("analytics"), "database", "analytics"),
    });
    expect(pager.submitted).toEqual([]);
    expect(pager.activeId.value).toBe("");
  });

  // The pager owns the statement it wrote and nothing else. Text typed over it
  // is the user's, and the tab goes back to being an ordinary SQL tab.
  it("stops drawing the pager once the statement has been edited", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.activePage.value).not.toBeNull();
    pager.type("SELECT 1");
    expect(pager.activePage.value).toBeNull();
    await pager.goToPage(500);
    expect(pager.submitted).toHaveLength(1);
    expect(pager.text()).toBe("SELECT 1");
  });

  it("forgets the relation a closed tab was paging through", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    pager.closePage(pager.activeId.value);
    expect(pager.activePage.value).toBeNull();
    await pager.goToPage(500);
    expect(pager.submitted).toHaveLength(1);
  });
});

describe("paging", () => {
  it("writes the offset into the statement the tab shows, and never below zero", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.goToPage(500);
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    );
    await pager.goToPage(-200);
    expect(pager.text()).toBe(`SELECT * FROM "public"."orders" LIMIT 500`);
    expect(pager.activePage.value?.offset).toBe(0);
  });

  // A short page is the end of the relation: an exact count the pager got for
  // free, and one that has to survive going back to the first page.
  it("learns the exact total from a short page and keeps it", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.activePage.value?.total).toBe(-1);
    await pager.goToPage(1000);
    expect(pager.activePage.value).toMatchObject({ rows: 203, total: 1203 });
    await pager.goToPage(0);
    expect(pager.activePage.value).toMatchObject({ rows: 500, total: 1203 });
  });

  it("keeps the offset on a page boundary when the size changes under it", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.goToPage(1000);
    await pager.resizePage(100);
    expect(pager.activePage.value).toMatchObject({ size: 100, offset: 1000 });
    await pager.resizePage(1000);
    expect(pager.activePage.value).toMatchObject({ size: 1000, offset: 1000 });
    await pager.resizePage(5000);
    expect(pager.activePage.value).toMatchObject({ size: 5000, offset: 0 });
  });

  it("starts the relation over on every step of a column's sort cycle", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.goToPage(500);
    await pager.sortPage("placed at");
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" ORDER BY "placed at" ASC LIMIT 500`,
    );
    expect(pager.activePage.value?.offset).toBe(0);
    await pager.sortPage("placed at");
    expect(pager.text()).toContain(`ORDER BY "placed at" DESC`);
    await pager.sortPage("placed at");
    expect(pager.text()).toBe(`SELECT * FROM "public"."orders" LIMIT 500`);
    expect(pager.activePage.value?.order).toBe("");
  });

  // The box over the grid and the arrows in the header are one clause, so a
  // click continues the cycle from whatever the box already holds.
  it("cycles a hand-written order from the column it already names", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.orderPage("placed_at");
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" ORDER BY placed_at LIMIT 500`,
    );
    await pager.sortPage("placed_at");
    expect(pager.activePage.value?.order).toBe(`"placed_at" DESC`);
    // An order no single arrow could describe is in effect all the same.
    await pager.orderPage("ORDER BY placed_at desc, id");
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" ORDER BY placed_at desc, id LIMIT 500`,
    );
  });

  /**
   * A filter is the relation the pager is paging: the rows it selects are not
   * the rows the current page holds, so the page starts over, and a count
   * taken without it is given up rather than shown against a smaller table.
   */
  it("filters the relation from the first page and counts what the filter selects", async () => {
    const pager = browser({ rows: 1203, filtered: 42 });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.countPage(false);
    expect(pager.activePage.value?.total).toBe(1203);
    await pager.goToPage(1000);
    await pager.filterPage("WHERE status = 'paid'");
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" WHERE status = 'paid' LIMIT 500`,
    );
    expect(pager.activePage.value).toMatchObject({
      offset: 0,
      filter: "status = 'paid'",
      rows: 42,
      // A short page is the end of the filtered relation, so the count it
      // hands back for free is about the filter too.
      total: 42,
    });
    await pager.countPage(false);
    expect(pager.submitted.at(-2)).toBe(
      `SELECT count(*) FROM "public"."orders" WHERE status = 'paid'`,
    );
    expect(pager.activePage.value?.total).toBe(42);
    // Emptying the box is the whole relation again.
    await pager.filterPage("   ");
    expect(pager.text()).toBe(`SELECT * FROM "public"."orders" LIMIT 500`);
    expect(pager.activePage.value).toMatchObject({ filter: "", rows: 500 });
  });

  // Enter on a clause that is already in effect is a reload, and a reload
  // stays on the page the user is reading.
  it("keeps the page when the clause submitted is the one already running", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.filterPage("id > 0");
    await pager.goToPage(500);
    const before = pager.submitted.length;
    await pager.filterPage("id > 0");
    expect(pager.activePage.value?.offset).toBe(500);
    expect(pager.submitted.length).toBe(before + 1);
    await pager.orderPage("");
    expect(pager.activePage.value?.offset).toBe(500);
  });

  // A relation is not longer or shorter for being read in another order.
  it("keeps a count already paid for when only the order changes", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.countPage(false);
    expect(pager.activePage.value?.total).toBe(1203);
    await pager.orderPage("id desc");
    expect(pager.activePage.value).toMatchObject({
      offset: 0,
      order: "id desc",
      total: 1203,
    });
  });

  // The pager refuses every verb on a tab whose text the user has edited,
  // because it can no longer claim to know what is on screen.
  it("filters and orders nothing once the statement has been edited", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    pager.type("SELECT 1");
    await pager.filterPage("id > 0");
    await pager.orderPage("id");
    expect(pager.text()).toBe("SELECT 1");
    expect(pager.activePage.value).toBeNull();
  });

  /**
   * A filter the server refuses is a filter the user has to correct, so it
   * stays in the clause it was typed into and in the statement the tab shows.
   * Nothing is known about the rows, because none were read.
   */
  it("keeps a refused filter where it can be corrected", async () => {
    const pager = browser({ failing: /stats/ });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.filterPage("stats = 'paid'");
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" WHERE stats = 'paid' LIMIT 500`,
    );
    expect(pager.activePage.value).toMatchObject({
      filter: "stats = 'paid'",
      rows: -1,
      total: -1,
    });
    await pager.filterPage("status = 'paid'");
    expect(pager.activePage.value).toMatchObject({
      filter: "status = 'paid'",
      rows: 42,
    });
  });

  // Nothing was read, so nothing is known: a failure must not read as a
  // relation that has just run out of rows.
  it("leaves the pager where it was when a page fails", async () => {
    const pager = browser({ failing: /OFFSET 500/ });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.goToPage(500);
    expect(pager.activePage.value).toMatchObject({
      offset: 500,
      rows: 500,
      total: -1,
    });
  });
});

describe("counting", () => {
  it("does not use a previous row as the count when preflight refuses the count query", async () => {
    const pager = browser({ refuseCounts: true, firstCell: "7" });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.countPage(true);
    expect(pager.activePage.value?.total).toBe(-1);
    expect(pager.activePage.value?.offset).toBe(0);
  });
  it("counts, then draws the last page", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.countPage(true);
    expect(pager.submitted).toEqual([
      `SELECT * FROM "public"."orders" LIMIT 500`,
      `SELECT count(*) FROM "public"."orders"`,
      `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
    ]);
    expect(pager.activePage.value).toMatchObject({
      total: 1203,
      offset: 1000,
      rows: 203,
    });
  });

  it("stays on the page it is counting when the last page was not asked for", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.goToPage(500);
    await pager.countPage(false);
    expect(pager.activePage.value).toMatchObject({ total: 1203, offset: 500 });
    expect(pager.text()).toBe(
      `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    );
  });

  // The count is an extra: it can fail or come back unreadable, and the page
  // on screen has to survive that untouched.
  it("keeps the lower bound and redraws the page when the count fails", async () => {
    const pager = browser({ failing: /count/ });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.countPage(true);
    expect(pager.activePage.value).toMatchObject({
      total: -1,
      offset: 0,
      rows: 500,
    });
    // The count replaced the tab's result, so the page is drawn again.
    expect(pager.submitted).toHaveLength(3);
    expect(pager.text()).toBe(`SELECT * FROM "public"."orders" LIMIT 500`);
  });
});

describe("engines", () => {
  it("quotes and connects the way the engine needs", async () => {
    const pager = browser();
    await pager.openTableRows({
      profile: profile("clickhouse", "default"),
      node: node(relationId(null, "logs", "events"), "table", "events"),
    });
    expect(pager.text()).toBe("SELECT * FROM `logs`.`events` LIMIT 500");
    // ClickHouse reaches its whole server on one connection.
    expect(pager.bound[pager.activeId.value].database).toBe("");
  });
});

describe("the default page size of new Open Data tabs", () => {
  it("reads the current setting each time a tab opens, and leaves open tabs alone", async () => {
    const setting = ref(500);
    const pager = browser({ defaultPageSize: () => setting.value });
    await pager.openTableRows({ profile: profile(), node: orders });
    const first = pager.activeId.value;
    expect(pager.activePage.value?.size).toBe(500);

    setting.value = 1000;
    // A setting on its own sends nothing and moves nothing.
    expect(pager.submitted).toEqual([
      'SELECT * FROM "public"."orders" LIMIT 500',
    ]);
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.activePage.value?.size).toBe(1000);
    expect(pager.text()).toBe('SELECT * FROM "public"."orders" LIMIT 1000');

    setting.value = 100;
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.activePage.value?.size).toBe(100);

    pager.activeId.value = first;
    expect(pager.activePage.value?.size).toBe(500);
    expect(pager.text()).toBe('SELECT * FROM "public"."orders" LIMIT 500');
  });

  it("applies to a related row opened in a tab of its own", async () => {
    const pager = browser({ defaultPageSize: () => 5000 });
    await pager.openTableRows(
      { profile: profile(), node: orders },
      `"id" = 42`,
    );
    expect(pager.activePage.value).toMatchObject({
      size: 5000,
      filter: `"id" = 42`,
    });
    expect(pager.submitted).toEqual([
      'SELECT * FROM "public"."orders" WHERE "id" = 42 LIMIT 5000',
    ]);
  });

  it("does not stop the pager of a tab from choosing its own size", async () => {
    const pager = browser({ defaultPageSize: () => 1000 });
    await pager.openTableRows({ profile: profile(), node: orders });
    await pager.resizePage(100);
    expect(pager.activePage.value?.size).toBe(100);
    await pager.goToPage(100);
    expect(pager.submitted.at(-1)).toBe(
      'SELECT * FROM "public"."orders" LIMIT 100 OFFSET 100',
    );
  });

  it("never rewrites a restored page", async () => {
    const pager = browser({ defaultPageSize: () => 1000 });
    const sql =
      'SELECT * FROM "public"."orders" WHERE status = \'paid\' LIMIT 100 OFFSET 200';
    const page = restoreTablePage(
      {
        engine: "postgresql",
        nodeId: orders.id,
        sql,
        size: 100,
        offset: 200,
        filter: "status = 'paid'",
        order: "",
      },
      sql,
      { profileId: "p1", database: "analytics", targetKey: "route" },
    )!;
    pager.tabs["sql-9"] = { title: "orders", text: sql };
    pager.activeId.value = "sql-9";
    pager.restorePage("sql-9", page);
    expect(pager.activePage.value).toMatchObject({
      size: 100,
      offset: 200,
      filter: "status = 'paid'",
      sql,
    });
    await pager.loadPage();
    expect(pager.submitted).toEqual([sql]);
    expect(pager.text()).toBe(sql);
  });

  it("falls back to the pager's own default when no setting is given", async () => {
    const pager = browser();
    await pager.openTableRows({ profile: profile(), node: orders });
    expect(pager.activePage.value?.size).toBe(500);
  });
});

import { tableView } from "../src/queries/tableViewState";
it("records ten distinct successful filters and keeps a cleared draft reversible", async () => {
  const b = browser({ failing: /bad/ });
  await b.openTableRows({ profile: profile(), node: orders });
  const page = b.activePage.value!,
    view = tableView(page);
  view.draft.filter = "pending";
  await b.filterPage("");
  expect(view.undo).toEqual(["pending"]);
  expect(view.draft.filter).toBe("");
  for (let i = 0; i < 12; i++) await b.filterPage("id=" + i);
  await b.filterPage("id=5");
  await b.filterPage("bad");
  expect(view.recent).toHaveLength(10);
  expect(view.undo).toHaveLength(10);
  expect(view.recent[0]).toBe("id=5");
  expect(new Set(view.recent).size).toBe(10);
  expect(view.draft.filter).toBe("bad");
});

it("records only current successful opens, never stale reads, failures or page changes", async () => {
  let count = 0;
  const onRelationOpened = () => {
    count++;
  };
  const b = browser({ onRelationOpened });
  const request = { profile: profile(), node: orders };
  const stale = b.openTableRows(request);
  b.type("SELECT 1");
  await stale;
  await browser({ failing: /SELECT/, onRelationOpened }).openTableRows(request);
  expect(count).toBe(0);
  await b.openTableRows(request);
  await b.goToPage(500);
  expect(count).toBe(1);
});

it("keeps an unapplied draft editable when Clear cannot reload the page", async () => {
  const b = browser({ failing: /orders" LIMIT 500$/ });
  await b.openTableRows({ profile: profile(), node: orders }, "id=1");
  const view = tableView(b.activePage.value!);
  view.draft.filter = "id=2";
  await b.filterPage("");
  expect(view.draft.filter).toBe("id=2");
  expect(view.recent).toEqual([]);
  expect(view.undo).toEqual([]);
});
