import { expect, test, type Page } from "@playwright/test";

/**
 * The pager against a relation of a known size: 1,203 rows, so the third page
 * of 500 is short and the end is reachable both by paging and by counting.
 */
const ROWS = 1203;

const profile = {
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
};

async function native(page: Page, rows: number) {
  await page.addInitScript(
    ([only, total]) => {
      const unit = String.fromCharCode(0x1f);
      const state = {
        sql: [] as string[],
        // Every result the mock has handed out, by id, so a viewport read can
        // answer for the page or the count it belongs to.
        results: {} as Record<
          string,
          { count: boolean; from: number; descending: boolean }
        >,
      };
      Object.assign(window, {
        __pagerTest: state,
        isTauri: true,
        // The workbench registers a close guard on the current window before
        // anything else; an unanswered one draws an error banner over the UI.
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      const reply = (nodes: unknown[]) => ({
        nodes,
        truncated: false,
        source: "server",
        loadedAtMs: Date.now(),
        warning: null,
      });
      const node = (id: string, kind: string, name: string) => ({
        id,
        kind,
        name,
        detail: "",
        expandable: true,
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__ as object, {
        transformCallback: () => ++handler,
        invoke: async (
          command: string,
          args: Record<string, any> = {},
        ): Promise<unknown> => {
          if (command === "plugin:event|listen") return args.handler;
          if (command === "plugin:event|unlisten") return null;
          if (command === "list_connections") return [only];
          if (command === "metadata_children") {
            const parent = (args.parentId as string | null) ?? null;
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
          }
          if (command === "metadata_search")
            return { hits: [], truncated: false, scope: [] };
          if (command === "execute_query") {
            const sql = String(args.sql ?? "");
            state.sql.push(sql);
            const count = sql.startsWith("SELECT count(*)");
            const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 0);
            const from = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
            const rowCount = count
              ? 1
              : Math.max(0, Math.min(limit, (total as number) - from));
            const resultId = String(args.queryId);
            state.results[resultId] = {
              count,
              from,
              descending: / DESC /.test(sql),
            };
            return {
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
              },
              result: {
                resultId,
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
                  },
                ],
                rowsRetained: rowCount,
                retainedBytes: rowCount * 8,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            };
          }
          if (command === "result_viewport") {
            const entry = state.results[String(args.resultId)];
            const cells = [];
            for (let row = 0; row < Number(args.rowCount); row++)
              cells.push([
                {
                  // A count answers its total; a page answers the absolute
                  // row number, so the grid says which rows are on screen.
                  // Ascending numbers the relation from 1; descending counts
                  // back from its last row, so the grid says which order
                  // actually reached the server.
                  text: entry?.count
                    ? String(total)
                    : String(
                        entry?.descending
                          ? (total as number) -
                              ((entry?.from ?? 0) + Number(args.rowStart) + row)
                          : (entry?.from ?? 0) +
                              Number(args.rowStart) +
                              row +
                              1,
                      ),
                  isNull: false,
                  truncated: false,
                  encoding: "utf8",
                },
              ]);
            return {
              rowStart: Number(args.rowStart),
              columnStart: 0,
              rows: cells,
            };
          }
          return null;
        },
      });
    },
    [profile, rows] as const,
  );
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption(profile.id);
}

const pager = (page: Page) => page.getByRole("group", { name: "Result pages" });
const statements = (page: Page) =>
  page.evaluate(() => (window as any).__pagerTest.sql as string[]);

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

  // A full page only proves 500 rows exist, which is the `+` DataGrip prints.
  await expect(pager(page)).toContainText("1-500 of 500+");
  await expect(
    pager(page).getByRole("button", { name: "Previous page" }),
  ).toBeDisabled();

  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1000 of 1000+");
  // The statement is the tab's own text, so paging is visible and editable.
  await expect(page.getByLabel("SQL editor")).toContainText(
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 500`,
  );

  // A short page is the end of the relation: an exact count that cost nothing.
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("1001-1203 of 1203");
  await expect(
    pager(page).getByRole("button", { name: "Next page" }),
  ).toBeDisabled();

  // Going back keeps the count exact rather than putting the `+` back.
  await pager(page).getByRole("button", { name: "First page" }).click();
  await expect(pager(page)).toContainText("1-500 of 1203");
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
  await expect(pager(page)).toContainText("1001-1203 of 1203");
  expect(await statements(page)).toEqual([
    `SELECT * FROM "public"."orders" LIMIT 500`,
    `SELECT count(*) FROM "public"."orders"`,
    `SELECT * FROM "public"."orders" LIMIT 500 OFFSET 1000`,
  ]);
  // The grid is showing row 1001 and not row 1, which is the whole point.
  await expect(page.getByRole("gridcell").first()).toHaveText("1001");
  // Counted, so the readout no longer offers to count.
  await expect(
    pager(page).getByRole("button", { name: "Count rows" }),
  ).toBeHidden();
});

test("counting leaves the page where it was, and a size change keeps its first row", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1000 of 1000+");

  await pager(page).getByRole("button", { name: "Count rows" }).click();
  await expect(pager(page)).toContainText("501-1000 of 1203");

  await pager(page).getByLabel("Rows per page").selectOption("1000");
  await expect(pager(page)).toContainText("1-1000 of 1203");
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
 * A header click is the only thing that makes paging mean anything:
 * `LIMIT`/`OFFSET` over an unordered relation may hand the same row to two
 * pages and no page to another.
 */
test("a column header sorts, reverses, and clears, starting from the first page", async ({
  page,
}) => {
  await native(page, ROWS);
  await openOrders(page);
  await pager(page).getByRole("button", { name: "Next page" }).click();
  await expect(pager(page)).toContainText("501-1000");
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
});

test("a relation of one page is never called unsorted, and never sorts a typed query", async ({
  page,
}) => {
  await native(page, 42);
  await openOrders(page);
  // One page: there is no other page for a row to move to.
  await expect(pager(page).getByText("unsorted")).toBeHidden();

  // A tab the user wrote themselves is read, never reordered.
  await page.getByLabel("SQL editor").click();
  await page.keyboard.type(" ");
  await expect(pager(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Sort by id" })).toBeHidden();
  await expect(page.getByRole("columnheader")).not.toHaveAttribute("aria-sort");
});
