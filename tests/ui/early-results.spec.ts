import { expect, test } from "@playwright/test";

test("shows growing rows before completion and retains the viewport after a late error", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const columns = [
      {
        name: "value",
        nativeType: "text",
        nativeTypeId: 25,
        typeModifier: -1,
        nullable: false,
        representation: "textOrBinary",
      },
    ];
    const session = {
      profileId: "p",
      engine: "postgresql",
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null as string | null,
      transactionStartedAt: null,
      capabilities: ["sessionState", "cancellation"],
    };
    let count = 0;
    let queryId = "";
    let finish: ((status: "completed" | "failed") => void) | undefined;
    let terminal: "running" | "completed" | "failed" = "running";
    const descriptor = () => ({
      resultId: queryId,
      status: terminal,
      sets: [{ columns, rowCount: count }],
      rowsRetained: count,
      retainedBytes: count * 64,
      limitReason: null,
      tableNodeId: null,
    });
    Object.assign(window, {
      isTauri: true,
      __streamRows: (rows: number) => {
        count = rows;
      },
      __finishQuery: (status: "completed" | "failed") => finish?.(status),
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: any = {}) => {
          if (command === "list_connections")
            return [
              {
                id: "p",
                name: "Local",
                engine: "postgresql",
                host: "localhost",
                port: 5432,
                database: "test",
                username: "me",
                tlsMode: "disable",
                connectTimeoutSeconds: 10,
                queryTimeoutSeconds: 30,
                hasPassword: false,
              },
            ];
          if (command === "query_safety") return [];
          if (command === "execute_query") {
            queryId = args.queryId;
            count = 0;
            terminal = "running";
            session.queryId = queryId;
            session.activity = "running";
            return new Promise((resolve) => {
              finish = (status) => {
                terminal = status;
                session.activity = "idle";
                session.queryId = null;
                resolve({
                  queryId,
                  status,
                  elapsedMs: 400,
                  rowsSeen: String(count),
                  message:
                    status === "failed" ? "Read failed." : "Query complete.",
                  session: { ...session },
                  result: descriptor(),
                  messages: [],
                  messagesTruncated: false,
                });
              };
            });
          }
          if (command === "session_snapshot") return { ...session };
          if (command === "result_progress")
            return {
              resultId: queryId,
              status: terminal,
              rowCounts: [count],
              rowsRetained: count,
              retainedBytes: count * 64,
              limitReason: null,
            };
          if (command === "result_descriptor") return descriptor();
          if (command === "result_viewport")
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: Array.from(
                {
                  length: Math.min(
                    args.rowCount,
                    Math.max(0, count - args.rowStart),
                  ),
                },
                (_, index) => [
                  {
                    text: `row ${args.rowStart + index + 1}`,
                    isNull: false,
                    truncated: false,
                    encoding: "utf8",
                  },
                ],
              ),
            };
          return null;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption("p");
  await page.locator(".cm-content").fill("select value from slow_table");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".output-status")).toContainText("Running");
  await expect(page.getByText("Waiting for rows…")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Find", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", {
      name: "Export loaded rows",
      exact: true,
    }),
  ).toBeDisabled();
  await page.evaluate(() => (window as any).__streamRows(20));
  await expect(page.locator(".grid-scroll")).toHaveAttribute(
    "aria-rowcount",
    "21",
  );
  await page.getByRole("gridcell", { name: "Row 1, value" }).click();
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await page.evaluate(() => (window as any).__streamRows(80));
  await expect(page.locator(".grid-scroll")).toHaveAttribute(
    "aria-rowcount",
    "81",
  );
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await expect(page.getByText("row 1", { exact: true })).toBeVisible();
  const scroller = page.locator(".grid-scroll");
  await scroller.evaluate((element) => (element.scrollTop = 400));
  await page.getByRole("gridcell").first().click();
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  const before = await scroller.evaluate((element) => element.scrollTop);
  expect(before).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).__finishQuery("failed"));
  await expect(page.locator(".output-status")).toContainText("Failed");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await expect(page.getByText("Read failed.")).toBeVisible();
});

test("loads PostgreSQL edit keys only after a previewed table read completes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const nodeId = ["t", "analytics", "public", "orders"].join("\x1f");
    const sql = 'SELECT * FROM "public"."orders" LIMIT 100';
    localStorage.setItem(
      "sonicdb.sql-workspace.v2",
      JSON.stringify({
        version: 2,
        nextId: 3,
        activeId: "sql-2",
        tabs: [
          {
            id: "sql-1",
            title: "orders",
            doc: sql,
            binding: { profileId: "pg", database: "", targetKey: "pg-route" },
            table: {
              engine: "postgresql",
              nodeId,
              sql,
              size: 100,
              offset: 0,
              filter: "",
              order: "",
            },
          },
          { id: "sql-2", title: "Query 2", doc: "SELECT 42", auto: true },
        ],
      }),
    );
    const columns = ["id", "name"].map((name) => ({
      name,
      nativeType: name === "id" ? "int8" : "text",
      nativeTypeId: null,
      typeModifier: null,
      nullable: name !== "id",
      representation: "text",
    }));
    const session = {
      profileId: "pg",
      engine: "postgresql",
      activity: "idle",
      transaction: "none",
      affinity: "clean",
      connected: true,
      queryId: null as string | null,
      transactionStartedAt: null,
      capabilities: ["sessionState"],
    };
    let queryId = "";
    let status: "running" | "completed" = "running";
    let finish: (() => void) | undefined;
    let relationReads = 0;
    const descriptor = () => ({
      resultId: queryId,
      status,
      sets: [{ columns, rowCount: 1, rowVersions: true }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
      tableNodeId: nodeId,
    });
    Object.assign(window, {
      isTauri: true,
      __editProgress: {
        finish: () => finish?.(),
        relationReads: () => relationReads,
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: any = {}) => {
          if (command === "list_connections")
            return [
              {
                id: "pg",
                name: "Warehouse",
                engine: "postgresql",
                host: "db.example.test",
                port: 5432,
                database: "analytics",
                username: "analyst",
                targetKey: "pg-route",
                tlsMode: "disable",
                connectTimeoutSeconds: 10,
                queryTimeoutSeconds: 30,
                hasPassword: true,
              },
            ];
          if (command === "query_safety") return [];
          if (command === "execute_query") {
            queryId = args.queryId;
            session.activity = "running";
            session.queryId = queryId;
            return new Promise((resolve) => {
              finish = () => {
                status = "completed";
                session.activity = "idle";
                session.queryId = null;
                resolve({
                  queryId,
                  status,
                  elapsedMs: 400,
                  rowsSeen: "1",
                  message: "Done",
                  session: { ...session },
                  result: descriptor(),
                  messages: [],
                  messagesTruncated: false,
                });
              };
            });
          }
          if (command === "session_snapshot") return { ...session };
          if (command === "result_progress")
            return {
              resultId: queryId,
              status,
              rowCounts: [1],
              rowsRetained: 1,
              retainedBytes: 128,
              limitReason: null,
            };
          if (command === "result_descriptor") return descriptor();
          if (command === "result_viewport")
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: [
                ["1", "Ada"]
                  .slice(args.columnStart, args.columnStart + args.columnCount)
                  .map((text) => ({
                    text,
                    isNull: false,
                    truncated: false,
                    encoding: "utf8",
                  })),
              ],
            };
          if (command === "metadata_relation") {
            relationReads++;
            return {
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
            };
          }
          if (command === "result_copy_range")
            return [[{ data: "1", isNull: false, encoding: "utf8" }]];
          if (command === "result_row_version")
            return { tableOid: "16384", xmin: "8", ctid: "(0,1)" };
          return null;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByRole("tab", { name: "orders" }).click();
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(
    page.getByRole("gridcell", { name: "Row 1, name" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__editProgress.relationReads()),
  ).toBe(0);
  await page.evaluate(() => (window as any).__editProgress.finish());
  await expect(page.locator(".output-status")).toContainText("1 row");
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__editProgress.relationReads()),
    )
    .toBe(1);
  await expect(page.getByRole("group", { name: "Result pages" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Load data" })).toHaveCount(0);
  await page.getByRole("gridcell", { name: "Row 1, name" }).dblclick();
  await expect(page.getByRole("textbox", { name: "Edit name" })).toBeVisible();
});
