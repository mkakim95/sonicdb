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

async function holdCount(page: Page) {
  await page.evaluate(() => {
    window.__pagerTest.holdCount = true;
  });
  await pager(page).getByRole("button", { name: "Count rows" }).click();
  await expect
    .poll(() => page.evaluate(() => !!window.__pagerTest.finishCount))
    .toBe(true);
}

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
