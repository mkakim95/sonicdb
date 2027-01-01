import type { CommandArgs } from "../../src/ipc/commands";
import { chooseConnection } from "./chooseConnection";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import type { QueryOutcome } from "../../src/ipc/generated/QueryOutcome";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

/**
 * A query console opened from the tree: bound to the database it was opened
 * on, switchable to another database of the same server, and completing the
 * tables and views of whichever database it is in.
 */
const profile = {
  ...nativeProfileDefaults,
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql" as const,
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable" as const,
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
  targetKey: "route-1",
};

async function native(page: Page, schemaCount = 2) {
  await installNativeMock(
    page,
    ([only, schemaCount]) => {
      const unit = String.fromCharCode(0x1f);
      const state = {
        /** `database|sql` for every submission, empty for the profile's own. */
        executed: [] as string[],
        explained: [] as string[],
        closed: [] as string[],
        children: [] as (string | null)[],
        fileSaves: [] as string[],
      };
      /** A session left in a transaction by `BEGIN`, until it is closed. */
      const open = new Set<string>();
      const paths: Record<string, string[]> = {};
      const submit = (
        args: CommandArgs<"execute_query">,
        explain = false,
      ): QueryOutcome => {
        const sql = String(args.sql ?? "");
        const failed = sql.includes("bad_name");
        const tab = String(args.tabId);
        (explain ? state.explained : state.executed).push(
          `${args.database ?? ""}|${sql}`,
        );
        if (!explain && /^\s*BEGIN/i.test(sql)) open.add(tab);
        if (!explain && /^\s*(?:COMMIT|ROLLBACK)\s*$/i.test(sql))
          open.delete(tab);
        if (!explain && /^\s*SET\s+search_path\s+TO\s+sales/i.test(sql))
          paths[tab] = ["sales", "public"];
        if (!explain && /^\s*RESET\s+search_path/i.test(sql)) delete paths[tab];
        return {
          analysisAvailable: false,
          queryId: args.queryId,
          status: failed ? ("failed" as const) : ("completed" as const),
          elapsedMs: 1,
          rowsSeen: "0",
          message: failed ? "Query failed." : "Done",
          session: {
            currentDatabase: null,
            profileId: only.id,
            engine: "postgresql" as const,
            activity: "idle" as const,
            transaction: open.has(tab)
              ? ("active" as const)
              : ("none" as const),
            affinity: "clean" as const,
            connected: true,
            queryId: null,
            transactionStartedAt: open.has(tab) ? Date.now() : null,
            capabilities: ["sessionState", "manualTransactions"],
            searchPath: paths[tab] ?? [
              args.database === "reporting" ? "marts" : "public",
            ],
          },
          result: {
            tableNodeId: null,
            resultId: String(args.queryId),
            status: failed ? ("failed" as const) : ("completed" as const),
            sets:
              (explain || /^\s*SELECT/i.test(sql)) && !failed
                ? [
                    {
                      rowVersions: false,
                      rowCount: 1,
                      columns: [
                        {
                          name: explain ? "QUERY PLAN" : "n",
                          nativeType: "int4",
                          nativeTypeId: 23,
                          typeModifier: -1,
                          nullable: false,
                          representation: "textOrBinary" as const,
                        },
                      ],
                    },
                  ]
                : [],
            rowsRetained:
              (explain || /^\s*SELECT/i.test(sql)) && !failed ? 1 : 0,
            retainedBytes: 0,
            limitReason: null,
          },
          messages: failed
            ? [
                {
                  kind: "error",
                  text: "column bad_name does not exist",
                  sqlState: "42703",
                  position: 8,
                  truncated: false,
                },
              ]
            : [],
          messagesTruncated: false,
        };
      };
      Object.assign(window, {
        __consoleTest: state,
        isTauri: true,
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      const id = (...parts: string[]) => parts.join(unit);
      const node = (nodeId: string, kind: MetadataKind, name: string) => ({
        primaryKey: false,
        id: nodeId,
        kind,
        name,
        detail: "",
        expandable: kind !== "column",
      });
      const listings: Record<string, MetadataNode[]> = {
        "": [
          node(id("d", "analytics"), "database", "analytics"),
          node(id("d", "reporting"), "database", "reporting"),
        ],
        [id("d", "analytics")]: [
          node(id("n", "analytics", "public"), "namespace", "public"),
          node(id("n", "analytics", "sales"), "namespace", "sales"),
        ],
        [id("n", "analytics", "public")]: [
          node(id("t", "analytics", "public", "orders"), "table", "orders"),
          node(
            id("t", "analytics", "public", "order_totals"),
            "view",
            "order_totals",
          ),
        ],
        [id("t", "analytics", "public", "orders")]: [
          node(id("c", "analytics", "public", "orders", "id"), "column", "id"),
          node(
            id("c", "analytics", "public", "orders", "total"),
            "column",
            "total",
          ),
        ],
        [id("n", "analytics", "sales")]: [
          node(id("t", "analytics", "sales", "invoices"), "table", "invoices"),
        ],
        [id("d", "reporting")]: [
          node(id("n", "reporting", "marts"), "namespace", "marts"),
        ],
        [id("n", "reporting", "marts")]: [
          node(id("t", "reporting", "marts", "revenue"), "table", "revenue"),
        ],
      };
      if (schemaCount > 2) {
        listings[id("d", "analytics")] = Array.from(
          { length: schemaCount },
          (_, index) =>
            node(
              id("n", "analytics", `schema_${index}`),
              "namespace",
              `schema_${index}`,
            ),
        );
      }
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [only],
            open_sql_file: () => ({
              status: "opened",
              text: "BEGIN",
              file: {
                path: "/tmp/transaction.sql",
                diskRevision: "a".repeat(64),
                savedTextHash: "b".repeat(64),
                lineEnding: "lf",
                bom: false,
              },
              normalizationNotice: false,
            }),
            save_sql_file: (args) => {
              state.fileSaves.push(String(args.text));
              return {
                status: "saved",
                file: {
                  ...args.file,
                  diskRevision: "c".repeat(64),
                  savedTextHash: "d".repeat(64),
                },
              };
            },
            metadata_search_path: (args) =>
              args.database === "reporting" ? ["marts"] : ["public"],
            metadata_children: (args) => {
              const parent = args.parentId ?? null;
              state.children.push(parent);
              return {
                nodes: listings[parent ?? ""] ?? [],
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              };
            },
            metadata_search: () => ({
              failures: [],
              hits: [],
              truncated: false,
              scope: [],
            }),
            result_viewport: (args) => ({
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: [
                [
                  {
                    text: String(args.resultId),
                    isNull: false,
                    truncated: false,
                    encoding: "utf8" as const,
                  },
                ],
              ],
            }),
            close_session: (args) => {
              state.closed.push(String(args.tabId));
              open.delete(String(args.tabId));
              delete paths[String(args.tabId)];
            },
            close_session_keep_results: (args) => {
              state.closed.push(String(args.tabId));
              open.delete(String(args.tabId));
              delete paths[String(args.tabId)];
            },
            execute_query: (args) => submit(args),
            explain_query: (args) => submit(args, true),
          },
          {
            plugins: {
              "plugin:event|listen": (args) => args.handler,
              "plugin:event|unlisten": () => {},
            },
          },
        ),
      });
    },
    [profile, schemaCount] as const,
  );
  await page.goto("/");
}

const tree = (page: Page) =>
  page.getByRole("tree", { name: "Connections and objects" });
const executed = (page: Page) =>
  page.evaluate(() => (window as any).__consoleTest.executed as string[]);
const closed = (page: Page) =>
  page.evaluate(() => (window as any).__consoleTest.closed as string[]);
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
  await menu.getByRole("menuitem", { name: "New query console" }).click();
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

test("Run menu submits the cursor statement, selection, and whole script explicitly", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, profile.id);
  const sql = editor(page);
  await sql.fill("SELECT 1;\nSELECT 2;");
  await sql.press("End");
  await sql.press("ArrowLeft");
  await sql.press("Shift+ArrowLeft");
  await expect(
    page.getByRole("button", { name: "Run selection" }),
  ).toBeVisible();

  const menuButton = page.getByRole("button", { name: "Run options" });
  await menuButton.click();
  const menu = page.getByRole("menu", { name: "Run options" });
  const mac = await page.evaluate(() =>
    /Mac|iPhone|iPad/.test(navigator.platform),
  );
  await expect(
    menu.getByRole("menuitem", { name: /Current query/ }),
  ).toContainText(mac ? "⌘Enter" : "Ctrl+Enter");
  await expect(menu.getByRole("menuitem", { name: /Selection/ })).toContainText(
    mac ? "⌘Enter" : "Ctrl+Enter",
  );
  await expect(
    menu.getByRole("menuitem", { name: /Entire script/ }),
  ).toContainText(mac ? "⇧⌘Enter" : "Shift+Ctrl+Enter");
  await menu.getByRole("menuitem", { name: /Current query/ }).click();
  await expect.poll(() => executed(page)).toEqual(["|SELECT 2;"]);

  await menuButton.click();
  await menu.getByRole("menuitem", { name: /Selection/ }).click();
  await expect.poll(() => executed(page)).toEqual(["|SELECT 2;", "|2"]);

  await menuButton.click();
  await menu.getByRole("menuitem", { name: /Entire script/ }).click();
  await expect
    .poll(() => executed(page))
    .toEqual(["|SELECT 2;", "|2", "|SELECT 1;\nSELECT 2;"]);
});

test("EXPLAIN sends the selected statement to the plan-only command", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, profile.id);
  const sql = editor(page);
  await sql.fill("SELECT 1;\nSELECT 2;");
  await sql.press("End");
  await sql.press("Shift+Home");
  await page.getByRole("button", { name: "Run options" }).click();
  await page.getByRole("menuitem", { name: /EXPLAIN/ }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__consoleTest.explained))
    .toEqual(["|SELECT 2;"]);
  await expect(
    page.getByRole("columnheader", { name: /QUERY PLAN/ }),
  ).toBeVisible();
  await expect.poll(() => executed(page)).toEqual([]);
  await expect(sql).toHaveText("SELECT 1;SELECT 2;");
});

test("a failed query shows its error while the previous result remains available", async ({
  page,
}) => {
  await native(page);
  await consoleOn(page, "analytics");
  await run(page, "SELECT 1");
  await expect(page.getByRole("grid", { name: "Query results" })).toBeVisible();
  await run(page, "SELECT bad_name");
  await expect(page.getByRole("tabpanel", { name: "Messages" })).toContainText(
    "column bad_name does not exist",
  );
  await expect(
    page.getByRole("tablist", { name: "Query result tabs" }).getByRole("tab"),
  ).toHaveCount(1);
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  await expect(page.getByRole("grid", { name: "Query results" })).toBeVisible();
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

test("a dirty SQL file is saved before an open transaction can close", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await chooseConnection(page, profile.id);
  await run(page, "BEGIN");
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await editor(page).fill("BEGIN -- draft");
  await page.getByRole("button", { name: "Close transaction.sql" }).click();
  await expect(
    page.getByRole("heading", { name: "Save transaction.sql?" }),
  ).toBeVisible();
  expect(await closed(page)).toEqual([]);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Close transaction.sql?" }),
  ).toBeVisible();
  const state = await page.evaluate(() => (window as any).__consoleTest);
  expect(state.fileSaves).toEqual(["BEGIN -- draft"]);
  expect(state.executed).toEqual(["|BEGIN"]);
  expect(state.closed).toEqual([]);
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(
    page.getByRole("tab", { name: "transaction.sql" }),
  ).toBeVisible();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await expect(page.locator(".tab-item.active .file-dirty")).toHaveCount(0);
  expect(await closed(page)).toEqual([]);
});
