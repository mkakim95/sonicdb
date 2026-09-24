import { expect, test, type Page } from "@playwright/test";

/**
 * A query console opened from the tree: bound to the database it was opened
 * on, switchable to another database of the same server, and completing the
 * tables and views of whichever database it is in.
 */
const profile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
  targetKey: "route-1",
};

async function native(page: Page) {
  await page.addInitScript((only) => {
    const unit = String.fromCharCode(0x1f);
    const state = {
      /** `database|sql` for every submission, empty for the profile's own. */
      executed: [] as string[],
      closed: [] as string[],
      children: [] as (string | null)[],
    };
    /** A session left in a transaction by `BEGIN`, until it is closed. */
    const open = new Set<string>();
    Object.assign(window, {
      __consoleTest: state,
      isTauri: true,
      __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
    });
    const id = (...parts: string[]) => parts.join(unit);
    const node = (nodeId: string, kind: string, name: string) => ({
      id: nodeId,
      kind,
      name,
      detail: "",
      expandable: kind !== "column",
    });
    const listings: Record<string, unknown[]> = {
      "": [
        node(id("d", "analytics"), "database", "analytics"),
        node(id("d", "reporting"), "database", "reporting"),
      ],
      [id("d", "analytics")]: [
        node(id("n", "analytics", "public"), "namespace", "public"),
      ],
      [id("n", "analytics", "public")]: [
        node(id("t", "analytics", "public", "orders"), "table", "orders"),
        node(
          id("t", "analytics", "public", "order_totals"),
          "view",
          "order_totals",
        ),
      ],
      [id("d", "reporting")]: [
        node(id("n", "reporting", "marts"), "namespace", "marts"),
      ],
      [id("n", "reporting", "marts")]: [
        node(id("t", "reporting", "marts", "revenue"), "table", "revenue"),
      ],
    };
    let handler = 0;
    Object.assign(window.__TAURI_INTERNALS__ as object, {
      transformCallback: () => ++handler,
      invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === "plugin:event|listen") return args.handler;
        if (command === "plugin:event|unlisten") return null;
        if (command === "list_connections") return [only];
        if (command === "metadata_children") {
          const parent = (args.parentId as string | null) ?? null;
          state.children.push(parent);
          return {
            nodes: listings[parent ?? ""] ?? [],
            truncated: false,
            source: "server",
            loadedAtMs: Date.now(),
            warning: null,
          };
        }
        if (command === "metadata_search")
          return { hits: [], truncated: false, scope: [] };
        if (command === "close_session") {
          state.closed.push(String(args.tabId));
          open.delete(String(args.tabId));
          return null;
        }
        if (command === "execute_query") {
          const sql = String(args.sql ?? "");
          const tab = String(args.tabId);
          state.executed.push(`${args.database ?? ""}|${sql}`);
          if (/^\s*BEGIN/i.test(sql)) open.add(tab);
          return {
            queryId: args.queryId,
            status: "completed",
            elapsedMs: 1,
            rowsSeen: "0",
            message: "Done",
            session: {
              profileId: only.id,
              engine: "postgresql",
              activity: "idle",
              transaction: open.has(tab) ? "active" : "none",
              affinity: "clean",
              connected: true,
              queryId: null,
              transactionStartedAt: open.has(tab) ? Date.now() : null,
              capabilities: ["sessionState", "manualTransactions"],
            },
            result: {
              resultId: String(args.queryId),
              status: "completed",
              sets: [],
              rowsRetained: 0,
              retainedBytes: 0,
              limitReason: null,
            },
            messages: [],
            messagesTruncated: false,
          };
        }
        return null;
      },
    });
  }, profile);
  await page.goto("/");
}

const tree = (page: Page) =>
  page.getByRole("tree", { name: "Connections and objects" });
const executed = (page: Page) =>
  page.evaluate(() => (window as any).__consoleTest.executed as string[]);
const closed = (page: Page) =>
  page.evaluate(() => (window as any).__consoleTest.closed as string[]);
const children = (page: Page) =>
  page.evaluate(
    () => (window as any).__consoleTest.children as (string | null)[],
  );
const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });

/** Open the connection, then right-click one of its databases. */
async function consoleOn(page: Page, database: string) {
  await tree(page)
    .getByRole("treeitem", { name: /Warehouse/ })
    .click();
  await tree(page)
    .getByRole("treeitem", { name: database, exact: true })
    .click({ button: "right" });
  const menu = page.getByRole("menu", { name: `Database ${database}` });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "New Query Console" }).click();
  // Named for where it runs: the database, unless it is the connection's own.
  await expect(
    page.getByRole("tab", {
      name:
        database === profile.database
          ? `${profile.name} — console`
          : `${database} — console`,
    }),
  ).toHaveAttribute("aria-selected", "true");
}

/** The database menu is read from the server when it opens, not before. */
async function chooseDatabase(page: Page, name: string) {
  await page.getByRole("button", { name: "Query database" }).click();
  await page
    .getByRole("menu", { name: "Databases" })
    .getByRole("menuitem", { name })
    .click();
}

async function run(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(sql);
  // The completion popup would take the Escape; closing it keeps the text.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run query" }).click();
}

test("right-clicking a database opens a console bound to it", async ({
  page,
}) => {
  await native(page);
  await consoleOn(page, "reporting");

  await expect(page.getByLabel("Query connection")).toHaveValue(profile.id);
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  // Nothing connects until a statement runs, and nothing is read from the
  // catalog beyond what the tree itself opened.
  expect(await executed(page)).toEqual([]);
  expect(await children(page)).toEqual([null]);

  await run(page, "SELECT 1");
  await expect.poll(() => executed(page)).toEqual(["reporting|SELECT 1"]);
});

test("right-clicking a connection opens a console on its own database", async ({
  page,
}) => {
  await native(page);
  await tree(page)
    .getByRole("treeitem", { name: /Warehouse/ })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "Connection Warehouse" })
    .getByRole("menuitem", { name: "New Query Console" })
    .click();
  await expect(
    page.getByRole("tab", { name: "Warehouse — console" }),
  ).toHaveAttribute("aria-selected", "true");

  await expect(page.getByLabel("Query database")).toHaveText(/analytics/);
  await run(page, "SELECT 1");
  // The profile's own database travels as none named, as every other tab's.
  await expect.poll(() => executed(page)).toEqual(["|SELECT 1"]);
});

test("the console switches database while it is connected", async ({
  page,
}) => {
  await native(page);
  await consoleOn(page, "analytics");
  await run(page, "SELECT 1");
  await expect.poll(() => executed(page)).toEqual(["|SELECT 1"]);

  const database = page.getByLabel("Query database");
  await expect(database).toBeEnabled();
  await chooseDatabase(page, "reporting");
  // A session cannot leave its database, so the tab reconnects there.
  await expect.poll(() => closed(page)).toHaveLength(1);
  await expect(database).toHaveText(/reporting/);

  await run(page, "SELECT 2");
  await expect
    .poll(() => executed(page))
    .toEqual(["|SELECT 1", "reporting|SELECT 2"]);

  // And back: the profile's own database is named by naming none.
  await chooseDatabase(page, "analytics");
  await run(page, "SELECT 3");
  await expect
    .poll(() => executed(page))
    .toEqual(["|SELECT 1", "reporting|SELECT 2", "|SELECT 3"]);
});

test("switching database asks first when it would roll a transaction back", async ({
  page,
}) => {
  await native(page);
  await consoleOn(page, "analytics");
  await run(page, "BEGIN");
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");

  const database = page.getByLabel("Query database");
  await chooseDatabase(page, "reporting");
  const dialog = page.getByRole("dialog", { name: "Switch to reporting?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Stay in analytics" }).click();
  await expect(database).toHaveText(/analytics/);
  expect(await closed(page)).toEqual([]);

  await chooseDatabase(page, "reporting");
  await dialog.getByRole("button", { name: "Roll back and switch" }).click();
  await expect(database).toHaveText(/reporting/);
  await expect.poll(() => closed(page)).toHaveLength(1);
});

test("typing completes the tables and views of the console's database", async ({
  page,
}) => {
  await native(page);
  await consoleOn(page, "analytics");
  expect(await children(page)).toEqual([null]);

  await editor(page).click();
  await page.keyboard.type("SELECT * FROM ord");
  const hints = page.getByRole("listbox");
  await expect(hints.getByRole("option", { name: /^orders/ })).toBeVisible();
  await expect(
    hints.getByRole("option", { name: /^order_totals/ }),
  ).toBeVisible();
  await expect(hints).toContainText("view");
  await hints.getByRole("option", { name: /^orders/ }).click();
  await expect(editor(page)).toHaveText("SELECT * FROM orders");
  // Typing read the console's database, once, and no other.
  const unit = String.fromCharCode(0x1f);
  expect(await children(page)).toEqual([
    null,
    `d${unit}analytics`,
    `n${unit}analytics${unit}public`,
  ]);

  // Another database's relations are offered once the console is there.
  await chooseDatabase(page, "reporting");
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT * FROM marts.rev");
  await expect(
    page.getByRole("listbox").getByRole("option", { name: /^revenue/ }),
  ).toBeVisible();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT * FROM ord");
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(
    page.getByRole("listbox").getByRole("option", { name: /^orders/ }),
  ).toHaveCount(0);
});
