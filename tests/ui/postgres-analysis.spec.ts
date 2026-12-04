import { chooseConnection } from "./chooseConnection";
import { installNativeMock } from "./nativeMock";
import { expect, test } from "@playwright/test";

test("PostgreSQL analysis runs only on request and marks the slowest own-time node", async ({
  page,
}) => {
  await installNativeMock(page, () => {
    const calls: Array<{ command: string; [key: string]: unknown }> = [];
    let analysisRuns = 0;
    Object.assign(window, {
      isTauri: true,
      __pgAnalysisCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [
              {
                ...window.__nativeProfileDefaults,
                id: "pg",
                name: "Postgres",
                engine: "postgresql" as const,
                host: "localhost",
                port: 5432,
                database: "app",
                username: "postgres",
                tlsMode: "disable" as const,
                connectTimeoutSeconds: 10,
                queryTimeoutSeconds: 30,
                hasPassword: false,
              },
            ],
            execute_query: (args) => ({
              queryId: args.queryId,
              status: "truncated" as const,
              elapsedMs: 30,
              rowsSeen: "1",
              message: "Query completed.",
              analysisAvailable: true,
              session: {
                currentDatabase: null,
                profileId: "pg",
                engine: "postgresql" as const,
                activity: "idle" as const,
                transaction: "none" as const,
                affinity: "unknown" as const,
                connected: true,
                queryId: null,
                transactionStartedAt: null,
                capabilities: ["sessionState", "cancellation"],
                searchPath: ["public"],
              },
              result: {
                tableNodeId: null,
                resultId: args.queryId,
                status: "truncated" as const,
                sets: [{ rowVersions: false, columns: [], rowCount: 1 }],
                rowsRetained: 1,
                retainedBytes: 8,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            }),
            analyze_postgres_query: () => {
              analysisRuns++;
              if (analysisRuns === 2) throw new Error("Plan failed");
              return [
                {
                  Plan: {
                    "Node Type": "Nested Loop",
                    "Actual Total Time": 20,
                    "Actual Loops": 1,
                    "Actual Rows": 5,
                    Plans: [
                      {
                        "Node Type": "Seq Scan",
                        "Relation Name": "orders",
                        "Actual Total Time": 5,
                        "Actual Loops": 1,
                        "Actual Rows": 5,
                      },
                      {
                        "Node Type": "Index Scan",
                        "Index Name": "items_order_idx",
                        "Actual Total Time": 2,
                        "Actual Loops": 5,
                        "Actual Rows": 1,
                        "Shared Hit Blocks": 12,
                      },
                    ],
                  },
                  "Planning Time": 0.4,
                  "Execution Time": 21,
                },
              ];
            },
          },
          {
            onInvoke: (command, args) => {
              if (command !== "query_safety") calls.push({ command, ...args });
            },
          },
        ),
      },
    });
  });

  await page.goto("/");
  await chooseConnection(page, "pg");
  await page.locator(".cm-content").fill("SELECT * FROM orders");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("tab", { name: "Analysis" }).click();
  const panel = page.getByRole("tabpanel", { name: "PostgreSQL analysis" });
  await expect(panel).toContainText("runs the query again");
  await expect(panel).toContainText("external effects");
  await expect(panel).toContainText("30 seconds");
  await expect(panel).toContainText("truncated");
  const callsBefore = await page.evaluate(
    () => (window as any).__pgAnalysisCalls,
  );
  expect(
    callsBefore.filter(
      (call: any) => call.command === "analyze_postgres_query",
    ),
  ).toHaveLength(0);

  await page.locator(".cm-content").fill("SELECT * FROM other_table");
  await panel.getByRole("button", { name: "Run EXPLAIN ANALYZE" }).click();
  const tree = panel.getByRole("tree", { name: "Execution plan" });
  await expect(tree.getByRole("treeitem")).toHaveCount(3);
  await expect(
    tree.getByRole("treeitem", { name: /Index Scan using items_order_idx/ }),
  ).toContainText("Slowest node");
  await expect(panel).toContainText("21 ms");
  await expect(tree.getByRole("progressbar").first()).toBeVisible();
  await tree
    .getByRole("button", { name: /Collapse / })
    .first()
    .click();
  await expect(tree.getByRole("treeitem")).toHaveCount(1);
  await tree.getByRole("button", { name: /Expand / }).click();
  await expect(tree.getByRole("treeitem")).toHaveCount(3);
  await expect(panel.getByRole("button", { name: "Copy plan" })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__pgAnalysisCalls);
  const executed = calls.find((call: any) => call.command === "execute_query");
  const analyzed = calls.filter(
    (call: any) => call.command === "analyze_postgres_query",
  );
  expect(analyzed).toHaveLength(1);
  expect(analyzed[0].queryId).toBe(executed.queryId);
  expect(analyzed[0].tabId).toBe(executed.tabId);

  await panel.getByRole("button", { name: "Run EXPLAIN ANALYZE" }).click();
  await expect(panel.getByRole("alert")).toContainText("Plan failed");
  await expect(tree).toHaveCount(0);
});
