import { test, expect, type Page } from "@playwright/test";
async function fixture(page: Page) {
  await page.addInitScript(() => {
    const calls: any[] = [];
    const descriptors: Record<string, any> = {};
    const profiles = [
      {
        id: "p",
        name: "Result fixture",
        engine: "postgresql",
        host: "localhost",
        port: 5432,
        database: "test",
        username: "test",
        tlsMode: "disable",
        connectTimeoutSeconds: 10,
        queryTimeoutSeconds: 30,
        hasPassword: false,
      },
    ];
    const session = {
      profileId: "p",
      engine: "postgresql",
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: ["manualTransactions"],
    };
    Object.assign(window, {
      isTauri: true,
      __resultCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: any = {}) => {
          calls.push({ command, ...args });
          if (command === "list_connections") return profiles;
          if (command === "execute_query") {
            const failed = args.sql.includes("bad_name");
            const result = {
              resultId: args.queryId,
              status: failed ? "failed" : "completed",
              rowsRetained: 100000,
              retainedBytes: 1024,
              limitReason: null,
              sets: [
                {
                  rowCount: 100000,
                  columns: Array.from({ length: 1000 }, (_, i) => ({
                    name: i === 0 ? "exact_id" : `column_${i}`,
                    nativeType: i === 0 ? "UInt64" : "String",
                    nativeTypeId: null,
                    typeModifier: null,
                    nullable: true,
                    representation: "textOrBinary",
                  })),
                },
                {
                  rowCount: 0,
                  columns: [
                    {
                      name: "empty",
                      nativeType: "text",
                      nativeTypeId: 25,
                      typeModifier: -1,
                      nullable: null,
                      representation: "textOrBinary",
                    },
                  ],
                },
              ],
            };
            descriptors[args.queryId] = result;
            const position = failed
              ? Array.from(args.sql.slice(0, args.sql.indexOf("bad_name")))
                  .length + 1
              : null;
            return {
              queryId: args.queryId,
              status: failed ? "failed" : "completed",
              elapsedMs: 7,
              rowsSeen: "100000",
              message: failed ? "Query failed." : "Query completed.",
              session,
              result,
              messages: [
                {
                  kind: failed ? "error" : "notice",
                  text: failed
                    ? "column bad_name does not exist"
                    : "NOTICE: synthetic result",
                  sqlState: failed ? "42703" : null,
                  position,
                  truncated: false,
                },
              ],
              messagesTruncated: false,
            };
          }
          if (command === "result_descriptor")
            return descriptors[args.resultId];
          if (command === "result_viewport")
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: Array.from({ length: args.rowCount }, (_, r) =>
                Array.from({ length: args.columnCount }, (_, c) => ({
                  text:
                    args.columnStart + c === 0
                      ? "18446744073709551615"
                      : args.rowStart + r === 0 && args.columnStart + c === 2
                        ? "long prefix"
                        : `r${args.rowStart + r}c${args.columnStart + c}`,
                  isNull: args.rowStart + r === 0 && args.columnStart + c === 1,
                  truncated:
                    args.rowStart + r === 0 && args.columnStart + c === 2,
                  encoding: "utf8",
                })),
              ),
            };
          if (command === "result_cell")
            return {
              data:
                args.offset === 0 ? "First exact page 🙂" : "Second exact page",
              encoding: "utf8",
              isNull: args.columnIndex === 1,
              offset: args.offset,
              nextOffset: args.offset === 0 ? 65536 : 70000,
              totalBytes: 70000,
            };
          if (
            command === "export_result_csv" ||
            command === "export_result_json"
          )
            return {
              status: "saved",
              rowsExported: 100000,
              incomplete: false,
              resultStatus: "completed",
              // Only the JSON document has keys that can collide.
              renamedKeys: command === "export_result_json" ? 2 : 0,
            };
          if (command === "session_snapshot") return session;
          return null;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption("p");
}
async function run(page: Page, sql = "select synthetic_results") {
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}
test("virtualizes both dimensions, reads exact pages, selects empty sets and exports only via Rust", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await expect(grid.getByRole("gridcell").first()).toHaveText(
    "18446744073709551615",
  );
  await expect(grid.getByRole("gridcell").nth(1)).toHaveText("NULL");
  expect(await grid.getByRole("gridcell").count()).toBeLessThan(600);
  await grid.getByRole("gridcell").nth(2).click();
  await expect(page.getByLabel("Exact cell value")).toHaveText(
    "First exact page 🙂",
  );
  await page.getByRole("button", { name: "Next part" }).click();
  await expect(page.getByLabel("Exact cell value")).toHaveText(
    "Second exact page",
  );
  await expect(page.getByLabel("Exact cell value")).not.toContainText("First");
  await page.getByRole("button", { name: "Close value inspector" }).click();
  await grid.getByRole("gridcell").first().click();
  for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowDown");
  await expect(grid).toBeFocused();
  await expect(
    page.getByLabel("Value inspector", { exact: true }),
  ).toContainText("Row 21");
  await page.getByRole("button", { name: "Close value inspector" }).click();
  await grid.evaluate((e) => {
    e.scrollTop = 70000;
    e.scrollLeft = 100000;
  });
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (window as any).__resultCalls
            .filter((c: any) => c.command === "result_viewport")
            .at(-1)?.columnStart,
      ),
    )
    .toBeGreaterThan(100);
  expect(await grid.getByRole("gridcell").count()).toBeLessThan(600);
  const calls = await page.evaluate(() =>
    (window as any).__resultCalls.filter(
      (c: any) => c.command === "result_viewport",
    ),
  );
  for (const c of calls) {
    expect(c.rowCount * c.columnCount).toBeLessThanOrEqual(2048);
    expect(c.rowCount).toBeLessThanOrEqual(200);
    expect(c.columnCount).toBeLessThanOrEqual(64);
  }
  // One button; the format next to it says which file it writes.
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(page.getByText("Exported 100000 retained rows.")).toBeVisible();
  // The same status line, and the renaming a JSON document had to do is
  // stated rather than left for the reader to discover in the file.
  await page.getByLabel("Export format").selectOption("json");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(
    page.getByText(
      "Exported 100000 retained rows. 2 duplicate or empty column names were renamed.",
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      (window as any).__resultCalls
        .filter((c: any) => String(c.command).startsWith("export_result"))
        .map((c: any) => c.command),
    ),
  ).toEqual(["export_result_csv", "export_result_json"]);
  await page.getByLabel("Result set", { exact: true }).selectOption("1");
  await expect(page.getByText("0 rows returned · 1 columns")).toBeVisible();
  await grid.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
});
test("maps a selected Unicode SQL error into CodeMirror and clears it after edits", async ({
  page,
}) => {
  await fixture(page);
  const sql = "-- prefix\nSELECT '🙂Ж', bad_name";
  await page.locator(".cm-content").fill(sql);
  // Execute only line two; offsets returned by PostgreSQL start at this selection.
  await page.locator(".cm-content").press("End");
  await page.locator(".cm-content").press("Shift+Home");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByRole("tabpanel", { name: "Messages" })).toBeVisible();
  await expect(page.locator(".cm-query-error")).toHaveText("b");
  await page.getByRole("button", { name: "Go to error" }).click();
  await page.locator(".cm-content").press("ArrowRight");
  await page.locator(".cm-content").press("x");
  await expect(page.locator(".cm-query-error")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Go to error" }),
  ).toBeDisabled();
});
for (const colorScheme of ["light", "dark"] as const)
  test(`result inspector ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await fixture(page);
    await run(page);
    await page.getByRole("gridcell").nth(2).click();
    await expect(page.getByLabel("Exact cell value")).toBeVisible();
    await page.screenshot({
      path: `test-results/result-inspector-${colorScheme}.png`,
    });
  });

test("discards late inspector responses across cell changes and query replacement", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  await page.evaluate(() => {
    const w = window as any;
    const original = w.__TAURI_INTERNALS__.invoke;
    w.__heldCells = [];
    w.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      const response = await original(command, args);
      if (command !== "result_cell") return response;
      return new Promise((resolve) =>
        w.__heldCells.push(() =>
          resolve({
            ...response,
            isNull: false,
            data: `column-${args.columnIndex}`,
          }),
        ),
      );
    };
  });
  await page.getByRole("gridcell").nth(0).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__heldCells.length))
    .toBe(1);
  await page.getByRole("gridcell").nth(1).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__heldCells.length))
    .toBe(2);
  await page.evaluate(() => (window as any).__heldCells[1]());
  await expect(page.getByLabel("Exact cell value")).toHaveText("column-1");
  await page.evaluate(() => (window as any).__heldCells[0]());
  await expect(page.getByLabel("Exact cell value")).toHaveText("column-1");
  await page.getByRole("gridcell").nth(2).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__heldCells.length))
    .toBe(3);
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
  await page.evaluate(() => (window as any).__heldCells[2]());
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole("gridcell").first()).toHaveText(
    "18446744073709551615",
  );
});
