import { chooseConnection } from "./chooseConnection";
import { test, expect, type Page } from "@playwright/test";
import type { CommandArgs, CommandResult } from "../../src/ipc/commands";
import type { Engine } from "../../src/ipc/generated/Engine";
import { installNativeMock } from "./nativeMock";

type TrackedCommand =
  | "execute_query"
  | "reveal_query_export"
  | "export_query"
  | "export_result_csv"
  | "export_result_json"
  | "result_find"
  | "result_copy_range"
  | "result_viewport"
  | "sort_result_rows";

type ResultCall = {
  [C in TrackedCommand]: { command: C } & CommandArgs<C>;
}[TrackedCommand];

interface ResultFixture {
  calls: ResultCall[];
  copiedText: () => string;
  finishFullExport: (value: CommandResult<"export_query">) => void;
  jsonCell?: { text: string; chunked?: boolean };
  holdCells?: boolean;
  heldCells: (() => void)[];
  numericSummary?: boolean;
  fitFixture?: boolean;
  holdSort?: boolean;
  finishSort?: () => void;
}

declare global {
  interface Window {
    __resultFixture: ResultFixture;
  }
}

async function fixture(page: Page, engine: Engine = "postgresql") {
  const install = (engine: Engine) => {
    let clipboard = "";
    let finishFullExport:
      ((value: CommandResult<"export_query">) => void) | undefined;
    const state: ResultFixture = {
      calls: [],
      copiedText: () => clipboard,
      finishFullExport: (value) => finishFullExport?.(value),
      heldCells: [],
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          clipboard = value;
        },
        write: async (items: ClipboardItem[]) => {
          clipboard = await (await items[0]!.getType("text/plain")).text();
        },
      },
    });
    const descriptors = new Map<string, CommandResult<"result_descriptor">>();
    const chartResults = new Set<string>();
    const profiles = [
      {
        ...window.__nativeProfileDefaults,
        id: "p",
        name: "Result fixture",
        engine,
        host: "localhost",
        port: 5432,
        database: "test",
        username: "test",
        targetKey: "result-fixture-route",
        tlsMode: "disable" as const,
        connectTimeoutSeconds: 10,
        queryTimeoutSeconds: 30,
        hasPassword: false,
      },
    ];
    const session: CommandResult<"execute_query">["session"] = {
      profileId: "p",
      engine,
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: ["manualTransactions"],
      searchPath: null,
      currentDatabase: null,
    };
    Object.assign(window, {
      isTauri: true,
      __resultFixture: state,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          query_safety: () => [],
          list_connections: () => profiles,
          execute_query: (args) => {
            state.calls.push({ command: "execute_query", ...args });
            const failed = args.sql.includes("bad_name");
            const limited = args.sql.includes("limited_result");
            const chart = args.sql.includes("chart_fixture");
            const result: CommandResult<"result_descriptor"> = {
              resultId: args.queryId,
              tableNodeId:
                args.sql === "SELECT * FROM results" ? "test-table" : null,
              status: failed ? "failed" : limited ? "truncated" : "completed",
              rowsRetained: 100000,
              retainedBytes: 1024,
              limitReason: limited ? "row_limit" : null,
              sets: [
                {
                  rowVersions: false,
                  rowCount: 100000,
                  columns: Array.from({ length: 1000 }, (_, i) => ({
                    name:
                      i === 0
                        ? "exact_id"
                        : i === 4 && state.fitFixture
                          ? "x"
                          : `column_${i}`,
                    nativeType:
                      i === 0
                        ? "UInt64"
                        : i === 1 && state.numericSummary
                          ? "Array(Int64)"
                          : i === 2 && state.jsonCell?.chunked
                            ? "jsonb"
                            : i === 4 && state.fitFixture
                              ? "Array(Tuple(UInt64, Nullable(String)))"
                              : "String",
                    nativeTypeId: null,
                    typeModifier: null,
                    nullable: true,
                    representation: "textOrBinary",
                  })),
                },
                {
                  rowVersions: false,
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
                {
                  rowVersions: false,
                  rowCount: 2,
                  columns: ["first", "second"].map((name) => ({
                    name,
                    nativeType: "text",
                    nativeTypeId: 25,
                    typeModifier: -1,
                    nullable: true,
                    representation: "textOrBinary",
                  })),
                },
              ],
            };
            if (chart) {
              chartResults.add(args.queryId);
              result.rowsRetained = 6;
              result.sets[0]!.rowCount = 4;
              result.sets[0]!.columns = result.sets[0]!.columns.slice(0, 3);
              for (const [index, column] of result.sets[0]!.columns.entries()) {
                column.name = ["amount", "region", "quantity"][index]!;
                column.nativeType = index === 1 ? "String" : "Int32";
              }
              result.sets[2]!.columns[1]!.nativeType = "integer";
            }
            descriptors.set(args.queryId, result);
            const position = failed
              ? Array.from(args.sql.slice(0, args.sql.indexOf("bad_name")))
                  .length + 1
              : null;
            return {
              queryId: args.queryId,
              status: failed ? "failed" : limited ? "truncated" : "completed",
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
                ...(args.sql.includes("missing_table")
                  ? [
                      {
                        kind: "error" as const,
                        text: "relation missing_table does not exist",
                        sqlState: "42P01",
                        position:
                          Array.from(args.sql.split("missing_table")[0]!)
                            .length + 1,
                        truncated: false,
                      },
                    ]
                  : []),
              ],
              messagesTruncated: false,
              analysisAvailable: false,
            };
          },
          result_descriptor: ({ resultId }) => {
            const descriptor = descriptors.get(resultId);
            if (!descriptor)
              throw new Error(`Unknown fixture result: ${resultId}`);
            return descriptor;
          },
          result_viewport: (args) => {
            state.calls.push({ command: "result_viewport", ...args });
            const chart = chartResults.has(args.resultId);
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: Array.from({ length: args.rowCount }, (_, r) =>
                Array.from({ length: args.columnCount }, (_, c) => ({
                  text: chart
                    ? ((args.setIndex === 2
                        ? [
                            ["North", "18"],
                            ["West", "5"],
                          ]
                        : [
                            ["10", "North", "2"],
                            ["15", "West", "3"],
                            ["5", "North", "1"],
                            ["", "West", "4"],
                          ])[args.rowStart + r]?.[args.columnStart + c] ?? "")
                    : state.fitFixture && args.columnStart + c === 900
                      ? "A wide value held only in the pinned column cache"
                      : args.rowStart + r === 5000 &&
                          [3, 4].includes(args.columnStart + c)
                        ? `needle ${args.columnStart + c}`
                        : args.columnStart + c === 0
                          ? "18446744073709551615"
                          : args.rowStart + r === 0 &&
                              args.columnStart + c === 2
                            ? "long prefix"
                            : // A value no default column width can show, in the
                              // script the user's own titles are written in.
                              args.columnStart + c === 1 &&
                                args.rowStart + r > 0
                              ? "Запрос на недавно зарегистрированные устройства"
                              : `r${args.rowStart + r}c${args.columnStart + c}`,
                  isNull: chart
                    ? args.rowStart + r === 3 && args.columnStart + c === 0
                    : args.rowStart + r === 0 && args.columnStart + c === 1,
                  truncated:
                    !chart &&
                    args.rowStart + r === 0 &&
                    args.columnStart + c === 2,
                  encoding: "utf8" as const,
                })),
              ),
            };
          },
          result_cell: (args) => {
            const json = state.jsonCell;
            if (json && args.columnIndex === 2) {
              const data = json.chunked
                ? json.text.slice(0, 65_536)
                : json.text;
              return {
                data,
                encoding: "utf8",
                isNull: false,
                offset: 0,
                nextOffset: data.length,
                totalBytes: json.text.length,
              };
            }
            const response: CommandResult<"result_cell"> = {
              data:
                args.offset === 0 ? "First exact page 🙂" : "Second exact page",
              encoding: "utf8",
              isNull: args.columnIndex === 1,
              offset: args.offset,
              nextOffset: args.offset === 0 ? 65536 : 70000,
              totalBytes: 70000,
            };
            if (!state.holdCells) return response;
            return new Promise((resolve) => {
              const data = `column-${args.columnIndex}`;
              state.heldCells.push(() =>
                resolve({
                  ...response,
                  isNull: false,
                  data,
                  nextOffset: data.length,
                  totalBytes: data.length,
                }),
              );
            });
          },
          result_copy_cell: ({ column }) => {
            const json = state.jsonCell;
            if (!json?.chunked || column !== 2)
              throw new Error(
                "No full value is configured for this fixture cell.",
              );
            return {
              data: json.text,
              encoding: "utf8",
              isNull: false,
              offset: 0,
              nextOffset: json.text.length,
              totalBytes: json.text.length,
            };
          },
          result_copy_range: (args) => {
            if (state.numericSummary) {
              state.calls.push({ command: "result_copy_range", ...args });
              if (args.columnStart !== 0 || args.columnEnd !== 1)
                throw "This selection includes a large text cell.";
              return Array.from({ length: args.rowEnd - args.rowStart }, () => [
                { data: "12", isNull: false, encoding: "utf8" },
              ]);
            }
            if (
              (args.rowEnd - args.rowStart) *
                (args.columnEnd - args.columnStart) >
              10_000
            )
              throw "Select at most 10,000 retained cells to copy.";
            return Array.from({ length: args.rowEnd - args.rowStart }, (_, r) =>
              Array.from(
                { length: args.columnEnd - args.columnStart },
                (_, c) => ({
                  data: `exact-r${args.rowStart + r}c${args.columnStart + c}`,
                  isNull: args.rowStart + r === 0 && args.columnStart + c === 1,
                  encoding: "utf8",
                }),
              ),
            );
          },
          export_result_csv: (args) => {
            state.calls.push({ command: "export_result_csv", ...args });
            return {
              status: "saved",
              rowsExported: 100000,
              incomplete: false,
              resultStatus: "completed",
              renamedKeys: 0,
            };
          },
          export_result_json: (args) => {
            state.calls.push({ command: "export_result_json", ...args });
            return {
              status: "saved",
              rowsExported: 100000,
              incomplete: false,
              resultStatus: "completed",
              // Only the JSON document has keys that can collide.
              renamedKeys: 2,
            };
          },
          reveal_query_export: (args) => {
            state.calls.push({ command: "reveal_query_export", ...args });
          },
          export_query: (args) => {
            state.calls.push({ command: "export_query", ...args });
            return new Promise((resolve) => {
              finishFullExport = resolve;
            });
          },
          query_export_progress: () => ({
            stage: "writing",
            rows: 250000,
            bytes: 5242880,
            cancelling: false,
          }),
          cancel_query_export: () => {
            finishFullExport?.({ status: "cancelled", rowsExported: 0 });
          },
          session_snapshot: () => session,
          // Seven cells hold "needle"; the one after row 5,000 is the second.
          result_find: (args) => {
            state.calls.push({ command: "result_find", ...args });
            return args.term === "needle"
              ? { row: 5000, column: 3, index: 2, matches: 7 }
              : null;
          },
          sort_result_rows: (args) => {
            state.calls.push({ command: "sort_result_rows", ...args });
            if (state.holdSort) {
              return new Promise<void>((resolve) => {
                state.finishSort = resolve;
              });
            }
          },
          set_result_limits: () => {},
          set_result_active: () => {},
          release_result: () => {},
          close_session: () => {},
          close_session_keep_results: () => {},
        }),
      },
    });
  };
  await installNativeMock(page, install, engine);
  await page.goto("/");
  await chooseConnection(page, "p");
}
test("restored console keeps its original connection route", async ({
  page,
}) => {
  await fixture(page);
  await page.locator(".cm-content").fill("SELECT 1;");
  await page.reload();
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "p",
  );
  await expect(page.locator(".cm-content")).toHaveText("SELECT 1;");
});
async function run(page: Page, sql = "select synthetic_results") {
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}

test("full query export writes separately from the retained result and can be canceled", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ interfaceScale: 150 }),
    );
  });
  await fixture(page);
  await page.locator(".cm-content").fill("select * from million_rows;");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Export scope" });
  const menuBounds = (await menu.boundingBox())!;
  expect(menuBounds.x).toBeGreaterThanOrEqual(0);
  expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(900);
  await page
    .getByRole("menuitem", {
      name: "Execute query and export all rows…",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "Choose file…" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "250 000 rows" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls.find(
        (call) => call.command === "export_query",
      ),
    ),
  ).toMatchObject({
    profileId: "p",
    sql: "select * from million_rows;",
  });
  await page.getByRole("button", { name: "Cancel export" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Export canceled." }),
  ).toBeVisible();
});

test("pinned limited result exports its own query after a later run", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select limited_result");
  await page.getByRole("button", { name: "Pin result" }).click();
  await run(page, "select a_different_query");
  await page
    .getByRole("tablist", { name: "Query result tabs" })
    .getByRole("tab")
    .first()
    .click();
  await page
    .locator(".result-summary")
    .getByRole("link", { name: "Execute query and export all rows" })
    .click();
  await page.getByRole("button", { name: "Choose file…" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__resultFixture.calls.find(
          (call) => call.command === "export_query",
        ),
      ),
    )
    .toMatchObject({ sql: "select limited_result", profileId: "p" });
});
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
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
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
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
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
          window.__resultFixture.calls
            .filter((c) => c.command === "result_viewport")
            .at(-1)?.columnStart,
      ),
    )
    .toBeGreaterThan(100);
  expect(await grid.getByRole("gridcell").count()).toBeLessThan(600);
  const calls = await page.evaluate(() =>
    window.__resultFixture.calls.filter((c) => c.command === "result_viewport"),
  );
  for (const c of calls) {
    expect(c.rowCount * c.columnCount).toBeLessThanOrEqual(2048);
    expect(c.rowCount).toBeLessThanOrEqual(200);
    expect(c.columnCount).toBeLessThanOrEqual(64);
  }
  // The one menu chooses the action without a permanent format field.
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Loaded rows as CSV…" }).click();
  await expect(page.getByText("Exported 100 000 rows.")).toBeVisible();
  // The same status line, and the renaming a JSON document had to do is
  // stated rather than left for the reader to discover in the file.
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Loaded rows as JSON…" }).click();
  await expect(
    page.getByText(
      "Exported 100 000 rows. 2 duplicate or empty column names were renamed.",
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls
        .filter((c) => String(c.command).startsWith("export_result"))
        .map((c) => c.command),
    ),
  ).toEqual(["export_result_csv", "export_result_json"]);
  await page
    .getByRole("tablist", { name: "Query result tabs" })
    .getByRole("tab")
    .nth(1)
    .click();
  await expect(page.getByText("No rows returned")).toBeVisible();
  await grid.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
});

test("discards late inspector responses across cell changes and query replacement", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  await page.evaluate(() => {
    window.__resultFixture.holdCells = true;
  });
  await page.getByRole("gridcell").nth(0).click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.heldCells.length))
    .toBe(1);
  await page.getByRole("gridcell").nth(1).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.heldCells.length))
    .toBe(2);
  await page.evaluate(() => window.__resultFixture.heldCells[1]());
  await expect(page.getByLabel("Exact cell value")).toHaveText("column-1");
  const inspector = page.getByLabel("Value inspector", { exact: true });
  const resize = page.getByRole("separator", {
    name: "Resize value inspector",
  });
  const width = () =>
    inspector.evaluate((element) => element.getBoundingClientRect().width);
  const defaultWidth = await width();
  await resize.press("ArrowLeft");
  await expect.poll(width).toBeGreaterThan(defaultWidth);
  const resizedWidth = await width();
  await page.evaluate(() => window.__resultFixture.heldCells[0]());
  await expect(page.getByLabel("Exact cell value")).toHaveText("column-1");
  await page.getByRole("gridcell").nth(2).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.heldCells.length))
    .toBe(3);
  await page.getByRole("button", { name: "Run query" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.heldCells.length))
    .toBe(4);
  await expect(inspector).toBeVisible();
  await expect.poll(width).toBe(resizedWidth);
  await page.evaluate(() => window.__resultFixture.heldCells[2]());
  await expect(inspector.getByLabel("Exact cell value")).toHaveCount(0);
  await page.evaluate(() => window.__resultFixture.heldCells[3]());
  await expect(inspector.getByLabel("Exact cell value")).toHaveText("column-0");
  await expect(
    inspector.getByRole("button", { name: /(?:Previous|Next) part/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("gridcell").first()).toHaveText(
    "18446744073709551615",
  );
});

test("cancelling export options does not rerun the query", async ({ page }) => {
  await fixture(page);
  await page.locator(".cm-content").fill("select 1;");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("menuitem", {
      name: "Execute query and export all rows…",
      exact: true,
    })
    .click();
  await page
    .getByRole("dialog", { name: "Execute query and export all rows" })
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls.some(
        (call) => call.command === "export_query",
      ),
    ),
  ).toBe(false);
});

test("toolbar export saves loaded rows without executing another query", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select 1");
  const callsBefore = await page.evaluate(
    () =>
      window.__resultFixture.calls.filter(
        (call) => call.command === "execute_query",
      ).length,
  );
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Loaded rows as CSV…", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__resultFixture.calls.some(
          (call) => call.command === "export_result_csv",
        ),
      ),
    )
    .toBe(true);
  expect(
    await page.evaluate(
      () =>
        window.__resultFixture.calls.filter(
          (call) => call.command === "execute_query",
        ).length,
    ),
  ).toBe(callsBefore);
});

test("parameters run against the template's connection without rewriting the editor", async ({
  page,
}) => {
  await fixture(page);
  const sql = "SELECT :id::integer, $1, :id, ':ignored'";
  await run(page, sql);
  const dialog = page.getByRole("dialog", { name: "Query parameters" });
  await expect(dialog).toBeVisible();
  const value = dialog.getByLabel(":id", { exact: true });
  await expect.soft(value).toBeFocused();
  await value.fill("42");
  await dialog.getByLabel("Type for :id").selectOption("number");
  await expect(value).toHaveValue("42");
  await dialog.getByLabel("Type for $1").selectOption("null");
  await dialog.getByRole("button", { name: "Run query" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".cm-content")).toHaveText(sql);
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__resultFixture.calls.find(
          (call) => call.command === "execute_query",
        ),
      ),
    )
    .toMatchObject({
      sql: "SELECT (42)::integer, (NULL), (42), ':ignored'",
      historySql: sql,
    });
});
