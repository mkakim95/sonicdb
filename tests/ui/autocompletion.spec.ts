import { expect, test, type Page } from "@playwright/test";

/**
 * The editor's dialect follows the tab's connection: ClickHouse words for a
 * ClickHouse tab, PostgreSQL's for any other, offered from local lists that
 * never wait on the catalog.
 */
const base = {
  host: "db.example.test",
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
};
const postgres = {
  ...base,
  id: "pg",
  name: "Warehouse",
  engine: "postgresql",
  port: 5432,
  database: "analytics",
  targetKey: "route-pg",
};
const clickhouse = {
  ...base,
  id: "ch",
  name: "Events",
  engine: "clickhouse",
  port: 8123,
  database: "default",
  targetKey: "route-ch",
};

/** A desktop whose catalog never answers, so only local words can appear. */
async function native(page: Page) {
  await page.addInitScript(
    (profiles) => {
      const state = { catalogReads: [] as string[] };
      Object.assign(window, {
        __completionTest: state,
        isTauri: true,
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__ as object, {
        transformCallback: () => ++handler,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === "query_safety") return [];
          if (command === "plugin:event|listen") return args.handler;
          if (command === "plugin:event|unlisten") return null;
          if (command === "list_connections") return profiles;
          if (command.startsWith("metadata_")) {
            state.catalogReads.push(`${command} ${JSON.stringify(args)}`);
            return new Promise(() => {});
          }
          return null;
        },
      });
    },
    [postgres, clickhouse],
  );
  await page.goto("/");
}

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });
const hints = (page: Page) => page.getByRole("listbox");
const catalogReads = (page: Page) =>
  page.evaluate(
    () => (window as any).__completionTest.catalogReads as string[],
  );

async function useConnection(page: Page, id: string) {
  await page.getByLabel("Query connection").selectOption(id);
  await expect(page.getByLabel("Query connection")).toHaveValue(id);
}

test("a ClickHouse tab completes ClickHouse words while the catalog is silent", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, clickhouse.id);
  // Choosing the connection lists its root for the explorer, as it always
  // has; completion itself reads nothing before the editor asks.
  for (const read of await catalogReads(page))
    expect(read).toContain('"parentId":null');

  await editor(page).click();
  await page.keyboard.type("SELECT uniqE");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toBeVisible();
  // CodeMirror ignores Enter for 75 ms after the list changes, so a key
  // pressed faster than any person could would type a newline instead.
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveText("SELECT uniqExact");
  // One accepted hint is one undo step.
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(editor(page)).toHaveText("SELECT uniqE");
});

test("a PostgreSQL tab offers no ClickHouse words", async ({ page }) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  await page.keyboard.type("SELECT jsonb_b");
  await expect(
    hints(page).getByRole("option", { name: /^jsonb_build_object/ }),
  ).toBeVisible();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT uniqE");
  await page.keyboard.press("Control+Space");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toHaveCount(0);
});

test("switching the connection's engine keeps text, scroll and undo", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  const lines = Array.from({ length: 120 }, (_, i) => `SELECT ${i};`);
  await page.keyboard.insertText(lines.join("\n"));
  await page.keyboard.press("Escape");
  const scroller = page.locator(".cm-scroller");
  await scroller.evaluate((node) => (node.scrollTop = 900));
  const before = await scroller.evaluate((node) => node.scrollTop);
  expect(before).toBeGreaterThan(0);

  await useConnection(page, clickhouse.id);
  await expect(editor(page)).toContainText("SELECT 119;");
  expect(await scroller.evaluate((node) => node.scrollTop)).toBe(before);

  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(editor(page)).not.toContainText("SELECT");
  // The document now speaks ClickHouse.
  await page.keyboard.type("SELECT uniqE");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toBeVisible();
});

test("a silent catalog leaves keywords in place and says completion is partial", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  await page.keyboard.type("SELECT * FROM orders WHERE tr");
  await expect(
    hints(page).getByRole("option", { name: "true", exact: true }),
  ).toBeVisible();
  // The catalog source gives up after two seconds and says why.
  await expect(page.locator(".status-bar")).toContainText(
    "Completion is partial",
    { timeout: 5000 },
  );
  await expect(
    page.locator(".status-bar [role=status]", {
      hasText: "Completion is partial",
    }),
  ).toHaveAttribute("title", /2 seconds/);
});

/**
 * A ClickHouse desktop whose catalog answers, and whose sessions move with
 * `USE` exactly as far as the server confirms: `USE broken` moves it where
 * the read-back cannot say.
 */
async function clickhouseDesktop(page: Page) {
  await page.addInitScript((profile) => {
    const unit = String.fromCharCode(0x1f);
    const node = (kind: string, name: string) => ({
      id: name,
      kind,
      name,
      detail: "",
      expandable: kind !== "column",
    });
    const listings: Record<string, unknown[]> = {
      "": [node("database", "default"), node("database", "analytics")],
      [`d${unit}default`]: [node("table", "hits")],
      [`d${unit}analytics`]: [node("table", "Events")],
    };
    let current: string | null = null;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
    });
    let handler = 0;
    Object.assign(window.__TAURI_INTERNALS__ as object, {
      transformCallback: () => ++handler,
      invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === "query_safety") return [];
        if (command === "plugin:event|listen") return args.handler;
        if (command === "plugin:event|unlisten") return null;
        if (command === "list_connections") return [profile];
        if (command === "metadata_children")
          return {
            nodes: listings[(args.parentId as string | null) ?? ""] ?? [],
            truncated: false,
            source: "server",
            loadedAtMs: Date.now(),
            warning: null,
          };
        if (
          command === "close_session" ||
          command === "close_session_keep_results"
        ) {
          current = null;
          return null;
        }
        if (command === "execute_query") {
          const sql = String(args.sql).trim();
          current ??= "default";
          const moved = /^USE\s+(\w+)/i.exec(sql)?.[1];
          if (moved === "broken") current = null;
          else if (moved) current = moved;
          return {
            queryId: args.queryId,
            status: "completed",
            elapsedMs: 1,
            rowsSeen: "0",
            message: "Done",
            session: {
              profileId: profile.id,
              engine: "clickhouse",
              activity: "idle",
              transaction: "none",
              affinity: "clean",
              connected: true,
              queryId: null,
              transactionStartedAt: null,
              capabilities: ["sessionState", "cancellation"],
              searchPath: null,
              currentDatabase: current,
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
  }, clickhouse);
  await page.goto("/");
}

async function runStatement(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(sql);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".status-bar")).not.toContainText("Running");
}

async function tablesOffered(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(sql);
  await page.keyboard.press("Control+Space");
  await expect(hints(page)).toBeVisible();
  const labels = await hints(page)
    .getByRole("option")
    .evaluateAll((items) =>
      items.map(
        (item) => item.querySelector(".cm-completionLabel")?.textContent,
      ),
    );
  await page.keyboard.press("Escape");
  return labels;
}

test("ClickHouse completes where a confirmed USE left the session, and nowhere a guess would", async ({
  page,
}) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  const database = page.getByRole("button", { name: "Query database" });

  // Written but not run, USE moves nothing.
  expect(await tablesOffered(page, "USE analytics;\nSELECT * FROM ")).toContain(
    "hits",
  );

  await runStatement(page, "USE analytics");
  await expect(database).toHaveText(/analytics/);
  await expect(database).toHaveAttribute("title", /moved to analytics/);
  const moved = await tablesOffered(page, "SELECT * FROM ");
  expect(moved).toContain("Events");
  expect(moved).not.toContain("hits");

  // Where the session went could not be read back: no unqualified guess.
  await runStatement(page, "USE broken");
  await expect(database).toHaveText(/default \?/);
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT * FROM analytics.");
  await expect(
    hints(page).getByRole("option", { name: /^Events/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  const unknown = await tablesOffered(page, "SELECT * FROM ");
  expect(unknown).not.toContain("hits");
  expect(unknown).not.toContain("Events");
  await expect(page.locator(".status-bar")).toContainText(
    "Completion is partial",
  );
});

test("the database menu returns a ClickHouse session to its original database after USE", async ({
  page,
}) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  await runStatement(page, "USE analytics");
  const database = page.getByRole("button", { name: "Query database" });
  await expect(database).toHaveText(/analytics/);

  await database.click();
  await page.getByRole("menuitem", { name: "default" }).click();
  await runStatement(page, "SELECT 1");
  await expect(database).toHaveText(/default/);
  const offered = await tablesOffered(page, "SELECT * FROM ");
  expect(offered).toContain("hits");
  expect(offered).not.toContain("Events");
});
