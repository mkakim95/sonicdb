import { chooseConnection } from "./chooseConnection";
import { expect, test, type Page } from "@playwright/test";
import type { CommandResult } from "../../src/ipc/commands";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";

interface PagerControls {
  hasKey: boolean;
  sql: string[];
  tabIds: string[];
  holdCount?: boolean;
  finishCount?: () => void;
  adjustResult?: (sql: string, result: CommandResult<"execute_query">) => void;
}

declare global {
  interface Window {
    __pagerTest: PagerControls;
  }
}

/**
 * The pager against a relation of a known size: 1,203 rows, so the third page
 * of 500 is short and the end is reachable both by paging and by counting.
 */
const ROWS = 1203;

const profile = {
  ...nativeProfileDefaults,
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
  targetKey: "pager-test-route",
} satisfies CommandResult<"list_connections">[number];

async function native(page: Page, rows: number) {
  await installNativeMock(
    page,
    ([only, total]) => {
      const unit = String.fromCharCode(0x1f);
      const state: PagerControls = { sql: [], tabIds: [], hasKey: true };
      // A viewport read uses the page or count stored under its result id.
      const results = new Map<
        string,
        {
          count: boolean;
          from: number;
          descending: boolean;
          /** The lowest id the statement's WHERE allowed. */
          floor: number;
          rows: number;
          descriptor: CommandResult<"result_descriptor">;
        }
      >();
      Object.assign(window, {
        __pagerTest: state,
        isTauri: true,
        // The workbench registers a close guard on the current window before
        // anything else; an unanswered one draws an error banner over the UI.
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      const reply = (
        nodes: MetadataNode[],
      ): CommandResult<"metadata_children"> => ({
        nodes,
        truncated: false,
        source: "server",
        loadedAtMs: Date.now(),
        warning: null,
      });
      const node = (
        id: string,
        kind: MetadataKind,
        name: string,
      ): MetadataNode => ({
        id,
        kind,
        name,
        detail: "",
        expandable: true,
        primaryKey: false,
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__ as object, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [only],
            set_result_limits: () => {},
            set_result_active: () => {},
            release_result: () => {},
            session_snapshot: () => null,
            metadata_search_path: () => ["public"],
            close_session: () => {},
            close_session_keep_results: () => {},
            result_descriptor: ({ resultId }) => {
              const entry = results.get(resultId);
              if (!entry)
                throw new Error(`No pager fixture result: ${resultId}`);
              return entry.descriptor;
            },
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
              hits: [],
              truncated: false,
              scope: [],
              failures: [],
            }),
            metadata_relation: () => {
              return {
                view: false,
                columns: [
                  {
                    name: "id",
                    dataType: "integer",
                    notNull: true,
                    hasDefault: false,
                    generated: false,
                    identityAlways: false,
                  },
                ],
                rowKey: state.hasKey
                  ? { kind: "primary", name: "orders_pkey", columns: ["id"] }
                  : null,
                keys: [],
                foreignKeys: [],
                referencedBy: [],
                indexes: [],
              };
            },
            execute_query: async (args) => {
              const sql = args.sql;
              const count = sql.startsWith("SELECT count(*)");
              if (count && state.holdCount) {
                await new Promise<void>((resolve) => {
                  state.finishCount = resolve;
                });
              }
              state.sql.push(sql);
              state.tabIds.push(args.tabId);
              const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 0);
              const from = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
              // The only filter this mock understands, which is enough to
              // observe that the clause reached the server: `id` runs 1..total,
              // so `WHERE id > n` is the relation without its first n rows.
              const floor = Number(/WHERE id > (\d+)/.exec(sql)?.[1] ?? 0);
              const rows = total - floor;
              const rowCount = count
                ? 1
                : Math.max(0, Math.min(limit, rows - from));
              const resultId = args.queryId;
              const outcome: CommandResult<"execute_query"> = {
                queryId: args.queryId,
                status: "completed",
                elapsedMs: 1,
                rowsSeen: String(rowCount),
                message: "Done",
                session: {
                  profileId: only.id,
                  engine: "postgresql",
                  activity: "idle",
                  transaction: "none",
                  affinity: "clean",
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState"],
                  searchPath: null,
                  currentDatabase: null,
                },
                result: {
                  resultId,
                  tableNodeId: args.tableRead?.nodeId ?? null,
                  status: "completed",
                  sets: [
                    {
                      columns: [
                        {
                          name: count ? "count" : "id",
                          nativeType: "int8",
                          nativeTypeId: null,
                          typeModifier: null,
                          nullable: false,
                          representation: "text",
                        },
                      ],
                      rowCount,
                      rowVersions: false,
                    },
                  ],
                  rowsRetained: rowCount,
                  retainedBytes: rowCount * 8,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
                analysisAvailable: false,
              };
              state.adjustResult?.(sql, outcome);
              results.set(resultId, {
                count,
                from,
                descending: /\bDESC\b/i.test(sql),
                floor,
                rows,
                descriptor: outcome.result,
              });
              return outcome;
            },
            result_viewport: (args) => {
              const entry = results.get(args.resultId);
              const cells: CommandResult<"result_viewport">["rows"] = [];
              for (let row = 0; row < args.rowCount; row++)
                cells.push([
                  {
                    // A count answers its total; a page answers the absolute
                    // row number, so the grid says which rows are on screen.
                    // Ascending numbers the relation from 1; descending counts
                    // back from its last row, so the grid says which order
                    // actually reached the server.
                    text: entry?.count
                      ? String(entry.rows)
                      : String(
                          entry?.descending
                            ? total - ((entry?.from ?? 0) + args.rowStart + row)
                            : (entry?.floor ?? 0) +
                                (entry?.from ?? 0) +
                                args.rowStart +
                                row +
                                1,
                        ),
                    isNull: false,
                    truncated: false,
                    encoding: "utf8",
                  },
                ]);
              return {
                rowStart: args.rowStart,
                columnStart: 0,
                rows: cells,
              };
            },
            result_cell: ({ resultId, rowIndex }) => {
              const entry = results.get(resultId);
              if (!entry)
                throw new Error(`No pager fixture result: ${resultId}`);
              const data = String(entry.from + rowIndex + 1);
              return {
                data,
                isNull: false,
                encoding: "utf8",
                offset: 0,
                nextOffset: data.length,
                totalBytes: data.length,
              };
            },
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
    [profile, rows] as const,
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
}

const pager = (page: Page) => page.getByRole("group", { name: "Result pages" });
const statements = (page: Page) => page.evaluate(() => window.__pagerTest.sql);

async function openOrders(page: Page) {
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  await tree.getByRole("treeitem", { name: "public" }).click();
  await tree.getByRole("treeitem", { name: "orders" }).dblclick();
  await expect(pager(page)).toBeVisible();
}

test("charts keep the original page range when a pinned result is revisited", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1 000");
  const cells = page.getByRole("gridcell");
  await cells.nth(2).click();
  await page.getByRole("button", { name: "Pin result", exact: true }).click();
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("1 001-1 203");
  const resultTabs = page.getByRole("tablist", { name: "Query result tabs" });
  await cells.nth(4).click();
  await resultTabs.getByRole("tab").first().click();
  await expect(cells.nth(2)).toHaveAttribute("aria-selected", "true");
  await resultTabs.getByRole("tab").last().click();
  await expect(cells.nth(4)).toHaveAttribute("aria-selected", "true");
  await resultTabs.getByRole("tab").first().click();
  await page.getByRole("tab", { name: "Chart", exact: true }).click();
  const chart = page.getByRole("tabpanel", { name: "Chart" });
  await expect(chart).toContainText("Page only · Rows 501–1 000");
  await expect(chart).toContainText("500 of 500 rows plotted");
  expect(await statements(page)).toHaveLength(3);
});

test("pages a relation forward to its end, and back to its first row", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();

  // A full page only proves 500 rows exist, which is the `+` DataGrip prints.
  await expect(pager(page)).toContainText("1-500 of 500+");
  await expect(
    pager(page).getByRole("button", { name: "Previous page" }),
  ).toBeDisabled();

  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1 000 of 1 000+");
  // The statement is the tab's own text, so paging is visible and editable.
  await expect(page.getByLabel("SQL editor")).toContainText(
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
  );

  // A short page is the end of the relation: an exact count that cost nothing.
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("1 001-1 203 of 1 203");
  await expect(
    pager(page).getByRole("button", { name: "Next page" }),
  ).toBeDisabled();
  const last = pager(page).getByRole("button", { name: "Last page" });
  await expect(last).toBeDisabled();

  // Going back keeps the count exact rather than putting the `+` back.
  await pager(page).getByRole("button", { name: "First page" }).click();
  await expect(pager(page)).toContainText("1-500 of 1 203");
  await expect(last).toBeEnabled();
  await expect(
    pager(page).getByRole("button", { name: "First page" }),
  ).toBeDisabled();
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 500`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
    `SELECT * FROM "public"."orders" LIMIT 500`,
  ]);
});

test("the last page counts the relation first, and the rows on screen are that page's", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);

  await pager(page).getByRole("button", { name: "Last page" }).click();
  await expect(pager(page)).toContainText("1 001-1 203 of 1 203");
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 500`,
    `SELECT count(*) FROM "public"."orders"`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
  ]);
  // The grid is showing row 1001 and not row 1, which is the whole point.
  await expect(page.getByRole("gridcell").first()).toHaveText("1001");
  await expect(
    pager(page).getByRole("button", { name: "Last page" }),
  ).toBeDisabled();
  // Counted, so the readout no longer offers to count.
  await expect(
    pager(page).getByRole("button", { name: "Count rows" }),
  ).toBeHidden();
});

test("the value inspector stays open at its chosen width while paging", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  const value = inspector.getByLabel("Exact cell value");
  await expect(value).toHaveText("1");
  const resize = page.getByRole("separator", {
    name: "Resize value inspector",
  });
  await resize.press("ArrowLeft");
  await expect(resize).toHaveAttribute("aria-valuenow", "366");
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(value).toHaveText("501");
  await expect(resize).toHaveAttribute("aria-valuenow", "366");
});

test("counting leaves the page where it was, and a size change keeps its first row", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1 000 of 1 000+");

  await pager(page).getByRole("button", { name: "Count rows" }).click();
  await expect(pager(page)).toContainText("501-1 000 of 1 203");

  await pager(page).getByLabel("Rows per page").selectOption("1000");
  await expect(pager(page)).toContainText("1-1 000 of 1 203");
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 500`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    `SELECT count(*) FROM "public"."orders"`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    `SELECT * FROM "public"."orders" LIMIT 1000`,
  ]);
});

/** Nothing may rewrite SQL a user typed, so nothing pages it. */
test("editing the statement retires the pager", async ({ page }) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByLabel("SQL editor").click();
  await page.keyboard.type(" ");
  await expect(pager(page)).toBeHidden();
});

test("a relation shorter than one page is exact from the first read", async ({
  page,
}) => {
  await native(page, 42);
  await openOrders(page);
  await expect(pager(page)).toContainText("1-42 of 42");
  await expect(
    pager(page).getByRole("button", { name: "Next page" }),
  ).toBeDisabled();
  await expect(
    pager(page).getByRole("button", { name: "Count rows" }),
  ).toBeHidden();
});

/**
 * Header sorting changes visible SQL and row order. It does not by itself
 * certify unique ordering; the pager retains its warning until a row-key
 * suffix is explicitly added.
 */
test("a column header sorts, reverses, and clears, starting from the first page", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1 000");
  const header = page.getByRole("button", { name: "Sort by id" });

  await header.click();
  await expect(pager(page)).toContainText("1-500 of 500+");
  await expect(page.getByLabel("SQL editor")).toContainText(
    `SELECT * FROM "public"."orders" ORDER BY "id" ASC LIMIT 500`,
  );
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  await expect(page.getByRole("gridcell").first()).toHaveText("1");

  // Reversing turns the relation around: the first row is now its last.
  await header.click();
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "descending",
  );
  await expect(page.getByRole("gridcell").first()).toHaveText("1203");

  await header.click();
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "none",
  );
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 500`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
    `SELECT * FROM "public"."orders" ORDER BY "id" ASC LIMIT 500`,
    `SELECT * FROM "public"."orders" ORDER BY "id" DESC LIMIT 500`,
    `SELECT * FROM "public"."orders" LIMIT 500`,
  ]);
});

test("the pager says a relation is unsorted only while that can cost a row", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await expect(pager(page).getByText("unsorted")).toBeVisible();
  await page.getByRole("button", { name: "Sort by id" }).click();
  await expect(pager(page).getByText("unsorted")).toBeHidden();
  await expect(pager(page).getByText("order not verified")).toBeVisible();
});

test("row-key ordering keeps the chosen sort and shows the full SQL", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const order = page.getByLabel("ORDER BY clause");
  await order.fill("id desc");
  await order.press("Enter");
  await expect(pager(page).getByText("order not verified")).toBeVisible();
  await pager(page)
    .getByRole("button", { name: "Add row key to order" })
    .click();
  await expect(order).toHaveValue('id desc, "id" ASC');
  await expect(page.getByLabel("SQL editor")).toContainText(
    'ORDER BY id desc, "id" ASC LIMIT 500',
  );
  await expect(pager(page).getByText("order not verified")).toBeHidden();
  await order.fill("id asc");
  await order.press("Enter");
  await expect(pager(page).getByText("order not verified")).toBeVisible();
});

test("missing row keys leave the SQL unchanged and explain the ordering limit", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.evaluate(() => {
    window.__pagerTest.hasKey = false;
  });
  const before = await statements(page);
  await pager(page)
    .getByRole("button", { name: "Add row key to order" })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "no key that guarantees unique ordering",
  );
  expect(await statements(page)).toEqual(before);
});

test("a single table page shows no unsorted warning and loses its server sort when edited", async ({
  page,
}) => {
  await native(page, 42);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  // One page: there is no other page for a row to move to.
  await expect(pager(page).getByText("unsorted")).toBeHidden();

  // Editing a table statement retires its server-side sort controls.
  await page.getByLabel("SQL editor").click();
  await page.keyboard.type(" ");
  await expect(pager(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Sort by id" })).toBeHidden();
  await expect(page.getByRole("columnheader")).not.toHaveAttribute("aria-sort");
});

test("the WHERE and ORDER BY boxes over the grid run the relation again", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  const order = page.getByLabel("ORDER BY clause");
  const editor = page.getByLabel("SQL editor");
  // A filter starts the relation over, because page three of 1,203 rows is
  // not page three of the rows the filter selects.
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1 000");
  await where.fill("id > 1200");
  await where.press("Enter");
  await expect(editor).toContainText(
    `SELECT * FROM "public"."orders" WHERE id > 1200 LIMIT 500`,
  );
  await expect(pager(page)).toContainText("1-3 of 3");
  await expect(page.getByRole("gridcell").first()).toHaveText("1201");
  // The order is its own clause and keeps the filter beside it.
  await order.fill("id desc");
  await order.press("Enter");
  await expect(editor).toContainText(
    `WHERE id > 1200 ORDER BY id desc LIMIT 500`,
  );
  await expect(page.getByRole("gridcell").first()).toHaveText("1203");
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "descending",
  );
  // A header click writes into that same box and continues the cycle from
  // what the box already holds: descending by hand, so one click turns the
  // sort off and the next starts it over ascending.
  const header = page.getByRole("button", { name: "Sort by id" });
  await header.click();
  await expect(order).toHaveValue("");
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "none",
  );
  await header.click();
  await expect(order).toHaveValue(`"id" ASC`);
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  // An order no single arrow could describe is in effect all the same, and
  // no header claims it.
  await order.fill("id desc, id");
  await order.press("Enter");
  await expect(editor).toContainText(`ORDER BY id desc, id LIMIT 500`);
  await expect(page.getByRole("columnheader")).toHaveAttribute(
    "aria-sort",
    "none",
  );
  // Escape puts a box back to the clause that is actually running.
  await where.fill("nonsense");
  await expect(where).toHaveValue("nonsense");
  await where.press("Escape");
  await expect(where).toHaveValue("id > 1200");
  // Emptying the box is the whole relation again.
  await where.fill("");
  await where.press("Enter");
  await expect(editor).not.toContainText("WHERE");
  await expect(pager(page)).toContainText("1-500 of 500+");
});

for (const trigger of ["WHERE", "ORDER BY"] as const)
  test(`Enter in ${trigger} applies both drafts in one query`, async ({
    page,
  }) => {
    await native(page, ROWS);
    await openOrders(page);
    await page.getByRole("button", { name: "Show SQL", exact: true }).click();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByLabel("WHERE clause").fill("id > 700");
    await page.getByLabel("ORDER BY clause").fill("id desc");
    const before = (await statements(page)).length;
    await page.getByLabel(trigger + " clause").press("Enter");
    await expect(page.getByLabel("SQL editor")).toContainText(
      "WHERE id > 700 ORDER BY id desc",
    );
    await expect(page.getByText("Not applied", { exact: true })).toHaveCount(0);
    expect(await statements(page)).toHaveLength(before + 1);
  });

test("switching tabs preserves unapplied clause drafts on their owning page", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  const tableTab = page.getByRole("tab", {
    name: "public.orders",
    exact: true,
  });
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("WHERE clause").fill("id > 700");
  await page.getByLabel("ORDER BY clause").fill("id desc");
  const before = await statements(page);
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await tableTab.click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue("id > 700");
  await expect(page.getByLabel("ORDER BY clause")).toHaveValue("id desc");
  expect(await statements(page)).toEqual(before);
  await page.getByRole("treeitem", { name: "orders" }).dblclick();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue("");
  await tableTab.first().click();
  await page.getByLabel("ORDER BY clause").press("Escape");
  await expect(page.getByLabel("ORDER BY clause")).toHaveValue("");
  await page.getByLabel("ORDER BY clause").fill("id desc");
  await page.getByLabel("ORDER BY clause").press("Enter");
  await expect(pager(page)).toBeVisible();
  await expect(page.getByLabel("WHERE clause")).toHaveValue("id > 700");
});

test("the count counts the rows the filter selects, not the relation", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  await where.fill("id > 700");
  await where.press("Enter");
  // A full first page proves nothing about the end, so the count is offered.
  await expect(pager(page)).toContainText("1-500 of 500+");
  await pager(page).getByRole("button", { name: "Count rows" }).click();
  await expect(pager(page)).toContainText("1-500 of 503");
  expect(await statements(page)).toContain(
    `SELECT count(*) FROM "public"."orders" WHERE id > 700`,
  );
});

test("a statement runs from the keyboard, and a clause box keeps its own Enter", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  // ⌘/Ctrl+Enter in the editor submits what the tab holds.
  await page.getByLabel("SQL editor").click();
  await page.keyboard.press(`${modifier}+Enter`);
  await expect.poll(async () => (await statements(page)).length).toBe(2);
  expect((await statements(page))[1]).toBe(
    `SELECT * FROM "public"."orders" LIMIT 500`,
  );
  // The editor keeps its text: the shortcut runs the statement rather than
  // inserting the blank line its own default binding would.
  await expect(page.getByLabel("SQL editor")).toHaveText(
    `SELECT * FROM "public"."orders" LIMIT 500`,
  );
  // In a clause box the same chord applies the clause it was typed into,
  // rather than running the statement the box has not changed yet.
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  await where.fill("id > 1200");
  await where.press(`${modifier}+Enter`);
  await expect(page.getByLabel("SQL editor")).toContainText(`WHERE id > 1200`);
  expect((await statements(page)).at(-1)).toBe(
    `SELECT * FROM "public"."orders" WHERE id > 1200 LIMIT 500`,
  );
});

async function holdCount(page: Page) {
  await page.evaluate(() => {
    window.__pagerTest.holdCount = true;
  });
  await pager(page).getByRole("button", { name: "Count rows" }).click();
  await expect
    .poll(() => page.evaluate(() => !!window.__pagerTest.finishCount))
    .toBe(true);
}

test("count completion preserves SQL edited while waiting", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await holdCount(page);
  await page.getByLabel("SQL editor").fill("SELECT 'edited while counting'");
  await page.evaluate(() => window.__pagerTest.finishCount?.());
  await expect(
    page.getByRole("button", { name: "Run query", exact: true }),
  ).toBeEnabled();
  await expect(page.getByLabel("SQL editor")).toContainText(
    "SELECT 'edited while counting'",
  );
  await expect(pager(page)).toBeHidden();
  expect(await statements(page)).toEqual([
    'SELECT * FROM "public"."orders" LIMIT 500',
    'SELECT count(*) FROM "public"."orders"',
  ]);
});

test("running a selected fragment hides the table pager until a full rerun", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  const editor = page.getByLabel("SQL editor");
  await editor.click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Meta+Enter");
  await expect.poll(async () => (await statements(page)).length).toBe(2);
  await expect(pager(page)).toBeHidden();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Meta+Enter");
  await expect(pager(page)).toContainText("1-500 of 500+");
  expect((await statements(page))[1]).toBe("S");
});

test("count completion must not overwrite a different active tab", async ({
  page,
}) => {
  await native(page, ROWS);
  await page.getByLabel("SQL editor").fill("SELECT 'my unsaved query'");
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await holdCount(page);
  await page
    .getByRole("tab", { name: "Warehouse — console", exact: true })
    .click();
  await expect(page.getByLabel("SQL editor")).toContainText(
    "SELECT 'my unsaved query'",
  );
  await page.evaluate(() => window.__pagerTest.finishCount?.());
  await expect
    .poll(async () => (await statements(page)).length)
    .toBeGreaterThanOrEqual(3);
  await expect(page.getByLabel("SQL editor")).toContainText(
    "SELECT 'my unsaved query'",
  );
  const tabIds = await page.evaluate(() => window.__pagerTest.tabIds);
  expect(tabIds).toEqual(["sql-2", "sql-2", "sql-2"]);
  await page.getByRole("tab", { name: "public.orders", exact: true }).click();
  await expect(pager(page)).toContainText("1-500 of 1 203");
});

test("a new table tab must not inherit another tab's undo history", async ({
  page,
}) => {
  await native(page, ROWS);
  await page.getByLabel("SQL editor").fill("SELECT 'previous tab SQL'");
  // Separate the editor undo groups, as a user pausing before opening a table does.
  await page.waitForTimeout(800);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByLabel("SQL editor").click();
  await page.keyboard.press("Meta+z");
  await expect(page.getByLabel("SQL editor")).toContainText(
    'SELECT * FROM "public"."orders" LIMIT 500',
  );
});

for (const status of ["cancelled", "timedOut", "truncated"] as const) {
  test(`${status} must not turn a partial page into an exact total`, async ({
    page,
  }) => {
    await native(page, ROWS);
    await openOrders(page);
    await page.evaluate((status) => {
      window.__pagerTest.adjustResult = (sql, result) => {
        if (sql.includes("OFFSET 500")) {
          result.status = status;
          result.result.status = status;
          result.result.sets[0]!.rowCount = 17;
          result.result.rowsRetained = 17;
        }
      };
    }, status);
    await pager(page).getByRole("button", { name: "Next page" }).click();
    await expect(pager(page)).toContainText("501-517");
    await expect(pager(page)).toContainText("501-517 of 517+");
    await expect(
      pager(page).getByRole("button", { name: "Next page" }),
    ).toBeEnabled();
  });
}

for (const trigger of ["Run", "keyboard"] as const) {
  for (const change of [
    { initial: ROWS, rows: 17, label: "1-17 of 17", name: "shrinks" },
    { initial: 17, rows: 500, label: "1-500 of 500+", name: "grows" },
  ]) {
    test(`${trigger} must refresh the pager after the result ${change.name}`, async ({
      page,
    }) => {
      await native(page, change.initial);
      await openOrders(page);
      await page.getByRole("button", { name: "Show SQL", exact: true }).click();
      await page.evaluate((rows) => {
        window.__pagerTest.adjustResult = (_sql, result) => {
          result.result.sets[0]!.rowCount = rows;
          result.result.rowsRetained = rows;
          result.rowsSeen = String(rows);
        };
      }, change.rows);
      if (trigger === "Run") {
        await page
          .getByRole("button", { name: "Run query", exact: true })
          .click();
      } else {
        await page.getByLabel("SQL editor").click();
        await page.keyboard.press("Meta+Enter");
      }
      await expect.poll(async () => (await statements(page)).length).toBe(2);
      await expect(
        page.getByRole("button", { name: "Run query", exact: true }),
      ).toBeEnabled();
      await expect(pager(page)).toContainText(change.label);
    });
  }
}

test("a new table tab starts on the default page size, and an open one keeps its own", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ defaultPageSize: 1000 }),
    );
  });
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await expect(pager(page)).toContainText("1-1 000 of 1 000+");
  await expect(page.getByLabel("SQL editor")).toHaveText(
    `SELECT * FROM "public"."orders" LIMIT 1000`,
  );

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Default page size").selectOption("100");
  await page.getByRole("button", { name: "Done" }).click();
  // The open tab is untouched, and the setting sent nothing.
  await expect(page.getByLabel("SQL editor")).toHaveText(
    `SELECT * FROM "public"."orders" LIMIT 1000`,
  );
  await expect(pager(page)).toContainText("1-1 000 of 1 000+");
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 1000`,
  ]);

  await page
    .getByRole("tree", { name: "Connections and objects" })
    .getByRole("treeitem", { name: "orders" })
    .dblclick();
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await expect(page.getByLabel("SQL editor")).toHaveText(
    `SELECT * FROM "public"."orders" LIMIT 100`,
  );
  await expect(pager(page)).toContainText("1-100 of 100+");
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 1000`,
    `SELECT * FROM "public"."orders" LIMIT 100`,
  ]);
});

test("Apply filters runs both clauses once and Clear resets only its clause", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  const order = page.getByLabel("ORDER BY clause");
  await where.fill("id > 1200");
  await order.fill("id desc");
  await expect(page.getByText("Not applied", { exact: true })).toHaveCount(1);
  const before = (await statements(page)).length;
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByLabel("SQL editor")).toContainText(
    "WHERE id > 1200 ORDER BY id desc",
  );
  expect(await statements(page)).toHaveLength(before + 1);
  await expect(page.getByRole("gridcell").first()).toHaveText("1203");
  await page.getByRole("button", { name: "Clear WHERE", exact: true }).click();
  await expect(page.getByLabel("SQL editor")).not.toContainText("WHERE");
  await expect(page.getByLabel("SQL editor")).toContainText("ORDER BY id desc");
  await expect(
    page
      .getByRole("tab", { name: "public.orders", exact: true })
      .locator(".tab-context"),
  ).toContainText("Warehouse · analytics");
});

test("restores grid and inspector after switching tabs", async ({ page }) => {
  await native(page, ROWS);
  await openOrders(page);
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.evaluate((el) => {
    el.scrollTop = 5600;
  });
  const row = grid.getByRole("gridcell", { name: /^Row 202, id:/ });
  await row.click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const top = await grid.evaluate((el) => el.scrollTop);
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page.getByRole("tab", { name: "public.orders", exact: true }).click();
  await expect.poll(() => grid.evaluate((el) => el.scrollTop)).toBe(top);
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("button", { name: "Inspector", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(await statements(page)).toHaveLength(1);
});
test("compact table gives the grid twelve full rows", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await native(page, ROWS);
  await openOrders(page);
  await expect(page.getByRole("button", { name: "Show SQL" })).toBeVisible();
  await expect
    .poll(() =>
      page.getByRole("grid").evaluate((grid) => {
        const bottom = grid.getBoundingClientRect().bottom;
        const top = grid
          .querySelector(".grid-column")!
          .getBoundingClientRect().bottom;
        return Array.from(grid.querySelectorAll('[role="gridcell"]')).filter(
          (cell) => {
            const rect = cell.getBoundingClientRect();
            return rect.top >= top && rect.bottom <= bottom;
          },
        ).length;
      }),
    )
    .toBeGreaterThanOrEqual(12);
  await page.getByRole("button", { name: "Show SQL" }).click();
  await expect(page.getByLabel("SQL editor")).toBeVisible();
  await page.getByRole("button", { name: "Hide SQL" }).click();
  expect(await statements(page)).toHaveLength(1);
});

test("compact controls remain reachable at 150 percent", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.addInitScript(() =>
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ interfaceScale: 150 }),
    ),
  );
  await native(page, ROWS);
  await openOrders(page);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByLabel("WHERE clause")).toBeInViewport();
  await expect(pager(page)).toBeInViewport();
  await page.getByRole("button", { name: "Show SQL" }).click();
  await expect(page.getByLabel("SQL editor")).toBeFocused();
});

for (const scale of [100, 125, 150]) {
  test(
    "table split keeps rows and actions accessible at " + scale + " percent",
    async ({ page }) => {
      await page.setViewportSize(
        scale === 100
          ? { width: 1200, height: 800 }
          : { width: 900, height: 600 },
      );
      await page.addInitScript(
        (interfaceScale) =>
          localStorage.setItem(
            "sonicdb.preferences",
            JSON.stringify({ interfaceScale }),
          ),
        scale,
      );
      await native(page, ROWS);
      await openOrders(page);
      await page.getByRole("button", { name: "Show SQL", exact: true }).click();
      const grid = page.getByRole("grid");
      await expect
        .poll(() =>
          grid.evaluate((el) => {
            const bottom = Math.min(
              window.innerHeight,
              el.getBoundingClientRect().bottom,
            );
            const header = el
              .querySelector(".grid-column")!
              .getBoundingClientRect();
            return [...el.querySelectorAll("[role=gridcell]")].filter(
              (item) => {
                const box = item.getBoundingClientRect();
                return box.top >= header.bottom && box.bottom <= bottom;
              },
            ).length;
          }),
        )
        .toBeGreaterThanOrEqual(scale === 100 ? 16 : scale === 125 ? 5 : 3);
      await expect(page.getByLabel("Rows per page")).toBeInViewport({
        ratio: 1,
      });
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await expect(
        page.getByRole("menu", { name: "Export scope" }),
      ).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      const divider = page.getByRole("separator", { name: "Resize results" });
      const initial = Number(await divider.getAttribute("aria-valuenow"));
      await divider.press("ArrowDown");
      await expect(divider).toHaveAttribute(
        "aria-valuenow",
        String(initial - 16),
      );
      await divider.dblclick();
      await expect(divider).toHaveAttribute("aria-valuenow", String(initial));
      if (scale > 100) {
        const more = page.getByRole("button", { name: "More result actions" });
        await more.press("Enter");
        await expect(
          page.getByRole("button", { name: "Columns" }),
        ).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(
          page.getByRole("button", { name: "Row view" }),
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(more).toBeFocused();
      }
      const filter = page.getByRole("button", { name: "Filter", exact: true });
      await filter.click();
      const before = (await grid.boundingBox())!.y;
      const where = page.getByLabel("WHERE clause");
      await where.fill("id > 700");
      expect((await grid.boundingBox())!.y).toBe(before);
      await where.press("Enter");
      await filter.click();
      await expect(
        page.getByRole("button", { name: "WHERE id > 700" }),
      ).toBeVisible();
      expect(await statements(page)).toHaveLength(2);
    },
  );
}
