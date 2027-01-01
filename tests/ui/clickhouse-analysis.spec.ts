import { chooseConnection } from "./chooseConnection";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

async function nativeClickHouse(page: Page) {
  await installNativeMock(page, () => {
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
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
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
        }),
      },
    });
  });
  await page.goto("/");
  await chooseConnection(page, "ch");
}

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
