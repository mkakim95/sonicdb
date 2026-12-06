import { chooseConnection } from "./chooseConnection";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

async function nativeClickHouse(page: Page) {
  await installNativeMock(page, () => {
    const calls: Array<{ command: string; [key: string]: unknown }> = [];
    let analysisLoads = 0;
    let scriptResult = false;
    const columns = [
      {
        name: "value",
        nativeType: "UInt64",
        nativeTypeId: null,
        typeModifier: null,
        nullable: false,
        representation: "textOrBinary" as const,
      },
    ];
    const profiles = [
      {
        ...window.__nativeProfileDefaults,
        id: "ch",
        name: "Analytics",
        engine: "clickhouse" as const,
        host: "localhost",
        port: 8123,
        database: "analytics",
        username: "default",
        tlsMode: "disable" as const,
        connectTimeoutSeconds: 10,
        queryTimeoutSeconds: 30,
        hasPassword: false,
      },
    ];
    Object.assign(window, {
      isTauri: true,
      __analysisCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => profiles,
            execute_query: (args) => {
              const script = String(args.sql).includes(";");
              scriptResult = script;
              const failed = String(args.sql).includes("bad_name");
              return {
                queryId: args.queryId,
                status: failed ? ("failed" as const) : ("completed" as const),
                analysisAvailable: !script && !failed,
                elapsedMs: 24,
                rowsSeen: script ? "2" : "1",
                message: failed
                  ? "Statement 3 of 3: ClickHouse rejected the query (code 47). Script stopped."
                  : script
                    ? "Script completed: 2 statements."
                    : "Query completed.",
                session: {
                  searchPath: null,
                  profileId: "ch",
                  engine: "clickhouse" as const,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "unknown" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState", "cancellation"],
                  currentDatabase: "analytics",
                },
                result: {
                  tableNodeId: null,
                  resultId: args.queryId,
                  status: failed ? ("failed" as const) : ("completed" as const),
                  sets: script
                    ? [
                        { rowVersions: false, columns, rowCount: 1 },
                        { rowVersions: false, columns, rowCount: 1 },
                      ]
                    : [{ rowVersions: false, columns, rowCount: 1 }],
                  rowsRetained: script ? 2 : 1,
                  retainedBytes: 8,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
              };
            },
            result_viewport: (args) => ({
              rowStart: 0,
              columnStart: 0,
              rows: [
                [
                  {
                    text: String(
                      scriptResult ? (args.setIndex === 1 ? 8 : 7) : 1,
                    ),
                    isNull: false,
                    truncated: false,
                    encoding: "utf8" as const,
                  },
                ],
              ],
            }),
            analyze_clickhouse_query: () => {
              analysisLoads++;
              return {
                metrics:
                  analysisLoads === 1
                    ? null
                    : {
                        durationMs: "12",
                        readRows: "12345",
                        readBytes: "67890",
                        memoryBytes: "987654",
                      },
                metricsNote:
                  analysisLoads === 1
                    ? "Metrics are not in system.query_log yet."
                    : null,
                metricsPending: analysisLoads === 1,
                plan: [
                  "Expression (Projection)",
                  "  Union",
                  "    ReadFromMergeTree (analytics.events)",
                  "    Indexes:",
                  "      PrimaryKey",
                  "        Keys:",
                  "          event_id",
                  "        Granules: 1/8",
                  "    ReadFromStorage (analytics.archive)",
                ].join("\n"),
                planNote: null,
              };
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
  await chooseConnection(page, "ch");
}

test("ClickHouse analysis shows query-log metrics and EXPLAIN for the selected query", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await page.locator(".cm-content").fill("SELECT count() FROM events");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".output-status")).toContainText("1 row");
  const analysis = page.getByRole("tab", { name: "Analysis" });
  await analysis.click();
  const panel = page.getByRole("tabpanel", { name: "ClickHouse analysis" });
  await expect(panel).toContainText("Metrics are not in system.query_log yet.");
  await expect(panel.getByText("ReadFromMergeTree")).toHaveCount(1);
  await expect(panel).toContainText("12 345", { timeout: 5_000 });
  await expect(panel).toContainText("66.3 KiB");
  await expect(panel).toContainText("964.5 KiB");
  await expect(panel).toContainText("ReadFromMergeTree");
  await panel.getByRole("button", { name: "Graph", exact: true }).click();
  const graph = panel.getByRole("region", { name: "Execution plan graph" });
  const inputs = graph
    .getByRole("listitem")
    .filter({
      has: page.getByRole("article", { name: "Union", exact: true }),
    })
    .last();
  const scan = inputs.getByRole("article", {
    name: "ReadFromMergeTree (analytics.events)",
  });
  await expect(scan).toContainText("PrimaryKey");
  await expect(scan).toContainText("Granules: 1/8");
  await expect(
    inputs.getByRole("article", { name: /ReadFromStorage/ }),
  ).toBeVisible();
  await expect(graph.getByRole("article")).toHaveCount(4);
  await panel.getByRole("button", { name: "Text", exact: true }).click();
  await expect(panel.getByText("EXPLAIN plan", { exact: true })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__analysisCalls);
  const executed = calls.find((call: any) => call.command === "execute_query");
  expect(
    calls.filter((call: any) => call.command === "execute_query"),
  ).toHaveLength(1);
  const analyzed = calls.filter(
    (call: any) => call.command === "analyze_clickhouse_query",
  );
  expect(analyzed).toHaveLength(2);
  for (const call of analyzed) {
    expect(call.queryId).toBe(executed.queryId);
    expect(call.tabId).toBe(executed.tabId);
  }
});

test("ClickHouse Entire script shows separate selectable results and no single-query analysis", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await page
    .locator(".cm-content")
    .fill("SELECT 7 AS value; SELECT 8 AS value;");
  await page.getByRole("button", { name: "Run options" }).click();
  await page.getByRole("menuitem", { name: "Entire script" }).click();
  await expect(page.locator(".output-status")).toContainText("2 rows");
  const results = page.getByRole("tablist", { name: "Query result tabs" });
  await expect(results.getByRole("tab")).toHaveCount(2);
  await results.getByRole("tab").nth(1).click();
  await expect(page.getByRole("gridcell", { name: "Row 1, value" })).toHaveText(
    "8",
  );
  await expect(
    page.getByRole("tab", { name: "Analysis", exact: true }),
  ).toBeDisabled();
});

test("ClickHouse script failure keeps earlier result SQL and displays the stopped statement", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await page
    .locator(".cm-content")
    .fill("SELECT 7 AS value; SELECT 8 AS value; SELECT bad_name;");
  await page.getByRole("button", { name: "Run options" }).click();
  await page.getByRole("menuitem", { name: "Entire script" }).click();
  await expect(page.locator(".result-summary")).toContainText(
    "Statement 3 of 3",
  );
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  const results = page.getByRole("tablist", { name: "Query result tabs" });
  await expect(results.getByRole("tab")).toHaveCount(2);
  await expect(results.getByRole("tab").nth(1)).toHaveAttribute(
    "title",
    "SELECT 8 AS value;",
  );
  await results.getByRole("tab").nth(1).click();
  await expect(page.getByRole("gridcell", { name: "Row 1, value" })).toHaveText(
    "8",
  );
});
