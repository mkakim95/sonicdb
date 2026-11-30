import { expect, test, type Page } from "@playwright/test";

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
  targetKey: "route-1",
};

async function native(
  page: Page,
  connection: typeof profile & { readOnly?: boolean } = profile,
) {
  await page.addInitScript((only) => {
    const unit = String.fromCharCode(0x1f);
    const clickhouse = only.engine === "clickhouse";
    const state = {
      sql: [] as string[],
      historyTemplates: [] as string[],
      relationCalls: [] as string[],
      groupReads: 0,
      failNext: false,
      holdApply: false,
      releaseApply: null as (() => void) | null,
      rowKey: true,
      cellDelayMs: 0,
      cellReadsCompleted: 0,
      imports: [] as any[],
      importFailure: "",
      failVersionRow: -1,
      editReads: [] as { rows: number[]; columns: number[] }[],
      transaction: "none" as "none" | "active" | "failed",
      results: {} as Record<
        string,
        { columns: string[]; rows: (string | null)[][] }
      >,
      tables: {
        accounts: {
          columns: ["id", "name", "note"],
          rows: [
            ["1", "a", null],
            ["2", "b", "x"],
          ],
        },
        orders: {
          columns: ["id", "user_id"],
          rows: [
            ["1", "42"],
            ["2", null],
          ],
        },
        users: { columns: ["id", "name"], rows: [["42", "Ada"]] },
      } as Record<string, { columns: string[]; rows: (string | null)[][] }>,
    };
    Object.assign(window, {
      __editTest: state,
      isTauri: true,
      __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
    });
    const reply = (nodes: unknown[]) => ({
      nodes,
      truncated: false,
      source: "server",
      loadedAtMs: Date.now(),
      warning: null,
    });
    const node = (
      id: string,
      kind: string,
      name: string,
      expandable = true,
      detail = "",
      primaryKey = false,
    ) => ({ id, kind, name, detail, expandable, primaryKey });
    const relation = (name: string) =>
      clickhouse
        ? `t${unit}analytics${unit}${name}`
        : `t${unit}analytics${unit}public${unit}${name}`;
    const group = (name: string, slug: string) =>
      `g${unit}analytics${unit}public${unit}${name}${unit}${slug}`;
    const info = (name: string) => {
      const columns = state.tables[name]!.columns.map((column) => ({
        name: column,
        dataType: column === "id" ? "bigint" : "text",
        notNull: column === "id",
        hasDefault: column === "id",
        generated: clickhouse && column === "note",
        identityAlways: false,
      }));
      return {
        view: false,
        columns,
        rowKey: state.rowKey
          ? { kind: "primary", name: `${name}_pkey`, columns: ["id"] }
          : null,
        keys: [{ kind: "primary", name: `${name}_pkey`, columns: ["id"] }],
        foreignKeys:
          name === "orders"
            ? [
                {
                  name: "orders_user_id_fkey",
                  columns: ["user_id"],
                  targetNamespace: "public",
                  targetRelation: "users",
                  targetColumns: ["id"],
                },
              ]
            : [],
        referencedBy:
          name === "users"
            ? [
                {
                  name: "orders_user_id_fkey",
                  sourceNamespace: "public",
                  sourceRelation: "orders",
                  columns: ["user_id"],
                  targetColumns: ["id"],
                },
              ]
            : [],
        indexes: [
          {
            name: `${name}_pkey`,
            columns: ["id"],
            definition: "CREATE UNIQUE INDEX",
            unique: true,
            primary: true,
            method: "btree",
          },
        ],
      };
    };
    let handler = 0;
    Object.assign(window.__TAURI_INTERNALS__ as object, {
      transformCallback: () => ++handler,
      invoke: async (
        command: string,
        args: Record<string, any> = {},
      ): Promise<unknown> => {
        if (command === "query_safety") return [];
        if (command === "plugin:event|listen") return args.handler;
        if (command === "plugin:event|unlisten") return null;
        if (command === "list_connections") return [only];
        if (command === "metadata_children") {
          const parent = (args.parentId as string | null) ?? null;
          if (parent === null)
            return reply([node(`d${unit}analytics`, "database", "analytics")]);
          if (clickhouse && parent === `d${unit}analytics`)
            return reply(
              Object.keys(state.tables).map((name) =>
                node(relation(name), "table", name, true, "Memory"),
              ),
            );
          if (parent === `d${unit}analytics`)
            return reply([
              node(`n${unit}analytics${unit}public`, "namespace", "public"),
            ]);
          if (parent === `n${unit}analytics${unit}public`)
            return reply(
              Object.keys(state.tables).map((name) =>
                node(relation(name), "table", name),
              ),
            );
          if (parent?.startsWith(`g${unit}`)) {
            state.groupReads++;
            if (parent === group("orders", "foreign-keys"))
              return reply([
                node(
                  `e${unit}analytics${unit}public${unit}orders${unit}foreign-keys${unit}orders_user_id_fkey`,
                  "foreignKey",
                  "orders_user_id_fkey",
                  false,
                  "(user_id) → public.users(id)",
                ),
              ]);
            return reply([]);
          }
          if (parent?.startsWith(`t${unit}`)) {
            const name = parent.split(unit).at(-1)!;
            return reply([
              node(group(name, "keys"), "group", "keys"),
              node(group(name, "foreign-keys"), "group", "foreign keys"),
              node(group(name, "indexes"), "group", "indexes"),
              ...state.tables[name]!.columns.map((column) =>
                node(
                  `c${unit}analytics${unit}public${unit}${name}${unit}${column}`,
                  "column",
                  column,
                  false,
                  column === "id" ? "bigint" : "text",
                  column === "id",
                ),
              ),
            ]);
          }
          return reply([]);
        }
        if (command === "metadata_search")
          return { hits: [], truncated: false, scope: [] };
        if (command === "metadata_relation") {
          state.relationCalls.push(String(args.nodeId));
          return info(String(args.nodeId).split(unit).at(-1)!);
        }
        if (command === "prepare_csv_import")
          return {
            status: "selected",
            path: "/tmp/data.csv",
            name: "data.csv",
            fingerprint: "previewed",
            headers: ["ID", "name", "extra"],
            sample: [
              ["3", "Cara", "unused"],
              ["4", "Dan", "unused"],
            ],
            rows: 2,
          };
        if (command === "import_csv") {
          state.imports.push(args);
          if (state.importFailure) throw state.importFailure;
          state.tables.accounts.rows.push(
            ["3", "Cara", null],
            ["4", "Dan", null],
          );
          return { rowsImported: 2 };
        }
        if (command === "execute_query") {
          const sql = String(args.sql ?? "");
          state.sql.push(sql);
          if (typeof args.historySql === "string")
            state.historyTemplates.push(args.historySql);
          const plainSelect =
            /^SELECT \* FROM "public"\."accounts"(?: WHERE id = (?:1|\(1\)))?(?: ORDER BY id)?(?: LIMIT 1)?(?: OFFSET 0)?;?$/.test(
              sql,
            );
          const edited = sql.startsWith("DO ") || sql.startsWith("SAVEPOINT ");
          if (edited && state.holdApply)
            await new Promise<void>((resolve) => {
              state.releaseApply = resolve;
            });
          const failed = edited && state.failNext;
          if (failed) state.failNext = false;
          const name =
            /FROM "public"\."([^"]+)"/.exec(sql)?.[1] ??
            /FROM `analytics`\.`([^`]+)`/.exec(sql)?.[1] ??
            "accounts";
          const table = state.tables[name]!;
          const count = sql.startsWith("SELECT count(*)");
          const filter = /WHERE "([^"]+)" = E'([^']+)'/.exec(sql);
          const allRows = edited
            ? []
            : count
              ? [[String(table.rows.length)]]
              : table.rows.filter(
                  (row) =>
                    !filter ||
                    row[table.columns.indexOf(filter[1]!)] === filter[2],
                );
          const offset = Number(/OFFSET (\d+)/.exec(sql)?.[1] ?? 0);
          const limit = Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? allRows.length);
          const rows = count ? allRows : allRows.slice(offset, offset + limit);
          const columns = count ? ["count"] : table.columns;
          const resultId = String(args.queryId);
          state.results[resultId] = { columns, rows };
          return {
            queryId: args.queryId,
            status: failed ? "failed" : "completed",
            elapsedMs: 1,
            rowsSeen: String(rows.length),
            message: failed
              ? "PostgreSQL rejected the operation (SQLSTATE P0001)."
              : "Done",
            session: {
              profileId: only.id,
              engine: only.engine,
              activity: "idle",
              transaction: state.transaction,
              affinity: "clean",
              connected: true,
              queryId: null,
              transactionStartedAt: null,
              capabilities: ["sessionState"],
            },
            result: {
              resultId,
              status: failed ? "failed" : "completed",
              sets: edited
                ? []
                : [
                    {
                      columns: columns.map((column) => ({
                        name: column,
                        nativeType: column === "id" ? "int8" : "text",
                        nativeTypeId: null,
                        typeModifier: null,
                        nullable: column !== "id",
                        representation: "text",
                      })),
                      rowCount: rows.length,
                      rowVersions: (!!args.tableRead || plainSelect) && !count,
                    },
                  ],
              rowsRetained: rows.length,
              retainedBytes: rows.length * 8,
              limitReason: null,
              tableNodeId:
                args.tableRead?.nodeId ??
                (plainSelect ? relation("accounts") : null),
            },
            messages: failed
              ? [
                  {
                    kind: "error",
                    text: "ERROR: The row with id = 2 matched 0 rows, so nothing was saved.",
                    sqlState: "P0001",
                    position: null,
                    truncated: false,
                  },
                ]
              : [],
            messagesTruncated: false,
          };
        }
        if (command === "result_viewport" || command === "result_copy_range") {
          const result = state.results[String(args.resultId)];
          const start = Number(args.rowStart ?? 0);
          const end =
            command === "result_viewport"
              ? start + Number(args.rowCount)
              : Number(args.rowEnd);
          const columnStart = Number(args.columnStart ?? 0);
          const columnEnd =
            command === "result_viewport"
              ? columnStart + Number(args.columnCount)
              : Number(args.columnEnd);
          // The backend's 1 MiB bound on an exact copy, for a cell marked huge.
          if (
            command === "result_copy_range" &&
            (result?.rows ?? [])
              .slice(start, end)
              .some((row) =>
                row
                  .slice(columnStart, columnEnd)
                  .some((value) => value === "<huge>"),
              )
          )
            throw "Copy is limited to 1 MiB of exact values. Export this result instead.";
          const rows = (result?.rows ?? []).slice(start, end).map((row) =>
            row.slice(columnStart, columnEnd).map((value) =>
              command === "result_viewport"
                ? {
                    text: value ?? "",
                    isNull: value === null,
                    truncated: false,
                    encoding: "utf8",
                  }
                : {
                    data: value ?? "",
                    isNull: value === null,
                    encoding: "utf8",
                  },
            ),
          );
          return command === "result_viewport"
            ? { rowStart: start, columnStart, rows }
            : rows;
        }
        if (command === "result_edit_rows") {
          const rows = args.rows as number[];
          const columns = args.columns as number[];
          state.editReads.push({ rows, columns });
          const result = state.results[String(args.resultId)];
          return rows.map((row) => {
            if (row === state.failVersionRow || !result?.rows[row])
              throw "This row has no reliable version. Reload the page before editing.";
            return {
              row,
              cells: columns.map((column) => {
                const data = result.rows[row]![column] ?? null;
                if (data === "<huge>")
                  throw "Copy is limited to 1 MiB of exact values. Export this result instead.";
                return {
                  data: data ?? "",
                  isNull: data === null,
                  encoding: "utf8",
                };
              }),
              version: { tableOid: "16384", xmin: "8", ctid: `(0,${row + 1})` },
            };
          });
        }
        if (command === "result_row_version") {
          if (Number(args.row) === state.failVersionRow) return null;
          const result = state.results[String(args.resultId)];
          return result?.rows[Number(args.row)]
            ? {
                tableOid: "16384",
                xmin: "8",
                ctid: `(0,${Number(args.row) + 1})`,
              }
            : null;
        }
        if (command === "result_copy_cell" || command === "result_cell") {
          if (state.cellDelayMs)
            await new Promise((resolve) =>
              setTimeout(resolve, state.cellDelayMs),
            );
          state.cellReadsCompleted++;
          const value =
            state.results[String(args.resultId)]?.rows[
              Number(args.row ?? args.rowIndex)
            ]?.[Number(args.column ?? args.columnIndex)] ?? null;
          return {
            data: value ?? "",
            isNull: value === null,
            encoding: "utf8",
            offset: 0,
            nextOffset: value?.length ?? 0,
            totalBytes: value?.length ?? 0,
          };
        }
        return null;
      },
    });
  }, connection);
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption(profile.id);
}

async function openTable(page: Page, name: string, clickhouse = false) {
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  if (!clickhouse) await tree.getByRole("treeitem", { name: "public" }).click();
  await tree.getByRole("treeitem", { name }).dblclick();
  await expect(page.getByRole("grid", { name: "Query results" })).toBeVisible();
}
const sql = (page: Page) =>
  page.evaluate(() => (window as any).__editTest.sql as string[]);
const cell = (page: Page, row: number, column: string) =>
  page.getByRole("gridcell", { name: `Row ${row}, ${column}` });

test("plain SELECT stages an update and Apply refreshes that SELECT", async ({
  page,
}) => {
  await native(page);
  const statement = 'SELECT * FROM "public"."accounts";';
  const editor = page.locator(".cm-content");
  await editor.fill(statement);
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(cell(page, 1, "name")).toBeVisible();
  await cell(page, 1, "name").dblclick();
  const input = page.getByRole("textbox", { name: "Edit name" });
  await expect(input).toBeVisible();
  await input.fill("Changed in SELECT");
  await input.press("Enter");
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  expect(await sql(page)).toEqual([statement]);
  await expect(
    page.getByRole("button", { name: "Add row", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();
  const statements = await sql(page);
  expect(statements).toHaveLength(3);
  expect(statements[1]).toContain(
    'UPDATE "public"."accounts" SET "name" = E\'Changed in SELECT\' WHERE "id" = E\'1\'',
  );
  expect(statements[2]).toBe(statement);
  await expect(editor).toHaveText(statement);
});

test("applying edits reruns the parameterized SELECT and keeps its history template", async ({
  page,
}) => {
  await native(page);
  const statement = 'SELECT * FROM "public"."accounts" WHERE id = :id;';
  const editor = page.locator(".cm-content");
  await editor.fill(statement);
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  const params = page.getByRole("dialog", { name: "Query parameters" });
  await params.getByLabel("Type for :id").selectOption("number");
  await params.getByLabel(":id", { exact: true }).fill("1");
  await params.getByRole("button", { name: "Run query", exact: true }).click();
  await cell(page, 1, "name").dblclick();
  const input = page.getByRole("textbox", { name: "Edit name" });
  await input.fill("Updated");
  await input.press("Enter");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__editTest.historyTemplates),
    )
    .toEqual([statement, statement]);
  await expect(editor).toHaveText(statement);
});

test("SELECT with a JOIN remains read-only after an editable single-table SELECT", async ({
  page,
}) => {
  await native(page);
  const editor = page.locator(".cm-content");
  await editor.fill('SELECT * FROM "public"."accounts";');
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(cell(page, 1, "name")).toBeVisible();
  await editor.fill(
    'SELECT * FROM "public"."accounts" JOIN "public"."users" USING (id);',
  );
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(
    page.getByRole("note").filter({ hasText: "single-table SELECT" }),
  ).toBeVisible();
  await cell(page, 1, "name").dblclick();
  await expect(page.getByRole("textbox", { name: "Edit name" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toHaveCount(0);
  expect(await sql(page)).toHaveLength(2);
});

test("a filtered SELECT applies by row key and refreshes its original clauses", async ({
  page,
}) => {
  await native(page);
  const editor = page.locator(".cm-content");
  const original =
    'SELECT * FROM "public"."accounts" WHERE id = 1 ORDER BY id LIMIT 1 OFFSET 0;';
  await editor.fill(original);
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await cell(page, 1, "name").dblclick();
  const input = page.getByRole("textbox", { name: "Edit name" });
  await input.fill("Filtered change");
  await input.press("Enter");
  const typed = 'SELECT * FROM "public"."users";';
  await editor.fill(typed);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toHaveCount(0);
  const statements = await sql(page);
  expect(statements).toHaveLength(3);
  expect(statements[1]).toContain("WHERE \"id\" = E'1' AND tableoid");
  expect(statements[2]).toBe(original);
  await expect(editor).toHaveText(typed);
});

test("an in-flight Apply disables Revert and retains the draft on failure", async ({
  page,
}) => {
  await native(page);
  await page.locator(".cm-content").fill('SELECT * FROM "public"."accounts";');
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await cell(page, 1, "name").dblclick();
  const input = page.getByRole("textbox", { name: "Edit name" });
  await input.fill("Pending");
  await input.press("Enter");
  await page.evaluate(() => {
    const state = (window as any).__editTest;
    state.holdApply = true;
    state.failNext = true;
  });
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const bar = page.getByRole("group", { name: "Pending changes" });
  await expect(
    bar.getByRole("button", { name: "Revert", exact: true }),
  ).toBeDisabled();
  await page.evaluate(() => (window as any).__editTest.releaseApply());
  await expect(bar.getByRole("alert")).toBeVisible();
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
});

test("editing and grid shortcut submit one checked block, then reload", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  await page.getByRole("grid", { name: "Query results" }).press("Meta+Enter");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();
  const statements = await sql(page);
  expect(statements).toHaveLength(3);
  expect(statements[1]).toContain(`SET "name" = E'Ann' WHERE "id" = E'1'`);
  expect(statements[2]).toBe(statements[0]);
});

test("a read-only connection shows table data without edit or import controls", async ({
  page,
}) => {
  await native(page, { ...profile, readOnly: true });
  await openTable(page, "accounts");
  await expect(
    page.getByRole("note").filter({ hasText: "This connection is read-only." }),
  ).toHaveCount(0);
  await expect(page.getByText("Read only", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import CSV" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add row" })).toHaveCount(0);
  await cell(page, 1, "name").dblclick();
  await expect(page.getByRole("textbox", { name: "Edit name" })).toHaveCount(0);
  expect(await sql(page)).toHaveLength(1);
});

test("a failed SQL safety check preserves pending edits without saving or reloading", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Unsaved");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await page.evaluate(() => {
    const internal = (window as any).__TAURI_INTERNALS__;
    const invoke = internal.invoke;
    internal.invoke = (command: string, args: unknown) =>
      command === "query_safety"
        ? Promise.reject(new Error("Safety check unavailable"))
        : invoke(command, args);
  });
  await page.getByRole("grid", { name: "Query results" }).press("Meta+Enter");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeVisible();
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("Nothing was run");
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  await expect(cell(page, 1, "name")).toContainText("Unsaved");
  expect(await sql(page)).toHaveLength(1);
});

test("typing into a selected cell starts an editor with the typed letter", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.getByRole("grid", { name: "Query results" }).press("Z");
  await expect(page.getByRole("textbox", { name: "Edit name" })).toHaveValue(
    "Z",
  );
});

test("a late exact-value read does not replace text typed in the inspector", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__editTest.tables.accounts.rows[0][1] = "x".repeat(1001);
  });
  await openTable(page, "accounts");
  await page.evaluate(() => ((window as any).__editTest.cellDelayMs = 350));
  await cell(page, 1, "name").dblclick();
  const editor = page.getByRole("textbox", { name: "Edit value" });
  await editor.fill("draft typed while reading");
  await page.waitForFunction(
    () => (window as any).__editTest.cellReadsCompleted >= 2,
  );
  await expect(editor).toHaveValue("draft typed while reading");
});

test("Set NULL, Revert and Preview SQL reflect pending changes", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set NULL" }).click();
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Preview SQL" }).click();
  await expect(
    page.getByRole("dialog", { name: "Pending changes as SQL" }),
  ).toContainText(`"name" = NULL`);
  await page
    .getByRole("dialog", { name: "Pending changes as SQL" })
    .getByRole("button", { name: "Close" })
    .click();
  await cell(page, 1, "name").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert Cell" }).click();
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();
});

test("a failed save keeps the tint and shows the server's row error", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await page.evaluate(() => ((window as any).__editTest.failNext = true));
  await page
    .getByRole("group", { name: "Pending changes" })
    .getByRole("button", { name: "Apply", exact: true })
    .click();
  await expect(
    page.getByRole("group", { name: "Pending changes" }).getByRole("alert"),
  ).toContainText("id = 2 matched 0 rows");
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
});

test("paging asks before discarding pending edits", async ({ page }) => {
  await native(page);
  await page.evaluate(() => {
    const rows = (window as any).__editTest.tables.accounts.rows;
    for (let id = 3; id <= 501; id++)
      rows.push([String(id), `person ${id}`, null]);
  });
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await page
    .getByRole("group", { name: "Result pages" })
    .getByRole("button", { name: "Next page" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Unsaved changes" }),
  ).toBeVisible();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Cancel" })
    .click();
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  await page.evaluate(() => ((window as any).__editTest.failNext = true));
  await page
    .getByRole("group", { name: "Result pages" })
    .getByRole("button", { name: "Next page" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText(
    "id = 2 matched 0 rows",
  );
});

test("a relation without a row key explains why its cells are read-only", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => ((window as any).__editTest.rowKey = false));
  await openTable(page, "accounts");
  await expect(page.getByRole("note")).toContainText(
    "No usable key uniquely identifies all selected rows",
  );
  await expect(page.getByRole("button", { name: "Import CSV" })).toBeVisible();
  await page.locator("main").evaluate((main) => {
    main.style.setProperty("--results-height", "480px");
  });
  await cell(page, 1, "name").dblclick();
  await expect(page.getByRole("textbox", { name: "Edit name" })).toBeHidden();
});

test("the editor shortcut runs its SQL after the pending-change guard", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await page.getByLabel("SQL editor").click();
  await page.getByLabel("SQL editor").press("Meta+Enter");
  await expect(
    page.getByRole("dialog", { name: "Unsaved changes" }),
  ).toBeVisible();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Discard" })
    .click();
  expect((await sql(page)).at(-1)).toBe(
    `SELECT * FROM "public"."accounts" LIMIT 500`,
  );
});

test("Apply and close keeps a tab with an open user transaction", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(
    () => ((window as any).__editTest.transaction = "active"),
  );
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await page.getByRole("button", { name: "Close public.accounts" }).click();
  const dialog = page
    .getByRole("dialog")
    .filter({ hasText: "Close public.accounts?" });
  await dialog.getByRole("button", { name: "Apply and close" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("Commit or roll back");
  expect(await sql(page)).toHaveLength(1);
});

test("row shortcuts add, delete, and duplicate without reusing a default key", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.focus();
  await grid.press("Meta+n");
  await expect(
    page.getByRole("gridcell", { name: "New row 1, id" }),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "Edit id" }).press("Escape");
  await page.getByRole("rowheader", { name: "Row 2" }).click();
  await grid.press("Meta+Backspace");
  await expect(
    page.getByRole("rowheader", { name: "Row 2" }).locator(".."),
  ).toHaveClass(/row-deleted/);
  await page.getByRole("rowheader", { name: "Row 1", exact: true }).click();
  await grid.press("Meta+d");
  await expect(
    page.getByRole("gridcell", { name: "New row 2, id" }),
  ).toHaveText("<default>");
  await page
    .getByRole("group", { name: "Pending changes" })
    .getByRole("button", { name: "Preview SQL" })
    .click();
  const preview = page.getByRole("dialog", { name: "Pending changes as SQL" });
  await expect(preview).toContainText("DELETE FROM");
  await expect(preview).toContainText("INSERT INTO");
});

test("new and deleted rows submit together with defaults", async ({ page }) => {
  await native(page);
  await openTable(page, "accounts");
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.focus();
  await grid.press("Meta+n");
  await page.getByRole("textbox", { name: "Edit id" }).fill("3");
  await page.getByRole("textbox", { name: "Edit id" }).press("Enter");
  await page.getByRole("rowheader", { name: "Row 2", exact: true }).click();
  await grid.press("Meta+Backspace");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("1 insert · 1 delete");
  await page
    .getByRole("group", { name: "Pending changes" })
    .getByRole("button", { name: "Apply", exact: true })
    .click();
  const statements = await sql(page);
  expect(statements).toHaveLength(3);
  expect(statements[1]).toContain(`DELETE FROM "public"."accounts"`);
  expect(statements[1]).toContain(`INSERT INTO "public"."accounts"`);
  expect(statements[1]!.indexOf("DELETE FROM")).toBeLessThan(
    statements[1]!.indexOf("INSERT INTO"),
  );
  expect(statements[1]).toContain("DEFAULT");
});

test("Revert Cell on a new row restores DEFAULT after Set NULL", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page
    .locator("main")
    .evaluate((main) => main.style.setProperty("--results-height", "480px"));
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.focus();
  await grid.press("Meta+n");
  await page.getByRole("textbox", { name: "Edit id" }).press("Escape");
  const inserted = page.getByRole("gridcell", { name: "New row 1, name" });
  await inserted.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set NULL" }).click();
  await expect(inserted).toHaveText("NULL");
  await inserted.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert Cell" }).click();
  await expect(inserted).toHaveText("<default>");
});

test("deleting a selection of new rows removes every selected insert", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page
    .locator("main")
    .evaluate((main) => main.style.setProperty("--results-height", "480px"));
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.focus();
  for (let index = 0; index < 3; index++) {
    await grid.press("Meta+n");
    await page
      .getByRole("textbox", { name: "Edit id" })
      .fill(String(index + 3));
    await page.getByRole("textbox", { name: "Edit id" }).press("Enter");
  }
  await expect(page.getByRole("rowheader", { name: /New row/ })).toHaveCount(3);
  await page.getByRole("rowheader", { name: "New row 1" }).click();
  await page
    .getByRole("rowheader", { name: "New row 2" })
    .click({ modifiers: ["Shift"] });
  await grid.press("Meta+Backspace");
  await expect(page.getByRole("rowheader", { name: /New row/ })).toHaveCount(1);
  await expect(
    page.getByRole("gridcell", { name: "New row 1, id" }),
  ).toHaveText("5");
});

test("a relation shows key groups before columns and marks its primary key", async ({
  page,
}) => {
  await native(page);
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  await tree.getByRole("treeitem", { name: "public" }).click();
  await tree.getByRole("treeitem", { name: "orders" }).click();
  const labels = await tree.getByRole("treeitem").allInnerTexts();
  const at = (text: string) =>
    labels.findIndex((label) => label.includes(text));
  expect(at("keys")).toBeLessThan(at("user_id"));
  expect(at("foreign keys")).toBeLessThan(at("user_id"));
  await expect(tree.getByLabel("Primary key")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__editTest.groupReads)).toBe(
    0,
  );
  await tree.getByRole("treeitem", { name: "foreign keys" }).click();
  await expect(
    tree.getByRole("treeitem", { name: /orders_user_id_fkey/ }),
  ).toContainText("(user_id) → public.users(id)");
  expect(await page.evaluate(() => (window as any).__editTest.groupReads)).toBe(
    1,
  );
});

test("foreign key cells and referenced rows open filtered target tabs", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "orders");
  await expect(page.getByLabel("Foreign key to public.users")).toBeVisible();
  await cell(page, 1, "user_id").click({ button: "right" });
  await page.getByRole("menuitem", { name: /Go to Referenced Row/ }).click();
  await expect(page.getByLabel("SQL editor")).toContainText(
    `SELECT * FROM "public"."users" WHERE "id" = E'42' LIMIT 500`,
  );
  expect((await sql(page)).at(-1)).toBe(
    `SELECT * FROM "public"."users" WHERE "id" = E'42' LIMIT 500`,
  );
  await page
    .getByRole("rowheader", { name: "Row 1" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "public.orders (user_id)" }).click();
  expect((await sql(page)).at(-1)).toContain(`WHERE "user_id" = E'42'`);
});

test("an edit abandoned before filtering never lands on the row the filter shows", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).press("Escape");
  // Nothing changed, so filtering does not ask; the grid now shows id 2 first.
  await page.getByLabel("WHERE clause").fill(`"id" = E'2'`);
  await page.getByLabel("WHERE clause").press("Enter");
  await expect(cell(page, 1, "name")).toHaveText("b");
  await cell(page, 1, "name").dblclick();
  await expect(page.getByRole("textbox", { name: "Edit name" })).toHaveValue(
    "b",
  );
  await page.getByRole("textbox", { name: "Edit name" }).fill("Bee");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("1 update");
  await page.getByRole("grid", { name: "Query results" }).press("Meta+Enter");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();
  const submitted = (await sql(page)).find((statement) =>
    statement.startsWith("DO "),
  );
  expect(submitted).toContain(`SET "name" = E'Bee' WHERE "id" = E'2'`);
  expect(submitted).not.toContain(`WHERE "id" = E'1'`);
});

test("the inspector edits only the cell it was opened for", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__editTest.tables.accounts.rows[0][1] =
      "line one\nline two";
  });
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await expect(page.getByRole("textbox", { name: "Edit value" })).toBeVisible();
  // Another cell is only inspected, never edited through the old editor.
  await cell(page, 2, "note").click();
  await expect(page.getByRole("textbox", { name: "Edit value" })).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toBeHidden();
  // Back on the multi-line cell, a double-click edits it again and Apply lands.
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit value" }).fill("one\ntwo");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("1 update");
});

test("editable JSON opens a searchable view and keeps exact text for Apply", async ({
  page,
}) => {
  await native(page);
  const json = '{\n  "profile": {"name":"Ada","active":true}\n}';
  await page.evaluate((value) => {
    (window as any).__editTest.tables.accounts.rows[0][1] = value;
  }, json);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  await expect(inspector.getByLabel("Formatted JSON")).toBeVisible();
  await expect(
    inspector.getByRole("textbox", { name: "Edit value" }),
  ).toBeHidden();
  await inspector
    .getByRole("searchbox", { name: "Search in value" })
    .fill("Ada");
  await expect(inspector.locator("mark")).toHaveText("Ada");
  await inspector.getByRole("button", { name: "Edit" }).click();
  const editor = inspector.getByRole("textbox", { name: "Edit value" });
  await expect(editor).toHaveValue(json);
  await editor.fill('{"profile":{"name":"Grace"}}');
  await inspector.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("1 update");
});

test("a huge value blocks only its own cell, and says so", async ({ page }) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__editTest.tables.accounts.rows[0][2] = "<huge>";
  });
  await openTable(page, "accounts");
  // Another column of the same row still edits.
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).fill("Ann");
  await page.getByRole("textbox", { name: "Edit name" }).press("Enter");
  await expect(cell(page, 1, "name")).toHaveClass(/cell-changed/);
  // The huge cell itself cannot be read exactly, and the bar says why.
  // By keyboard: the floating pager covers this cell at the test's width.
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.press("ArrowRight");
  await grid.press("Enter");
  await expect(page.getByRole("textbox", { name: "Edit note" })).toBeHidden();
  await expect(
    page.getByRole("group", { name: "Pending changes" }).getByRole("alert"),
  ).toHaveText(
    "Could not read this row: Copy is limited to 1 MiB of exact values. Export this result instead.",
  );
});

test("CSV preview maps columns, imports rows, and refreshes the table", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  await expect(dialog).toContainText("data.csv · 2 data rows");
  await expect(
    dialog.getByRole("table", { name: "CSV preview" }),
  ).toContainText("Cara");
  await expect(dialog.getByLabel("Map CSV column ID")).toHaveValue("id");
  await expect(dialog.getByLabel("Map CSV column name")).toHaveValue("name");
  await expect(dialog.getByLabel("Map CSV column extra")).toHaveValue("");
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status")).toContainText("2 rows imported");
  await expect(cell(page, 3, "name")).toContainText("Cara");
  const imported = await page.evaluate(
    () => (window as any).__editTest.imports,
  );
  expect(imported).toHaveLength(1);
  expect(imported[0].mapping).toEqual(["id", "name", null]);
  expect(imported[0].expectedTargetKey).toBe("route-1");
});

test("CSV import reports the failing row and keeps the preview open", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__editTest.importFailure =
      "CSV data row 2 (column id): invalid input syntax (SQLSTATE 22P02).";
  });
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog.getByRole("alert")).toContainText("CSV data row 2");
  await expect(dialog.getByRole("alert")).toContainText(
    "No rows from this import were saved",
  );
});

test("ClickHouse CSV import maps writable columns and refreshes the table", async ({
  page,
}) => {
  await native(page, { ...profile, engine: "clickhouse", port: 8123 });
  await openTable(page, "accounts", true);
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into ClickHouse",
  });
  await expect(dialog.getByLabel("Map CSV column ID")).toHaveValue("id");
  await expect(dialog.getByLabel("Map CSV column name")).toHaveValue("name");
  await expect(dialog.getByLabel("Map CSV column extra")).toHaveValue("");
  await expect(dialog.getByRole("option", { name: /note/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status")).toContainText("2 rows imported");
  await expect(cell(page, 3, "name")).toContainText("Cara");
  const imported = await page.evaluate(
    () => (window as any).__editTest.imports,
  );
  expect(imported).toEqual([
    {
      profileId: profile.id,
      expectedTargetKey: profile.targetKey,
      nodeId: ["t", "analytics", "accounts"].join("\u001f"),
      path: "/tmp/data.csv",
      expectedFingerprint: "previewed",
      mapping: ["id", "name", null],
    },
  ]);
});

test("ClickHouse CSV import preserves an uncertain outcome", async ({
  page,
}) => {
  await native(page, { ...profile, engine: "clickhouse", port: 8123 });
  await page.evaluate(() => {
    (window as any).__editTest.importFailure =
      "ClickHouse import completion is unverified. Some rows may already have been inserted. Check the table before importing again.";
  });
  await openTable(page, "accounts", true);
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into ClickHouse",
  });
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Some rows may already have been inserted",
  );
  await expect(dialog.getByRole("alert")).not.toContainText(
    "No rows from this import were saved",
  );
});

test("Excel range paste stages a rectangle and leaves saving to Apply", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Ann\tfirst\r\nBee\tsecond\r\n");
    document
      .querySelector('[role="gridcell"][aria-label="Row 1, name"]')!
      .dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
  });
  await expect(cell(page, 1, "name")).toContainText("Ann");
  await expect(cell(page, 2, "note")).toContainText("second");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("2 updates");
  expect(
    await page.evaluate(() => (window as any).__editTest.editReads),
  ).toEqual([{ rows: [0, 1], columns: [0, 1, 2] }]);
  expect(
    (await sql(page)).filter((statement) => statement.startsWith("DO ")),
  ).toHaveLength(0);
});

test("deleting a row selection prepares it in one exact-value read", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("rowheader", { name: "Row 1", exact: true }).click();
  await page
    .getByRole("rowheader", { name: "Row 2", exact: true })
    .click({ modifiers: ["Shift"] });
  await page
    .getByRole("grid", { name: "Query results" })
    .press("Meta+Backspace");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("2 deletes");
  expect(
    await page.evaluate(() => (window as any).__editTest.editReads),
  ).toEqual([{ rows: [0, 1], columns: [0] }]);
  await page.getByRole("button", { name: "Preview SQL" }).click();
  const preview = page.getByRole("dialog", { name: "Pending changes as SQL" });
  await expect(preview).toContainText(`ctid = E'(0,1)'`);
  await expect(preview).toContainText(`ctid = E'(0,2)'`);
  expect(
    (await sql(page)).filter((statement) => statement.startsWith("DO ")),
  ).toHaveLength(0);
});

test("Excel range paste can fill newly added PostgreSQL rows", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Add row" }).click();
  await page.getByRole("gridcell", { name: "New row 1, name" }).click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Eva\tmemo\nFinn\tmore\n");
    document
      .querySelector('[role="gridcell"][aria-label="New row 1, name"]')!
      .dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
  });
  await expect(
    page.getByRole("gridcell", { name: "New row 1, name" }),
  ).toContainText("Eva");
  await expect(
    page.getByRole("gridcell", { name: "New row 2, note" }),
  ).toContainText("more");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("2 inserts");
});

test("a failed row read leaves an Excel paste unapplied", async ({ page }) => {
  await native(page);
  await page.evaluate(() => ((window as any).__editTest.failVersionRow = 1));
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Ann\tfirst\nBee\tsecond\n");
    document
      .querySelector('[role="gridcell"][aria-label="Row 1, name"]')!
      .dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
  });
  await expect(page.locator(".grid-error[role='alert']")).toContainText(
    "version",
  );
  await expect(cell(page, 1, "name")).toContainText("a");
  await expect(cell(page, 1, "name")).not.toHaveClass(/cell-changed/);
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toContainText("0 changes");
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toBeDisabled();
});
