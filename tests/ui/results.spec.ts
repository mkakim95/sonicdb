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
test("keyboard runs and highlights the cursor statement, while Shift+Cmd+Enter runs all", async ({
  page,
}) => {
  await fixture(page);
  const editor = page.locator(".cm-content");
  await editor.fill("SELECT 1;\nDELETE FROM important;");
  await editor.press("Meta+Home");
  await editor.press("Meta+Enter");
  await expect(page.locator(".cm-query-executed")).toHaveText("SELECT 1;");
  await expect(page.locator(".cm-query-executed")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__resultFixture.calls
            .filter((c) => c.command === "execute_query")
            .at(-1)?.sql,
      ),
    )
    .toBe("SELECT 1;");
  await editor.press("Meta+Shift+Enter");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__resultFixture.calls
            .filter((c) => c.command === "execute_query")
            .at(-1)?.sql,
      ),
    )
    .toBe("SELECT 1;\nDELETE FROM important;");
});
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
test("result cells, rows and columns can be selected and copied in multiple formats", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.getByRole("gridcell", { name: "Row 1, exact_id" }).click();
  await grid
    .getByRole("gridcell", { name: "Row 2, column_1" })
    .click({ modifiers: ["Shift"] });
  await expect(grid.getByRole("gridcell", { selected: true })).toHaveCount(4);
  const focus = grid.getByRole("gridcell", { name: "Row 2, column_1" });
  const anchor = grid.getByRole("gridcell", { name: "Row 1, exact_id" });
  const selectionBorder = await anchor.evaluate(
    (cell) => getComputedStyle(cell).boxShadow,
  );
  await expect(focus).not.toHaveCSS("box-shadow", selectionBorder);
  await page.keyboard.press("Meta+c");
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toBe("exact-r0c0\tNULL\nexact-r1c0\texact-r1c1");
  await grid
    .getByRole("gridcell", { name: "Row 2, column_1" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as CSV" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toBe('"exact_id","column_1"\n"exact-r0c0",\n"exact-r1c0","exact-r1c1"');
  await grid
    .getByRole("gridcell", { name: "Row 2, column_1" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as JSON" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toContain('"column_1": null');
  await grid
    .getByRole("gridcell", { name: "Row 2, column_1" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as INSERT" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toContain('INSERT INTO "table_name" ("exact_id", "column_1") VALUES');
  await grid.getByRole("rowheader", { name: "Row 2" }).click();
  await expect(
    grid.getByRole("gridcell", { name: "Row 2, column_1" }),
  ).toHaveAttribute("aria-selected", "true");
  await grid.getByRole("button", { name: "Select column column_1" }).click();
  await expect(
    grid.getByRole("gridcell", { name: "Row 1, column_1" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    grid
      .getByRole("columnheader", { name: "column_1 String" })
      .getByRole("button", { name: "Select column column_1" }),
  ).toBeVisible();
  await page.keyboard.press("Meta+c");
  await expect(
    page.getByRole("alert").filter({
      hasText: "Select up to 10 000 cells to copy.",
    }),
  ).toBeVisible();
});

test("result grid exposes cell values and keeps the accessible focus on the active cell", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  const first = grid.getByRole("gridcell", {
    name: "Row 1, exact_id: 18446744073709551615",
    exact: true,
  });
  await grid.focus();
  await expect(first).toBeVisible();
  await expect(grid).toHaveAttribute(
    "aria-activedescendant",
    (await first.getAttribute("id"))!,
  );
  await page.keyboard.press("ArrowRight");
  const nullCell = grid.getByRole("gridcell", {
    name: "Row 1, column_1: NULL",
    exact: true,
  });
  await expect(grid).toBeFocused();
  await expect(nullCell).toHaveAttribute("aria-selected", "true");
  await expect(grid).toHaveAttribute(
    "aria-activedescendant",
    (await nullCell.getAttribute("id"))!,
  );
  await page.keyboard.press("Control+End");
  await expect(grid.locator(".grid-cell-active")).toHaveAccessibleName(
    /^Row 100 000, column_999: r99999c999$/,
  );
  await expect
    .poll(() =>
      grid.evaluate((element) => {
        const id = element.getAttribute("aria-activedescendant");
        return (
          id !== null &&
          document.getElementById(id) ===
            element.querySelector(".grid-cell-active")
        );
      }),
    )
    .toBe(true);

  // Scrolling keeps the selection but gives keyboard focus a mounted cell.
  await grid.evaluate((element) => element.scrollTo({ top: 0, left: 0 }));
  await expect(grid).toHaveAttribute(
    "aria-activedescendant",
    (await first.getAttribute("id"))!,
  );
  await page.keyboard.press("ArrowRight");
  await expect(nullCell).toHaveAttribute("aria-selected", "true");
});

test("drag selection scrolls across virtual rows and columns until release", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const columns = page.getByRole("dialog", { name: "Result columns" });
  await columns
    .getByRole("textbox", { name: "Search column names" })
    .fill("column_900");
  await columns.getByRole("button", { name: "Pin column_900" }).click();
  await columns.getByRole("button", { name: "Done" }).click();

  const grid = page.getByRole("grid", { name: "Query results" });
  const anchor = grid.getByRole("gridcell", {
    name: /^Row 1, column_900: /,
  });
  await expect(anchor).toHaveText("r0c900");
  const box = (await anchor.boundingBox())!;
  const edge = await grid.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.left + element.clientWidth - 7,
      y: rect.top + element.clientHeight - 7,
    };
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x, edge.y, { steps: 5 });
  await expect
    .poll(() => grid.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(56);
  await expect
    .poll(() => grid.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(100);
  const focus = grid.locator(".grid-cell-active");
  await expect(focus).toBeVisible();
  await expect(focus).not.toHaveAccessibleName(/column_900/);
  await page.mouse.up();
  await expect(grid).toBeFocused();
  const stopped = await grid.evaluate(async (el) => {
    const offsets = () => [el.scrollLeft, el.scrollTop];
    const start = offsets();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    return { start, end: offsets() };
  });
  expect(stopped.end).toEqual(stopped.start);
  expect(
    await grid.getByRole("gridcell", { selected: true }).count(),
  ).toBeGreaterThan(1);
});

test("Umber gives the grid warm headers, cells and separate grid lines", async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByLabel("Theme")
    .selectOption("umber");
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("button", { name: "Done" })
    .click();
  await run(page);
  for (const selector of [".grid-header", ".grid-row-number"])
    await expect(page.locator(selector).first()).toHaveCSS(
      "background-color",
      "rgb(27, 25, 24)",
    );
  await expect(page.locator(".grid-cell").first()).toHaveCSS(
    "background-color",
    "rgb(31, 29, 28)",
  );
  await expect(page.locator(".grid-cell").first()).toHaveCSS(
    "border-right-color",
    "rgb(42, 39, 37)",
  );
  await expect(page.locator(".grid-header")).toHaveCSS(
    "border-bottom-color",
    "rgb(42, 39, 37)",
  );
});
async function run(page: Page, sql = "select synthetic_results") {
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}

const chartEngines: Engine[] = ["postgresql", "clickhouse", "redshift"];
for (const engine of chartEngines) {
  test(`charts use the selected retained result set and report truncated coverage for ${engine}`, async ({
    page,
  }) => {
    await fixture(page, engine);
    await run(page, "SELECT * FROM limited_result /* chart_fixture */");
    const chartTab = page.getByRole("tab", { name: "Chart", exact: true });
    await chartTab.click();
    const chart = page.getByRole("tabpanel", { name: "Chart" });
    await expect(chart).toContainText("4 retained rows");
    await expect(chart).toContainText(/truncated/i);
    await expect(chart).toContainText("3 of 4 rows plotted");
    await expect(chart.getByRole("img", { name: "Bar chart" })).toBeVisible();
    const type = chart.getByLabel("Chart type");
    await type.selectOption("pie");
    await expect(chart.getByRole("img", { name: "Pie chart" })).toBeVisible();
    await expect(chart).toContainText(/North.*15/);
    await expect(chart).toContainText(/West.*15/);
    await type.selectOption("line");
    await expect(chart.getByRole("img", { name: "Line chart" })).toBeVisible();
    await type.selectOption("scatter");
    await chart.getByLabel("X column").selectOption({ label: "quantity" });
    await expect(
      chart.getByRole("img", { name: "Scatter chart" }),
    ).toBeVisible();
    await type.selectOption("histogram");
    await chart.getByLabel("Value column").selectOption({ label: "quantity" });
    await expect(chart.getByRole("img", { name: "Histogram" })).toBeVisible();
    await expect(chart).toContainText("4 of 4 rows plotted");

    const results = page.getByRole("tablist", { name: "Query result tabs" });
    await results.getByRole("tab").nth(1).click();
    await chartTab.click();
    await expect(chart).toContainText("This result contains no rows.");
    await results.getByRole("tab").nth(2).click();
    await chartTab.click();
    await type.selectOption("pie");
    await expect(chart).toContainText("2 retained rows");
    await expect(chart).toContainText(/North.*18/);
    expect(
      await page.evaluate(
        () =>
          window.__resultFixture.calls.filter(
            (call) => call.command === "execute_query",
          ).length,
      ),
    ).toBe(1);
  });
}

test("chart waits for a pending result sort before reading rows", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "SELECT * FROM limited_result /* chart_fixture */");
  await page.evaluate(() => {
    window.__resultFixture.holdSort = true;
  });
  await page.getByRole("columnheader", { name: /amount/ }).click();
  await expect
    .poll(() => page.evaluate(() => !!window.__resultFixture.finishSort))
    .toBe(true);
  await page.getByRole("tab", { name: "Chart", exact: true }).click();
  const chart = page.getByRole("tabpanel", { name: "Chart" });
  await expect(chart).toContainText("Waiting for the result to finish sorting");
  await expect(chart.getByRole("img")).toHaveCount(0);
  await page.evaluate(() => window.__resultFixture.finishSort?.());
  await expect(chart.getByRole("img", { name: "Bar chart" })).toBeVisible();
});

test("result tabs show a recognizable query, per-set rows, duration, and partial state", async ({
  page,
}) => {
  await fixture(page);
  const editor = page.locator(".cm-content");
  await editor.fill(
    "SELECT * FROM users; SELECT * FROM orders; SELECT * FROM invoices",
  );
  await editor.press("Meta+Shift+Enter");
  const tabs = page.getByRole("tablist", { name: "Query result tabs" });
  const first = tabs.getByRole("tab").first();
  await expect(first).toContainText("users #1");
  await expect(first).toContainText("100 000 rows");
  await expect(first).toContainText("7 ms");
  await expect(first).toHaveAttribute("title", "SELECT * FROM users;");
  await expect(tabs.getByRole("tab").nth(1)).toContainText("orders #2");
  await expect(tabs.getByRole("tab").nth(1)).toContainText("0 rows");
  await expect(tabs.getByRole("tab").nth(2)).toHaveAttribute(
    "title",
    "SELECT * FROM invoices",
  );
  const header = (await page.locator(".output-header").boundingBox())!;
  const strip = (await tabs.boundingBox())!;
  const card = (await first.boundingBox())!;
  expect(strip.y).toBeGreaterThanOrEqual(header.y);
  expect(strip.y + strip.height).toBeLessThanOrEqual(header.y + header.height);
  expect(card.y + card.height).toBeLessThanOrEqual(strip.y + strip.height);
  await run(page, "SELECT * FROM limited_result");
  const limited = tabs.getByRole("tab").first();
  await expect(limited).toContainText("limited_result #1");
  await expect(limited).toContainText("Partial");
});

test("navigates output panels and retained results with the arrow keys", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const panels = page.getByRole("tablist", { name: "Output panels" });
  const results = panels.getByRole("tab", { name: "Results" });
  const chart = panels.getByRole("tab", { name: "Chart" });
  const messages = panels.getByRole("tab", { name: /Messages/ });
  const analysis = panels.getByRole("tab", { name: "Analysis" });
  await expect(analysis).toBeDisabled();
  await expect(results).toHaveAttribute("tabindex", "0");
  await expect(messages).toHaveAttribute("tabindex", "-1");
  await results.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(messages).toBeFocused();
  await expect(messages).toHaveAttribute("aria-selected", "true");
  await expect(results).toHaveAttribute("tabindex", "-1");
  await expect(messages).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("ArrowRight");
  await expect(results).toBeFocused();
  await expect(results).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(chart).toBeFocused();
  await expect(chart).toHaveAttribute("aria-selected", "true");

  const resultList = page.getByRole("tablist", { name: "Query result tabs" });
  const resultTabs = resultList.getByRole("tab");
  const first = resultTabs.first();
  const second = resultTabs.nth(1);
  const last = resultTabs.last();
  await expect(resultTabs).toHaveCount(3);
  await expect(first).toHaveAttribute("tabindex", "0");
  await expect(second).toHaveAttribute("tabindex", "-1");
  await expect(last).toHaveAttribute("tabindex", "-1");
  await first.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(last).toBeFocused();
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last).toHaveAttribute("tabindex", "0");
  await expect(first).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("ArrowRight");
  await expect(first).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: "Pin result", exact: true }).click();
  await expect(second.getByRole("img", { name: "Pinned" })).toBeVisible();
  await resultList
    .getByRole("button", { name: /Close result/ })
    .nth(1)
    .click();
  await expect(resultTabs).toHaveCount(2);
  await expect(last).toHaveAttribute("tabindex", "0");
  await first.click();
  await expect(first).toHaveAttribute("tabindex", "0");
});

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

test("limited result links directly to full query export without starting it", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select limited_result");
  const warning = page.locator(".result-summary");
  await expect(warning).toContainText("Export loaded rows");
  await warning
    .getByRole("link", { name: "Execute query and export all rows" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Execute query and export all rows" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls.some(
        (call) => call.command === "export_query",
      ),
    ),
  ).toBe(false);
});

test("limited result full export reruns the result query after the editor changes", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select limited_result");
  await page.locator(".cm-content").fill("select a_different_query");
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
test("full query export uses the cursor statement and reports the completed file", async ({
  page,
}) => {
  await fixture(page);
  await page
    .locator(".cm-content")
    .fill("select 1;\nselect number from numbers(1000000);");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("menuitem", {
      name: "Execute query and export all rows…",
      exact: true,
    })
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
    .toMatchObject({ sql: "select number from numbers(1000000);" });
  await page.evaluate(() =>
    window.__resultFixture.finishFullExport({
      status: "saved",
      rowsExported: 1000000,
    }),
  );
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Exported 1 000 000 rows to CSV." }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Export", exact: true }),
  ).toBeEnabled();
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls.some(
        (call) => call.command === "execute_query",
      ),
    ),
  ).toBe(false);
});
test("keeps one compact result status and copies the chosen set from Export", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  await expect(page.locator(".app-header")).toHaveCount(0);
  await expect(page.locator(".output-status")).toHaveText(
    "100 000 rows · 7 ms",
  );
  await expect(page.locator(".result-summary")).toHaveCount(0);
  await expect(page.getByLabel("Export format")).toHaveCount(0);
  await expect(
    page.getByRole("tablist", { name: "Query result tabs" }).getByRole("tab"),
  ).toHaveCount(3);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy to clipboard" }).click();
  await expect(
    page.getByText("This result is too large to copy. Export as CSV or JSON."),
  ).toBeVisible();
  await page
    .getByRole("tablist", { name: "Query result tabs" })
    .getByRole("tab")
    .nth(2)
    .click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy to clipboard" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toBe("exact-r0c0\tNULL\nexact-r1c0\texact-r1c1");
});
test("formats large row numbers without clipping the grid gutter", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.evaluate((element) => {
    element.scrollTop = 100000 * 28;
  });
  const last = grid.getByRole("rowheader", { name: "Row 100 000" });
  await expect(last).toHaveText("100 000");
  const width = await last.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(width.scrollWidth).toBeLessThanOrEqual(width.clientWidth);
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

test("formats JSON, folds nested values, and finds text inside collapsed branches", async ({
  page,
}) => {
  await fixture(page);
  const json = JSON.stringify({
    profile: { flags: { enabled: true }, email: "ada@example.com" },
    items: [{ code: "needle" }, { code: "other" }],
  });
  await page.evaluate((text) => {
    window.__resultFixture.jsonCell = { text };
  }, json);
  await run(page);
  await page.getByRole("gridcell").nth(2).click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  await expect(inspector.getByLabel("Formatted JSON")).toBeVisible();
  await expect(inspector).not.toContainText("ada@example.com");
  await inspector.getByRole("button", { name: "Expand profile" }).click();
  await expect(inspector).toContainText("ada@example.com");
  await inspector.getByRole("button", { name: "Collapse profile" }).click();
  await inspector
    .getByRole("searchbox", { name: "Search in value" })
    .fill("needle");
  await expect(inspector.getByText("1 of 1", { exact: true })).toBeVisible();
  await expect(inspector.locator("mark")).toHaveText("needle");
  await inspector
    .getByRole("searchbox", { name: "Search in value" })
    .fill("code");
  await expect(inspector.getByText("1 of 2", { exact: true })).toBeVisible();
  await inspector.getByRole("button", { name: "Next match" }).click();
  await expect(
    inspector.locator('.json-row[data-active="true"]'),
  ).toContainText("code");
  await inspector.getByRole("button", { name: "Text" }).click();
  await expect(inspector.getByLabel("Exact cell value")).toHaveText(json);
  await inspector.getByRole("button", { name: "JSON" }).click();
  await expect(inspector.getByLabel("Formatted JSON")).toBeVisible();
  await page.getByRole("gridcell").first().click();
  await expect(inspector.getByLabel("Formatted JSON")).toHaveCount(0);
  await expect(
    inspector.getByRole("searchbox", { name: "Search in value" }),
  ).toHaveCount(0);
});

test("loads a JSON cell beyond the first 64 KiB before searching it", async ({
  page,
}) => {
  await fixture(page);
  const json = JSON.stringify({
    padding: "x".repeat(66_000),
    tail: { found: "far away" },
  });
  await page.evaluate((text) => {
    window.__resultFixture.jsonCell = { text, chunked: true };
  }, json);
  await run(page);
  await page.getByRole("gridcell").nth(2).click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  await expect(inspector.getByLabel("Formatted JSON")).toBeVisible();
  await inspector
    .getByRole("searchbox", { name: "Search in value" })
    .fill("far away");
  const hit = inspector.locator("mark");
  await expect(hit).toHaveText("far away");
  await expect
    .poll(() =>
      hit.evaluate((element) => {
        const viewport = element.closest(".json-tree")!.getBoundingClientRect();
        const found = element.getBoundingClientRect();
        return found.left >= viewport.left && found.right <= viewport.right;
      }),
    )
    .toBe(true);
});

test("JSON view keeps large numeric tokens, duplicate keys, and source order", async ({
  page,
}) => {
  await fixture(page);
  const json =
    '{"z":1,"big":9007199254740993,"huge":1e400,"dup":"one","dup":"two","2":2,"1":1}';
  await page.evaluate((text) => {
    window.__resultFixture.jsonCell = { text };
  }, json);
  await run(page);
  await page.getByRole("gridcell").nth(2).click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const lines = page.getByLabel("Formatted JSON").locator(".json-row");
  await expect(lines).toContainText([
    "{",
    '"z": 1,',
    '"big": 9007199254740993,',
    '"huge": 1e400,',
    '"dup": "one",',
    '"dup": "two",',
    '"2": 2,',
    '"1": 1',
    "}",
  ]);
});
test("highlights SQL error tokens and keeps error links after unrelated edits", async ({
  page,
}) => {
  await fixture(page);
  const sql = "-- prefix\nSELECT '🙂Ж', bad_name FROM missing_table";
  await page.locator(".cm-content").fill(sql);
  // Execute only line two; offsets returned by PostgreSQL start at this selection.
  await page.locator(".cm-content").press("End");
  await page.locator(".cm-content").press("Shift+Home");
  await page.getByRole("button", { name: "Run selection" }).click();
  await expect(page.getByRole("tabpanel", { name: "Messages" })).toBeVisible();
  await expect(page.locator(".cm-query-error")).toHaveText("bad_name");
  await expect(page.locator(".cm-query-error-marker")).toBeVisible();
  const links = page.getByRole("button", { name: "Go to error" });
  await links.nth(1).click();
  await expect(page.locator(".cm-query-error")).toHaveText("missing_table");
  await page.locator(".cm-query-error").hover();
  await expect(page.locator(".cm-query-error-tooltip")).toHaveText(
    "relation missing_table does not exist",
  );
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.locator(".cm-content").press("ArrowLeft");
  await page.locator(".cm-content").press("Meta+Home");
  await page.locator(".cm-content").press("Enter");
  await expect(links.nth(1)).toBeEnabled();
  await links.first().click();
  await expect(page.locator(".cm-query-error")).toHaveText("bad_name");
  await page.locator(".cm-content").press("x");
  await expect(links.first()).toBeDisabled();
  await expect(links.nth(1)).toBeEnabled();
});
for (const colorScheme of ["light", "dark"] as const)
  test(`result inspector ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await fixture(page);
    await run(page);
    await page.getByRole("gridcell").nth(2).click();
    await page.getByRole("button", { name: "Inspector", exact: true }).click();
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

test("widens a column by drag, keyboard and a fit, and keeps the width across tabs", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  const header = grid.getByRole("columnheader", { name: "column_1 String" });
  const neighbour = grid.getByRole("columnheader", { name: "column_2 String" });
  const cell = grid.getByRole("gridcell", { name: "Row 2, column_1" });
  const grip = grid.getByRole("separator", {
    name: "Resize column column_1",
    exact: true,
  });
  const width = (target: typeof header) =>
    target.evaluate((e) => e.getBoundingClientRect().width);
  /** What the column is not showing of the value it holds. The laid-out text
   *  is measured rather than `scrollWidth`, which rounds a cell's overflow to
   *  whole pixels and reports none at all for the fraction of one that still
   *  costs the tail of a value and an ellipsis. */
  const clipped = (target: typeof cell) =>
    target.evaluate((e) => {
      const style = getComputedStyle(e);
      const range = document.createRange();
      range.selectNodeContents(e);
      return (
        range.getBoundingClientRect().width -
        (e.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight))
      );
    });
  const canvas = () => width(grid.locator(".grid-canvas"));
  const drag = async (by: number) => {
    const box = (await grip.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + by, y, { steps: 6 });
    await page.mouse.up();
  };
  await expect(cell).toHaveText(
    "Запрос на недавно зарегистрированные устройства",
  );
  const opened = await width(header);
  expect(await clipped(cell)).toBeGreaterThan(0);
  // Dragging the border widens that column and nothing else: the neighbour
  // keeps its width, and the canvas grows by exactly what the column gained,
  // which is what the horizontal scrollbar is measured against.
  const beside = await width(neighbour);
  const total = await canvas();
  await drag(140);
  const gained = (await width(header)) - opened;
  expect(gained).toBeGreaterThan(120);
  expect(await width(neighbour)).toBe(beside);
  expect(await canvas()).toBe(total + gained);
  // The keyboard reaches the same handle, a step at a time, and an arrow
  // spent on a grip does not also walk the grid's selection sideways.
  const dragged = await width(header);
  await grip.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  expect(await width(header)).toBe(dragged + 32);
  await page.keyboard.press("ArrowLeft");
  expect(await width(header)).toBe(dragged + 16);
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
  // A double-click on the border fits the column to the widest value it is
  // holding, which is the whole of what the user was trying to read.
  await drag(-(await width(header)) + 80);
  expect(await clipped(cell)).toBeGreaterThan(0);
  await grip.dblclick();
  await expect.poll(() => clipped(cell)).toBeLessThanOrEqual(0);
  const fitted = await width(header);
  expect(fitted).toBeGreaterThan(opened);
  // The width belongs to the result, not to the component that drew it: a
  // walk to another tab and back finds the column where it was left.
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await expect(grid).toHaveCount(0);
  await page
    .getByRole("tab", { name: "Result fixture — console", exact: true })
    .click();
  await expect(grid).toBeVisible();
  expect(await width(header)).toBe(fitted);
  expect(await clipped(cell)).toBeLessThanOrEqual(0);
  // Narrowing is bounded too: a column cannot be dragged out of existence.
  await drag(-600);
  expect(await width(header)).toBe(56);
});
test("⌘F in the results finds a cell, and ⌘F in the editor still searches the SQL", async ({
  page,
}) => {
  await fixture(page);
  const editor = page.locator(".cm-content");
  await editor.fill("SELECT 1");
  await editor.press("Meta+Enter");
  const grid = page.getByRole("grid", { name: "Query results" });
  await expect(grid).toBeVisible();
  await expect(page.locator(".status-bar")).toContainText(
    "100 000 rows · 7 ms",
  );
  // From the editor, ⌘F is the editor's own search.
  await editor.press("Meta+f");
  await expect(page.locator(".cm-search")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("search", { name: "Find in loaded rows" }),
  ).toHaveCount(0);

  await grid.getByRole("gridcell").first().click();
  await expect(page.locator(".status-bar")).toContainText("Count 1");
  await page.keyboard.press("Meta+f");
  const input = page.getByRole("searchbox", { name: "Find in loaded rows" });
  await expect(input).toBeFocused();
  await input.fill("needle");
  const found = page.locator(".result-find-status");
  await expect(found).toHaveText("2 of 7");
  await expect(grid.locator("mark")).toHaveCount(2);
  // It starts from the cell the grid has, so typing stays where it is.
  const finds = () =>
    page.evaluate(() =>
      window.__resultFixture.calls.filter(
        (call) => call.command === "result_find",
      ),
    );
  expect((await finds()).at(-1)).toMatchObject({
    term: "needle",
    start: 0,
    backward: false,
  });
  // The match is selected and scrolled to, far past what was on screen.
  await expect(
    grid.locator('[role="gridcell"][aria-selected="true"]'),
  ).toHaveCount(1);
  expect(await grid.evaluate((element) => element.scrollTop)).toBeGreaterThan(
    100_000,
  );
  await input.press("Enter");
  await expect
    .poll(async () => (await finds()).at(-1)?.start)
    .toBe(5000 * 1000 + 3 + 1);
  await input.press("Shift+Enter");
  await expect
    .poll(async () => (await finds()).at(-1))
    .toMatchObject({
      start: 5000 * 1000 + 3 - 1,
      backward: true,
    });
  await input.fill("absent");
  await expect(found).toHaveText("No matches");
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(grid).toBeFocused();
});

test("⌘/ comments the line and ⌥⌘L formats the tab", async ({ page }) => {
  await fixture(page);
  const editor = page.locator(".cm-content");
  await editor.fill("select a, b from t where x = 1");
  await editor.press("Meta+/");
  await expect(editor).toHaveText("-- select a, b from t where x = 1");
  await editor.press("Meta+/");
  await expect(editor).toHaveText("select a, b from t where x = 1");
  await editor.press("Meta+Alt+l");
  await expect(page.locator(".cm-line")).toHaveText([
    "select",
    "  a,",
    "  b",
    "from",
    "  t",
    "where",
    "  x = 1",
  ]);
  // One step of undo takes the whole layout back.
  await editor.press("Meta+z");
  await expect(editor).toHaveText("select a, b from t where x = 1");
  // What it cannot parse is left alone, and the tab says why.
  await editor.fill("select 'unterminated");
  await editor.press("Meta+Alt+l");
  await expect(editor).toHaveText("select 'unterminated");
  await expect(page.locator(".query-notice")).toContainText(
    "Could not format this SQL.",
  );
});

for (const [format, label] of [
  ["json", "JSON"],
  ["ndjson", "NDJSON"],
  ["xlsx", "XLSX"],
  ["markdown", "Markdown"],
  ["sql", "SQL INSERT"],
]) {
  test(`full query export sends ${format} options and reports its format`, async ({
    page,
  }) => {
    await fixture(page);
    await page.locator(".cm-content").fill("select 1;");
    await page.getByRole("button", { name: "Export", exact: true }).click();
    await page
      .getByRole("menuitem", {
        name: "Execute query and export all rows…",
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Execute query and export all rows",
    });
    await expect(dialog.locator(".history-sql")).toHaveText("select 1;");
    await dialog.getByLabel("Format", { exact: true }).selectOption(format);
    if (format === "sql") {
      await expect(
        dialog.getByRole("button", { name: "Choose file…" }),
      ).toBeDisabled();
      await dialog.getByLabel("Target table", { exact: true }).fill('a"b');
      await dialog
        .getByLabel("Target schema or database (optional)")
        .fill("public");
    }
    await dialog.getByRole("button", { name: "Choose file…" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.__resultFixture.calls.find(
            (call) => call.command === "export_query",
          ),
        ),
      )
      .toMatchObject({
        targetKey: "result-fixture-route",
        options: {
          format,
          ...(format === "sql"
            ? { target: { namespace: "public", table: 'a"b' } }
            : {}),
        },
      });
    await page.evaluate(() =>
      window.__resultFixture.finishFullExport({
        status: "saved",
        rowsExported: 1,
      }),
    );
    await expect(
      page.getByRole("status").filter({ hasText: `to ${label}.` }),
    ).toBeVisible();
    if (format === "sql") {
      if (await page.evaluate(() => navigator.platform.includes("Mac"))) {
        await page.getByRole("button", { name: "Reveal in Finder" }).click();
        const ids = await page.evaluate(() =>
          window.__resultFixture.calls
            .filter(
              (c) =>
                c.command === "export_query" ||
                c.command === "reveal_query_export",
            )
            .map((c) => c.exportId),
        );
        expect(ids).toHaveLength(2);
        expect(ids[0]).toBe(ids[1]);
      }
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await page
        .getByRole("menuitem", {
          name: "Execute query and export all rows…",
          exact: true,
        })
        .click();
      await expect(dialog.getByLabel("Format", { exact: true })).toHaveValue(
        "sql",
      );
      await expect(
        dialog.getByLabel("Target table", { exact: true }),
      ).toHaveValue('a"b');
    }
  });
}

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

test("ordinary results sort locally and expose row view and pinned columns", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "SELECT * FROM results");
  const grid = page.getByRole("grid", { name: "Query results" });
  const header = grid.getByRole("columnheader", { name: "exact_id UInt64" });
  for (const order of ["ascending", "descending", "none"]) {
    await header.getByRole("button", { name: "Sort by exact_id" }).click();
    await expect(header).toHaveAttribute("aria-sort", order);
    if (order === "ascending") {
      const tabs = page
        .getByRole("tablist", { name: "Query result tabs" })
        .getByRole("tab");
      await tabs.nth(2).click();
      await tabs.first().click();
      await expect(header).toHaveAttribute("aria-sort", "ascending");
    }
  }
  const sortCalls = await page.evaluate(() =>
    window.__resultFixture.calls.filter(
      (call) => call.command === "sort_result_rows",
    ),
  );
  expect(
    sortCalls.map(({ column, descending }) => [column, descending]),
  ).toEqual([
    [0, false],
    [0, true],
    [undefined, false],
  ]);
  expect(
    await page.evaluate(
      () =>
        window.__resultFixture.calls.filter(
          (call) => call.command === "execute_query",
        ).length,
    ),
  ).toBe(1);

  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const columns = page.getByRole("dialog", { name: "Result columns" });
  await columns
    .getByRole("textbox", { name: "Search column names" })
    .fill("column_900");
  await columns.getByRole("button", { name: "Pin column_900" }).click();
  await columns.getByRole("button", { name: "Done" }).click();
  const pinned = grid.getByRole("gridcell", {
    name: /^Row 1, column_900: /,
  });
  await expect(pinned).toHaveText("r0c900");
  const left = (await pinned.boundingBox())!.x;
  const style = await pinned.getAttribute("style");
  await grid.evaluate(async (element) => {
    element.scrollLeft = 1;
    element.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  await expect.poll(() => pinned.getAttribute("style")).toBe(style);
  await expect.poll(async () => (await pinned.boundingBox())?.x).toBe(left);
  await grid.evaluate((element) => {
    element.scrollLeft = 6000;
  });
  await expect.poll(async () => (await pinned.boundingBox())?.x).toBe(left);

  await pinned.click();
  await grid.press("ArrowRight");
  const first = grid.getByRole("gridcell", {
    name: /^Row 1, exact_id: /,
  });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => grid.evaluate((el) => el.scrollLeft)).toBe(0);
  await grid.press("ArrowRight");
  const second = grid.getByRole("gridcell", {
    name: /^Row 1, column_1: /,
  });
  await expect(second).toHaveAttribute("aria-selected", "true");
  const pinBounds = (await pinned.boundingBox())!;
  const nextBounds = (await second.boundingBox())!;
  expect(nextBounds.x).toBeGreaterThanOrEqual(
    pinBounds.x + pinBounds.width - 1,
  );
  expect(nextBounds.x).toBeLessThan(
    (await grid.boundingBox())!.x + (await grid.boundingBox())!.width,
  );
  await grid.press("Home");
  await expect(pinned).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Row view", exact: true }).click();
  const row = page.getByRole("dialog", { name: "Row view" });
  await row
    .getByRole("textbox", { name: "Filter row columns" })
    .fill("column_900");
  await expect(
    row.getByRole("button", { name: "Inspect column_900" }),
  ).toHaveText("r0c900");
  await row.getByRole("button", { name: "Next row" }).click();
  await expect(
    row.getByRole("button", { name: "Inspect column_900" }),
  ).toHaveText("r1c900");
});

test("local sort describes its scope only while a truncated result is sorted", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select limited_result");
  const notice = page.getByText("Local sort · Loaded rows only", {
    exact: true,
  });
  const sort = page.getByRole("button", {
    name: "Sort by exact_id",
    exact: true,
  });
  await expect(notice).toHaveCount(0);
  await sort.click();
  await expect(notice).toBeVisible();
  await sort.click();
  await expect(
    page.getByRole("columnheader", { name: "exact_id UInt64" }),
  ).toHaveAttribute("aria-sort", "descending");
  await sort.click();
  await expect(notice).toHaveCount(0);
  await run(page);
  await sort.click();
  await expect(
    page.getByRole("columnheader", { name: "exact_id UInt64" }),
  ).toHaveAttribute("aria-sort", "ascending");
  await expect(notice).toHaveCount(0);
});

test("auto-fit uses pinned data and leaves room for sortable header controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  await fixture(page);
  await page.evaluate(() => {
    window.__resultFixture.fitFixture = true;
  });
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  const openColumns = page.getByRole("button", {
    name: "Columns",
    exact: true,
  });
  const columns = page.getByRole("dialog", { name: "Result columns" });
  await openColumns.click();
  await columns
    .getByRole("textbox", { name: "Search column names" })
    .fill("column_900");
  await columns.getByRole("button", { name: "Pin column_900" }).click();
  await columns.getByRole("button", { name: "Done" }).click();
  const cell = grid.getByRole("gridcell", {
    name: /^Row 1, column_900: /,
  });
  await expect(cell).toHaveText(
    "A wide value held only in the pinned column cache",
  );
  const pinned = grid.getByRole("columnheader", { name: /column_900 String/ });
  await expect(
    pinned.getByRole("img", { name: "Pinned column" }),
  ).toBeVisible();
  await openColumns.click();
  await columns.getByRole("button", { name: "Auto-fit all" }).click();
  await columns.getByRole("button", { name: "Done" }).click();
  await expect
    .poll(() =>
      cell.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBeLessThanOrEqual(0);
  await openColumns.click();
  await columns.getByRole("textbox", { name: "Search column names" }).fill("x");
  await columns.getByRole("button", { name: /^x Array/ }).click();
  const fitType = grid
    .getByRole("columnheader", { name: /^x Array/ })
    .getByText("Array(Tuple(UInt64, Nullable(String)))", { exact: true });
  await expect
    .poll(() =>
      fitType.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 650, height: 800 });
  await page.getByRole("button", { name: "More result actions" }).click();
  await openColumns.click();
  await columns.getByRole("button", { name: "Auto-fit all" }).click();
  await columns.getByRole("button", { name: "Done" }).click();
  await expect
    .poll(() =>
      pinned.evaluate((header) => {
        const grid = header.closest<HTMLElement>(".grid-scroll")!;
        const labels = grid.querySelector<HTMLElement>(".grid-corner")!;
        return (
          grid.clientWidth -
          labels.offsetWidth -
          (header as HTMLElement).offsetWidth
        );
      }),
    )
    .toBeGreaterThanOrEqual(112);
});

test("stacked result toolbars leave the vertical result scrolling to the grid", async ({
  page,
}) => {
  await page.setViewportSize({ width: 850, height: 800 });
  await fixture(page);
  await run(page, "select limited_result");
  await page.getByRole("button", { name: "Find", exact: true }).click();
  const handle = page.getByRole("separator", { name: "Resize results" });
  for (let i = 0; i < 3; i++) await handle.press("ArrowDown");
  const output = page.getByRole("region", { name: "Query output" });
  const grid = output.getByRole("grid");
  await expect
    .poll(() => grid.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(60);
  await expect
    .poll(() =>
      output.evaluate((element) => element.scrollHeight - element.clientHeight),
    )
    .toBeLessThanOrEqual(1);
  await expect
    .poll(() =>
      grid.evaluate((element) => element.scrollHeight - element.clientHeight),
    )
    .toBeGreaterThan(100);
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

test("keeps row stripes stable and scrolls by the minimum distance during keyboard selection", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  const row = grid.getByRole("gridcell", {
    name: /^Row 3, exact_id: /,
  });
  await expect(row).toBeVisible();
  const color = await row.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await grid.evaluate((el) => {
    el.scrollTop = 28;
  });
  await expect(
    grid.getByRole("rowheader", { name: "Row 1", exact: true }),
  ).toHaveCount(0);
  await expect(row).toHaveCSS("background-color", color);
  await row.click();
  const last = await grid.evaluate((el) =>
    Math.floor((el.scrollTop + el.clientHeight - 34) / 28),
  );
  await grid
    .getByRole("gridcell", { name: new RegExp(`^Row ${last}, exact_id: `) })
    .click();
  const before = await grid.evaluate((el) => el.scrollTop);
  await grid.press("ArrowDown");
  await expect(
    grid.getByRole("gridcell", {
      name: new RegExp(`^Row ${last + 1}, exact_id: `),
    }),
  ).toHaveAttribute("aria-selected", "true");
  const delta = (await grid.evaluate((el) => el.scrollTop)) - before;
  expect(delta).toBeGreaterThan(0);
  expect(delta).toBeLessThanOrEqual(28);
  await grid.press("PageDown");
  await expect
    .poll(() => grid.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(before + delta);
  await grid.press("Meta+Home");
  await expect(
    grid.getByRole("gridcell", { name: /^Row 1, exact_id: / }),
  ).toHaveAttribute("aria-selected", "true");
  await grid.press("Meta+a");
  await expect(grid.getByRole("gridcell", { selected: false })).toHaveCount(0);
  await grid.press("Escape");
  await grid.getByRole("button", { name: "Select all cells" }).click();
  await expect(grid.getByRole("gridcell", { selected: false })).toHaveCount(0);
});

test("closes individual result tabs and keeps the latest query messages", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  const tabs = page.getByRole("tablist", { name: "Query result tabs" });
  const close = tabs.getByRole("button", { name: /Close result/ });
  await expect(close).toHaveCount(3);
  await close.first().click();
  await expect(tabs.getByRole("tab", { selected: true })).toContainText("#2");
  await close.last().click();
  await close.first().click();
  await expect(
    page.getByRole("heading", { name: "No result open" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: /Messages/ }).click();
  await expect(page.getByText("NOTICE: synthetic result")).toBeVisible();
});

test("column visibility and fitting preserve selection and keep the result usable", async ({
  page,
}) => {
  await fixture(page);
  await run(page);
  await expect(page.locator(".column-picker-list li")).toHaveCount(0);
  await page.getByRole("gridcell", { name: "Row 1, exact_id" }).click();
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Result columns" });
  await expect(dialog.getByRole("listitem").first()).toHaveCSS(
    "display",
    "flex",
  );
  await dialog
    .getByRole("button", { name: "Hide exact_id", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Auto-fit all" }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".column-picker-list li")).toHaveCount(0);
  await expect(
    page.getByRole("gridcell", { name: "Row 1, exact_id" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("gridcell", { name: "Row 1, column_1" }),
  ).toHaveAttribute("aria-selected", "true");
  await page
    .getByRole("button", { name: "Columns · 1 hidden", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Show exact_id", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(
    page.getByRole("gridcell", { name: "Row 1, exact_id" }),
  ).toHaveCSS("text-align", "right");
});

test("summarizes numeric cells without reading the selected text columns", async ({
  page,
}) => {
  await fixture(page);
  await page.evaluate(() => {
    window.__resultFixture.numericSummary = true;
  });
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.getByRole("gridcell", { name: "Row 1, exact_id" }).click();
  await grid.press("Shift+ArrowRight");
  await expect(page.locator(".status-bar")).toContainText(
    "Count 2 · Sum 12 · Avg 12",
  );
  const reads = await page.evaluate(() =>
    window.__resultFixture.calls.filter(
      (call) => call.command === "result_copy_range",
    ),
  );
  expect(reads.length).toBeGreaterThan(0);
  expect(
    reads.every((call) => call.columnStart === 0 && call.columnEnd === 1),
  ).toBe(true);
});

test("cancels a queued selection summary when leaving the result grid", async ({
  page,
}) => {
  await fixture(page);
  await page.evaluate(() => {
    window.__resultFixture.numericSummary = true;
  });
  await run(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await expect(
    grid.getByRole("gridcell", { name: "Row 1, exact_id" }),
  ).toBeVisible();
  await page.clock.install();
  const selectionWasQueued = await page.evaluate(async () => {
    const cell = document.querySelector(
      '[role="gridcell"][aria-label^="Row 1, exact_id: "]',
    )!;
    cell.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        bubbles: true,
        isPrimary: true,
        pointerType: "mouse",
      }),
    );
    await Promise.resolve();
    const count = document
      .querySelector(".status-bar")!
      .textContent!.includes("Count 1");
    const messages = [
      ...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ].find((tab) => tab.textContent!.includes("Messages"))!;
    messages.click();
    return count;
  });
  expect(selectionWasQueued).toBe(true);
  await expect(grid).toHaveCount(0);
  await page.clock.runFor(150);
  expect(
    await page.evaluate(() =>
      window.__resultFixture.calls.some(
        (call) => call.command === "result_copy_range",
      ),
    ),
  ).toBe(false);
  await expect(page.locator(".status-bar")).not.toContainText("Count 1");
});

test("JSON node actions copy exact values and paths and highlight repeated text", async ({
  page,
}) => {
  await fixture(page);
  await page.evaluate(() => {
    window.__resultFixture.jsonCell = {
      text: '{"a.b":[{"inside":"hit hit","wide":18446744073709551615}]}',
    };
  });
  await run(page);
  await page.getByRole("gridcell").nth(2).click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  await inspector
    .getByRole("button", { name: "Expand all", exact: true })
    .click();
  await inspector
    .getByRole("button", { name: "Actions for wide", exact: true })
    .click();
  await inspector.getByRole("button", { name: "Copy JSON path" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toBe('$["a.b"][0]["wide"]');
  await inspector
    .getByRole("button", { name: "Copy value", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.__resultFixture.copiedText()))
    .toBe("18446744073709551615");
  await inspector.getByRole("button", { name: "Collapse all" }).click();
  await expect(
    inspector.getByRole("button", { name: "Actions for wide", exact: true }),
  ).toHaveCount(0);
  await inspector.getByRole("searchbox").fill("hit");
  await expect(inspector.locator("mark")).toHaveText(["hit", "hit"]);
});

test("parameter prompts highlight only placeholders and remember submitted types and values per tab", async ({
  page,
}) => {
  await fixture(page);
  const sql = "SELECT :id, ':literal', :id, $1";
  await run(page, sql);
  const dialog = page.getByRole("dialog", { name: "Query parameters" });
  const preview = dialog.getByLabel("SQL template preview");
  await expect(preview.locator("mark")).toHaveText([":id", ":id", "$1"]);
  await dialog.getByLabel("Type for :id").selectOption("number");
  await dialog.getByLabel(":id", { exact: true }).fill("17");
  await dialog.getByLabel("Type for $1").selectOption("null");
  await dialog.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(dialog.getByLabel(":id", { exact: true })).toHaveValue("17");
  await expect(dialog.getByLabel("Type for :id")).toHaveValue("number");
  await expect(dialog.getByLabel("Type for $1")).toHaveValue("null");
  await dialog.getByLabel(":id", { exact: true }).fill("33");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(dialog.getByLabel(":id", { exact: true })).toHaveValue("17");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await chooseConnection(page, "p");
  await run(page, sql);
  await expect(dialog.getByLabel(":id", { exact: true })).toHaveValue("");
  await expect(dialog.getByLabel("Type for :id")).toHaveValue("text");
});

test("restores a range and horizontal offset on a wide result", async ({
  page,
}) => {
  await fixture(page);
  const editor = page.locator(".cm-content");
  await editor.fill("SELECT 1");
  await editor.press("Meta+Enter");
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.getByRole("gridcell").first().click();
  await page.keyboard.press("Shift+ArrowDown");
  await grid.evaluate((el) => {
    el.scrollLeft = 1700;
  });
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page
    .getByRole("tab", { name: "Result fixture — console", exact: true })
    .click();
  await expect.poll(() => grid.evaluate((el) => el.scrollLeft)).toBe(1700);
  await grid.evaluate((el) => {
    el.scrollLeft = 0;
  });
  await expect(
    grid.locator('[role="gridcell"][aria-selected=true]'),
  ).toHaveCount(2);
  await grid.getByRole("button", { name: "Sort by exact_id" }).click();
  await expect(grid.getByRole("gridcell", { selected: true })).toHaveCount(0);
  await grid.getByRole("gridcell").nth(4).click();
  await run(page, "SELECT 2");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__resultFixture.calls.filter(
            (c) => c.command === "execute_query",
          ).length,
      ),
    )
    .toBe(2);
  await expect(grid.getByRole("gridcell").first()).toBeVisible();
  await expect(grid.getByRole("gridcell", { selected: true })).toHaveCount(0);
});

test("a short window still shows data below multiple result tabs at 150 percent", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.addInitScript(() =>
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ interfaceScale: 150 }),
    ),
  );
  await fixture(page);
  await run(page, "SELECT * FROM orders");
  await expect(
    page.getByRole("tablist", { name: "Query result tabs" }).getByRole("tab"),
  ).toHaveCount(3);
  await expect(page.getByRole("gridcell").first()).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel("SQL editor")).toBeInViewport();
});
