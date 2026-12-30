import { refuseWorkspaceWrites, storedWorkspace } from "./workspaceStorage";
import { chooseConnection } from "./chooseConnection";
import type { TableTabSnapshot } from "../../src/queries/tableTabSnapshot";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

const pg = {
  ...nativeProfileDefaults,
  id: "pg",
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
  targetKey: "pg-route",
};
const ch = {
  ...pg,
  id: "ch",
  name: "ClickHouse",
  engine: "clickhouse" as const,
  port: 8123,
  targetKey: "ch-route",
};

async function native(
  page: Page,
  options: {
    seed?: unknown;
    profiles?: (ConnectionProfile & { id: string })[];
  } = {},
) {
  await installNativeMock(
    page,
    ({ seed, profiles }) => {
      const unit = String.fromCharCode(31);
      if (seed && !localStorage.getItem("sonicdb.sql-workspace.v2"))
        localStorage.setItem("sonicdb.sql-workspace.v2", JSON.stringify(seed));
      const calls: { command: string; args: Record<string, unknown> }[] = [];
      const results: Record<
        string,
        { offset: number; rows: number; table: boolean }
      > = {};
      const activeProfiles = profiles;
      Object.assign(window, {
        isTauri: true,
        __restoreTest: { calls },
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      let handler = 0;
      const node = (id: string, kind: MetadataKind, name: string) => ({
        primaryKey: false,
        id,
        kind,
        name,
        detail: "",
        expandable: true,
      });
      const reply = (nodes: MetadataNode[]) => ({
        nodes,
        truncated: false,
        source: "server" as const,
        loadedAtMs: Date.now(),
        warning: null,
      });
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => activeProfiles,
            metadata_children: (args) => {
              const parent = args.parentId ?? null;
              if (parent === null)
                return reply([
                  node(`d${unit}analytics`, "database", "analytics"),
                ]);
              if (parent === `d${unit}analytics`)
                return reply([
                  node(`n${unit}analytics${unit}public`, "namespace", "public"),
                ]);
              if (parent === `n${unit}analytics${unit}public`)
                return reply([
                  node(
                    `t${unit}analytics${unit}public${unit}orders`,
                    "table",
                    "orders",
                  ),
                ]);
              return reply([]);
            },
            metadata_search: () => ({
              failures: [],
              hits: [],
              truncated: false,
              scope: [],
            }),
            metadata_relation: () => ({
              view: false,
              columns: ["id", "name"].map((name) => ({
                name,
                dataType: name === "id" ? "bigint" : "text",
                notNull: name === "id",
                hasDefault: false,
                generated: false,
                identityAlways: false,
              })),
              rowKey: { kind: "primary", name: "orders_pkey", columns: ["id"] },
              keys: [],
              foreignKeys: [],
              referencedBy: [],
              indexes: [],
            }),
            execute_query: (args) => {
              const profile = activeProfiles.find(
                (item) => item.id === args.profileId,
              );
              if (!profile)
                throw new Error(`No connection fixture for ${args.profileId}`);
              const sql = String(args.sql);
              const count = sql.startsWith("SELECT count(*)");
              const offset = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
              const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 100);
              const rows = count
                ? 1
                : Math.max(0, Math.min(limit, 1000 - offset));
              results[String(args.queryId)] = {
                offset,
                rows,
                table: !!args.tableRead,
              };
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: "completed" as const,
                elapsedMs: 1,
                rowsSeen: String(rows),
                message: "Done",
                session: {
                  currentDatabase: null,
                  searchPath: null,
                  profileId: args.profileId,
                  engine: profile.engine,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState"],
                },
                result: {
                  resultId: args.queryId,
                  status: "completed" as const,
                  sets: [
                    {
                      columns: ["id", "name"].map((name) => ({
                        name,
                        nativeType: name === "id" ? "int8" : "text",
                        nativeTypeId: null,
                        typeModifier: null,
                        nullable: name !== "id",
                        representation: "text" as const,
                      })),
                      rowCount: rows,
                      rowVersions:
                        !!args.tableRead && profile.engine === "postgresql",
                    },
                  ],
                  rowsRetained: rows,
                  retainedBytes: rows * 16,
                  limitReason: null,
                  tableNodeId: args.tableRead?.nodeId ?? null,
                },
                messages: [],
                messagesTruncated: false,
              };
            },
            result_viewport: (args) => {
              const result = results[String(args.resultId)];
              const start = Number(args.rowStart);
              const end = start + Number(args.rowCount);
              const first = Number(args.columnStart);
              const last = first + Number(args.columnCount);
              const rows = Array.from(
                {
                  length: Math.max(0, Math.min(end, result?.rows ?? 0) - start),
                },
                (_, n) =>
                  [
                    String((result?.offset ?? 0) + start + n + 1),
                    `name ${start + n + 1}`,
                  ]
                    .slice(first, last)
                    .map((value) => ({
                      text: value,
                      isNull: false,
                      truncated: false,
                      encoding: "utf8" as const,
                    })),
              );
              return { rowStart: start, columnStart: first, rows };
            },
            result_copy_range: (args) => {
              const result = results[String(args.resultId)];
              const start = Number(args.rowStart);
              const end = Number(args.rowEnd);
              const first = Number(args.columnStart);
              const last = Number(args.columnEnd);
              const rows = Array.from(
                {
                  length: Math.max(0, Math.min(end, result?.rows ?? 0) - start),
                },
                (_, n) =>
                  [
                    String((result?.offset ?? 0) + start + n + 1),
                    `name ${start + n + 1}`,
                  ]
                    .slice(first, last)
                    .map((value) => ({
                      data: value,
                      isNull: false,
                      encoding: "utf8" as const,
                    })),
              );
              return rows;
            },
            result_row_version: (args) => ({
              tableOid: "16384",
              xmin: "8",
              ctid: `(0,${Number(args.row) + 1})`,
            }),
            close_session: () => {},
            close_session_keep_results: () => {},
            set_result_active: () => {},
            release_result: () => {},
          },
          {
            plugins: {
              "plugin:event|listen": (args) => args.handler,
              "plugin:event|unlisten": () => {},
            },
            onInvoke: (command, args) => {
              if (
                ![
                  "query_safety",
                  "plugin:event|listen",
                  "plugin:event|unlisten",
                ].includes(command)
              )
                calls.push({ command, args });
            },
          },
        ),
      });
    },
    { seed: options.seed ?? null, profiles: options.profiles ?? [pg, ch] },
  );
  await page.goto("/");
}
const calls = (page: Page, command: string) =>
  page.evaluate(
    (command) =>
      (window as any).__restoreTest.calls.filter(
        (call: any) => call.command === command,
      ),
    command,
  );
const pager = (page: Page) => page.getByRole("group", { name: "Result pages" });
const pgTable = {
  engine: "postgresql" as const,
  nodeId: ["t", "analytics", "public", "orders"].join("\x1f"),
  sql: 'SELECT * FROM "public"."orders" WHERE id > 10 ORDER BY id DESC LIMIT 100 OFFSET 200',
  size: 100,
  offset: 200,
  filter: "id > 10",
  order: "id DESC",
};
const seed = (
  table: TableTabSnapshot,
  binding = { profileId: "pg", database: "", targetKey: "pg-route" },
) => ({
  version: 2,
  nextId: 3,
  activeId: "sql-2",
  tabs: [
    { id: "sql-1", title: "saved orders", doc: table.sql, binding, table },
    { id: "sql-2", title: "Query 2", doc: "SELECT 42", auto: true },
  ],
});
const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });

test("persists a renamed, reordered PostgreSQL table and restores its page after reload", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "pg");
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  await tree.getByRole("treeitem", { name: "public" }).click();
  await tree.getByRole("treeitem", { name: "orders" }).dblclick();
  await expect(pager(page)).toBeVisible();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("WHERE clause").fill("id > 10");
  await page.getByLabel("WHERE clause").press("Enter");
  await page.getByLabel("ORDER BY clause").fill("id DESC");
  await page.getByLabel("ORDER BY clause").press("Enter");
  await pager(page).getByLabel("Rows per page").selectOption("100");
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await page.getByRole("tab", { name: "public.orders" }).dblclick();
  await page.getByLabel("Tab name").fill("saved orders");
  await page.getByLabel("Tab name").press("Enter");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await editor(page).fill("SELECT 42");
  await page
    .locator(".tab-item")
    .first()
    .dragTo(page.locator(".tab-item").nth(2), {
      targetPosition: { x: 110, y: 20 },
    });
  await expect
    .poll(async () =>
      (await storedWorkspace(page))?.tabs.map((tab) => tab.title),
    )
    .toEqual(["saved orders", "Query 3", "Warehouse — console"]);
  const before = (await storedWorkspace(page))!;
  expect(
    before.tabs.find((tab) => tab.title === "saved orders")?.table,
  ).toMatchObject({
    filter: "id > 10",
    order: "id DESC",
    size: 100,
    offset: 200,
  });
  expect(before.activeId).toBe("sql-3");
  await page.reload();
  await expect(page.locator(".sql-tabs [role=tab]")).toHaveCount(3);
  expect(await calls(page, "execute_query")).toEqual([]);
  expect(await calls(page, "metadata_relation")).toEqual([]);
  await page.getByRole("tab", { name: "saved orders" }).click();
  await expect(page.getByRole("button", { name: "Load data" })).toBeVisible();
  await expect(pager(page)).toContainText("201–300");
  await page.getByRole("button", { name: "Load data" }).click();
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
  expect((await calls(page, "execute_query"))[0].args.sql).toBe(pgTable.sql);
});

test("restores Open Data without executing or loading relation metadata until Load data", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable) });
  expect(await calls(page, "execute_query")).toEqual([]);
  expect(await calls(page, "metadata_relation")).toEqual([]);
  await page.getByRole("tab", { name: "saved orders" }).click();
  await expect(
    page.getByText("Data not loaded", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByLabel("WHERE clause")).toHaveValue("id > 10");
  await expect(page.getByLabel("ORDER BY clause")).toHaveValue("id DESC");
  await expect(pager(page)).toContainText("201–300");
  await expect(pager(page).getByLabel("Rows per page")).toHaveValue("100");
  expect(await calls(page, "execute_query")).toEqual([]);
  expect(await calls(page, "metadata_relation")).toEqual([]);
  await page.getByRole("button", { name: "Load data" }).click();
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
  const read = (await calls(page, "execute_query"))[0];
  expect(read.args).toMatchObject({
    profileId: "pg",
    database: "",
    sql: pgTable.sql,
    tableRead: {
      nodeId: pgTable.nodeId,
      filter: pgTable.filter,
      order: pgTable.order,
      size: 100,
      offset: 200,
    },
  });
  await expect
    .poll(async () => (await calls(page, "metadata_relation")).length)
    .toBe(1);
  await expect(page.getByRole("grid")).toBeVisible();
  await expect(
    page.getByText("This result has no reliable row versions."),
  ).toHaveCount(0);
});

test("restored PostgreSQL rows become editable only after a fresh read and version lookup", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable) });
  await page.getByRole("tab", { name: "saved orders" }).click();
  expect(await calls(page, "result_row_version")).toEqual([]);
  await page.getByRole("button", { name: "Load data" }).click();
  const cell = page.getByRole("gridcell", { name: "Row 201, name" });
  await expect(cell).toBeVisible();
  await cell.dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("reviewed");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeVisible();
  expect((await calls(page, "result_row_version"))[0].args).toMatchObject({
    tabId: "sql-1",
    nodeId: pgTable.nodeId,
    row: 0,
  });
});

test("a restored ClickHouse page waits for Load data and enables CSV import after loading", async ({
  page,
}) => {
  const table = {
    ...pgTable,
    engine: "clickhouse" as const,
    nodeId: ["t", "analytics", "orders"].join("\x1f"),
    sql: "SELECT * FROM `analytics`.`orders` LIMIT 100",
    filter: "",
    order: "",
    offset: 0,
  };
  await native(page, {
    seed: seed(table, {
      profileId: "ch",
      database: "",
      targetKey: "ch-route",
    }),
  });
  await page.getByRole("tab", { name: "saved orders" }).click();
  expect(await calls(page, "execute_query")).toEqual([]);
  await page.getByRole("button", { name: "Load data" }).click();
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
  expect(
    (await calls(page, "execute_query"))[0].args.tableRead,
  ).toBeUndefined();
  await expect(
    page.getByText("ClickHouse rows cannot be edited in the data grid."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Import CSV" })).toBeEnabled();
});

test("changed profile route preserves SQL and blocks automatic table read", async ({
  page,
}) => {
  await native(page, {
    seed: seed(pgTable),
    profiles: [{ ...pg, targetKey: "different-route" }],
  });
  await page.getByRole("tab", { name: "saved orders" }).click();
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await expect(page.getByText(/saved connection route changed/)).toBeVisible();
  await expect(page.getByLabel("SQL editor")).toContainText(pgTable.sql);
  await expect(page.getByRole("button", { name: "Load data" })).toBeDisabled();
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("removed profile leaves saved SQL and page settings without a database read", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable), profiles: [ch] });
  await page.getByRole("tab", { name: "saved orders" }).click();
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await expect(editor(page)).toContainText(pgTable.sql);
  await expect(pager(page)).toContainText("201–300");
  await expect(page.getByRole("button", { name: "Load data" })).toBeDisabled();
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("closing and restoring a table tab restores context without a result", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable) });
  await page.getByRole("tab", { name: "saved orders" }).click();
  await page.getByRole("button", { name: "Close saved orders" }).click();
  await expect(page.getByRole("tab", { name: "saved orders" })).toHaveCount(0);
  await editor(page).press(
    `${process.platform === "darwin" ? "Meta" : "Control"}+Shift+t`,
  );
  await expect(page.getByRole("tab", { name: "saved orders" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Load data" })).toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
  expect(await calls(page, "metadata_relation")).toEqual([]);
});

test("editing generated SQL removes pager ownership before and after reload", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable) });
  await page.getByRole("tab", { name: "saved orders" }).click();
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await editor(page).fill("SELECT 1");
  await expect(page.getByRole("button", { name: "Load data" })).toHaveCount(0);
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[0]?.doc)
    .toBe("SELECT 1");
  const saved = (await storedWorkspace(page))!;
  expect(saved.tabs[0].doc).toBe("SELECT 1");
  expect(saved.tabs[0].table).toBeUndefined();
  await page.reload();
  await expect(editor(page)).toContainText("SELECT 1");
  await expect(page.getByRole("button", { name: "Load data" })).toHaveCount(0);
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("a workspace save error leaves SQL and other tabs usable", async ({
  page,
}) => {
  await native(page, { seed: seed(pgTable) });
  const original = await page.evaluate(() =>
    localStorage.getItem("sonicdb.sql-workspace.v2"),
  );
  await refuseWorkspaceWrites(page);
  await editor(page).fill("SELECT 99");
  await expect(
    page.getByText(/SQL text could not be saved to workspace storage/),
  ).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("sonicdb.sql-workspace.v2")),
  ).toBe(original);
  await page.getByRole("tab", { name: "saved orders" }).click();
  await expect(page.getByRole("button", { name: "Load data" })).toBeVisible();
  await page.getByRole("tab", { name: "Query 2" }).click();
  await expect(editor(page)).toContainText("SELECT 99");
});

test("autosaves large drafts by tab and restores them after reload", async ({
  page,
}) => {
  await native(page);
  const draftLength = 1025 * 2700;
  async function pasteDraft(character: string) {
    await editor(page).evaluate((element, character) => {
      const data = new DataTransfer();
      data.setData(
        "text/plain",
        "-- ".padEnd(1024, character).concat("\n").repeat(2700),
      );
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, character);
  }
  await pasteDraft("x");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await pasteDraft("y");
  await expect
    .poll(async () => {
      const snapshot = await storedWorkspace(page);
      return snapshot?.tabs.map((tab) => tab.doc.length);
    })
    .toEqual([draftLength, draftLength]);

  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const writes: string[] = [];
    (window as Window & { workspaceWrites?: string[] }).workspaceWrites =
      writes;
    IDBObjectStore.prototype.put = function (record, key) {
      if (this.name === "tabs") writes.push(record.id);
      return put.call(this, record, key);
    };
  });
  await page.getByRole("tab", { name: "Query 1" }).click();
  await expect
    .poll(async () => (await storedWorkspace(page))?.activeId)
    .toBe("sql-1");
  expect(
    await page.evaluate(
      () => (window as Window & { workspaceWrites?: string[] }).workspaceWrites,
    ),
  ).toEqual([]);

  await editor(page).press("End");
  await editor(page).press("X");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[0].doc.length)
    .toBe(draftLength + 1);
  expect(
    await page.evaluate(
      () => (window as Window & { workspaceWrites?: string[] }).workspaceWrites,
    ),
  ).toEqual(["sql-1"]);
  await page.reload();
  await expect(page.getByRole("tab", { name: "Query 1" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const restored = (await storedWorkspace(page))!;
  expect(restored.tabs.map((tab) => tab.doc.length)).toEqual([
    draftLength + 1,
    draftLength,
  ]);
});

test("a failed Retry Save announces the error again and recovery clears it", async ({
  page,
}) => {
  await native(page);
  const transaction = await page.evaluateHandle(
    () => IDBDatabase.prototype.transaction,
  );
  await refuseWorkspaceWrites(page);
  await editor(page).fill("SELECT retry_draft;");
  const notifications = page.getByRole("complementary", {
    name: "Notifications",
  });
  const error = notifications.getByRole("alert");
  const retry = notifications.getByRole("button", { name: "Retry Save" });
  await expect(error).toContainText("SQL text could not be saved");
  const original = await error.elementHandle();
  await retry.focus();
  await retry.press("Enter");
  await expect
    .poll(() => original!.evaluate((node) => node.isConnected))
    .toBe(false);
  await expect(error).toHaveCount(1);
  await expect(error).toContainText("SQL text could not be saved");
  await expect(retry).toBeFocused();

  await transaction.evaluate((originalTransaction) => {
    IDBDatabase.prototype.transaction = originalTransaction;
  });
  await retry.click();
  await expect(notifications).toBeHidden();
  expect((await storedWorkspace(page))?.tabs[0]?.doc).toBe(
    "SELECT retry_draft;",
  );
});

test("an older window cannot replace a workspace saved by another window", async ({
  page,
  context,
}) => {
  await native(page);
  const other = await context.newPage();
  await native(other);
  await expect(editor(other)).toBeVisible();

  await editor(page).fill("SELECT 'first window';");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await editor(page).fill("SELECT 'kept tab';");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[1]?.doc)
    .toBe("SELECT 'kept tab';");

  await editor(other).fill("SELECT 'older window';");
  await expect(
    other.getByText(/workspace was saved in another window/i),
  ).toBeVisible();
  await expect(editor(other)).toContainText("SELECT 'older window';");
  const saved = await storedWorkspace(page);
  expect(saved?.tabs.map((tab) => tab.doc)).toEqual([
    "SELECT 'first window';",
    "SELECT 'kept tab';",
  ]);
  await page.reload();
  await expect(editor(page)).toContainText("SELECT 'kept tab';");
});
