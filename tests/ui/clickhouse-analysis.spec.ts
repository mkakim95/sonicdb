import { expect, test } from "@playwright/test";

test("ClickHouse analysis shows query-log metrics and EXPLAIN for the selected query", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: Array<{ command: string; [key: string]: unknown }> = [];
    let analysisLoads = 0;
    const columns = [
      {
        name: "value",
        nativeType: "UInt64",
        nativeTypeId: null,
        typeModifier: null,
        nullable: false,
        representation: "textOrBinary",
      },
    ];
    const profiles = [
      {
        id: "ch",
        name: "Analytics",
        engine: "clickhouse",
        host: "localhost",
        port: 8123,
        database: "analytics",
        username: "default",
        tlsMode: "disable",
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
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "query_safety") return [];
          calls.push({ command, ...args });
          if (command === "list_connections") return profiles;
          if (command === "execute_query")
            return {
              queryId: args.queryId,
              status: "completed",
              elapsedMs: 24,
              rowsSeen: "1",
              message: "Query completed.",
              session: {
                profileId: "ch",
                engine: "clickhouse",
                activity: "idle",
                transaction: "none",
                affinity: "unknown",
                connected: true,
                queryId: null,
                transactionStartedAt: null,
                capabilities: ["sessionState", "cancellation"],
                currentDatabase: "analytics",
              },
              result: {
                resultId: args.queryId,
                status: "completed",
                sets: [{ columns, rowCount: 1 }],
                rowsRetained: 1,
                retainedBytes: 8,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            };
          if (command === "result_viewport")
            return {
              rowStart: 0,
              columnStart: 0,
              rows: [
                [
                  {
                    text: "1",
                    isNull: false,
                    truncated: false,
                    encoding: "utf8",
                  },
                ],
              ],
            };
          if (command === "analyze_clickhouse_query") {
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
              plan: "ReadFromMergeTree\n  Indexes: PrimaryKey",
              planNote: null,
            };
          }
          return null;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption("ch");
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
  const calls = await page.evaluate(() => (window as any).__analysisCalls);
  const executed = calls.find((call: any) => call.command === "execute_query");
  const analyzed = calls.filter(
    (call: any) => call.command === "analyze_clickhouse_query",
  );
  expect(analyzed).toHaveLength(2);
  for (const call of analyzed) {
    expect(call.queryId).toBe(executed.queryId);
    expect(call.tabId).toBe(executed.tabId);
  }
});
