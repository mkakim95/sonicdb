import { chooseConnection } from "./chooseConnection";
import type { CommandArgs } from "../../src/ipc/commands";
import type { ExactCell } from "../../src/ipc/generated/ExactCell";
import type { RelationInfo } from "../../src/ipc/generated/RelationInfo";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

const profile: ConnectionProfile & { id: string } = {
  ...nativeProfileDefaults,
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql" as const,
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable" as const,
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
  targetKey: "route-1",
};

async function native(page: Page, connection = profile) {
  await installNativeMock(
    page,
    (only) => {
      const unit = String.fromCharCode(0x1f);
      const clickhouse = only.engine === "clickhouse";
      const callbacks = new Map<number, (event: unknown) => void>();
      const events = new Map<string, number>();
      const state = {
        sql: [] as string[],
        historyTemplates: [] as string[],
        relationCalls: [] as string[],
        groupReads: 0,
        failNext: false,
        holdApply: false,
        releaseApply: null as (() => void) | null,
        confirmedQuits: 0,
        requestQuit: () => {
          const handler = events.get("request-app-close");
          if (handler === undefined)
            throw new Error("Quit handler is missing.");
          callbacks.get(handler)?.({
            event: "request-app-close",
            payload: null,
          });
        },
        binaryColumn: -1,
        rowKey: true,
        cellDelayMs: 0,
        cellReadsCompleted: 0,
        csvHeaders: null as string[] | null,
        imports: [] as CommandArgs<"import_csv">[],
        importFailure: "",
        pauseImport: false,
        stopUpload: null as (() => void) | null,
        failVersionRow: -1,
        editReads: [] as { rows: number[]; columns: number[] }[],
        viewportReads: 0,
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
      const reply = (nodes: MetadataNode[]) => ({
        nodes,
        truncated: false,
        source: "server" as const,
        loadedAtMs: Date.now(),
        warning: null,
      });
      const node = (
        id: string,
        kind: MetadataKind,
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
      const info = (name: string): RelationInfo => {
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
      async function readCell(
        resultId: string,
        row: number,
        column: number,
      ): Promise<ExactCell> {
        if (state.cellDelayMs)
          await new Promise((resolve) =>
            setTimeout(resolve, state.cellDelayMs),
          );
        state.cellReadsCompleted++;
        const value = state.results[resultId]?.rows[row]?.[column] ?? null;
        return {
          data: value ?? "",
          isNull: value === null,
          encoding: column === state.binaryColumn ? "hex" : "utf8",
          offset: 0,
          nextOffset: value?.length ?? 0,
          totalBytes: value?.length ?? 0,
        };
      }
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: (callback: (event: unknown) => void) => {
          callbacks.set(++handler, callback);
          return handler;
        },
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [only],
            confirm_app_close: () => {
              state.confirmedQuits++;
            },
            metadata_children: (args) => {
              const parent = args.parentId ?? null;
              if (parent === null)
                return reply([
                  node(`d${unit}analytics`, "database", "analytics"),
                ]);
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
            },
            metadata_search: () => ({
              failures: [],
              hits: [],
              truncated: false,
              scope: [],
            }),
            metadata_relation: (args) => {
              state.relationCalls.push(String(args.nodeId));
              return info(String(args.nodeId).split(unit).at(-1)!);
            },
            prepare_csv_import: () => ({ id: "source-1", name: "data.csv" }),
            release_csv_import: () => {},
            preview_csv_import: ({ options }) => {
              const headers = state.csvHeaders ?? ["ID", "name", "extra"];
              return {
                status: "selected",
                fingerprint: "previewed",
                headers: options.hasHeader
                  ? headers
                  : headers.map((_, index) => `Column ${index + 1}`),
                sample: state.csvHeaders
                  ? [headers.map(() => "3"), headers.map(() => "4")]
                  : [
                      ["3", "Cara", "unused"],
                      ["4", "Dan", "unused"],
                    ],
                rows: options.hasHeader ? 2 : 3,
              };
            },
            csv_import_progress: () => ({
              stage: "uploading",
              bytes: 4096,
              rows: 2,
            }),
            cancel_csv_import: () => {
              state.stopUpload?.();
              return true;
            },
            import_csv: async (args) => {
              if (state.pauseImport) {
                await new Promise<void>((resolve) => {
                  state.stopUpload = resolve;
                });
                throw "CSV import canceled. No rows from this import were saved.";
              }
              state.imports.push(args);
              if (state.importFailure) throw state.importFailure;
              state.tables.accounts.rows.push(
                ["3", "Cara", null],
                ["4", "Dan", null],
              );
              return { rowsImported: 2 };
            },
            execute_query: async (args) => {
              const sql = String(args.sql ?? "");
              state.sql.push(sql);
              if (typeof args.historySql === "string")
                state.historyTemplates.push(args.historySql);
              const plainSelect =
                /^SELECT \* FROM "public"\."accounts"(?: WHERE id = (?:1|\(1\)))?(?: ORDER BY id)?(?: LIMIT 1)?(?: OFFSET 0)?;?$/.test(
                  sql,
                );
              const edited =
                sql.startsWith("DO ") || sql.startsWith("SAVEPOINT ");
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
              const limit = Number(
                /LIMIT (\d+)/.exec(sql)?.[1] ?? allRows.length,
              );
              const rows = count
                ? allRows
                : allRows.slice(offset, offset + limit);
              const columns = count ? ["count"] : table.columns;
              const resultId = String(args.queryId);
              state.results[resultId] = { columns, rows };
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: failed ? ("failed" as const) : ("completed" as const),
                elapsedMs: 1,
                rowsSeen: String(rows.length),
                message: failed
                  ? "PostgreSQL rejected the operation (SQLSTATE P0001)."
                  : "Done",
                session: {
                  currentDatabase: null,
                  searchPath: null,
                  profileId: only.id,
                  engine: only.engine,
                  activity: "idle" as const,
                  transaction: state.transaction,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState"],
                },
                result: {
                  resultId,
                  status: failed ? ("failed" as const) : ("completed" as const),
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
                            representation: "text" as const,
                          })),
                          rowCount: rows.length,
                          rowVersions:
                            (!!args.tableRead || plainSelect) && !count,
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
            },
            result_viewport: (args) => {
              state.viewportReads++;
              const result = state.results[String(args.resultId)];
              const start = Number(args.rowStart ?? 0);
              const end = start + Number(args.rowCount);
              const columnStart = Number(args.columnStart ?? 0);
              const columnEnd = columnStart + Number(args.columnCount);
              // The backend's 1 MiB bound on an exact copy, for a cell marked huge.

              const rows = (result?.rows ?? []).slice(start, end).map((row) =>
                row.slice(columnStart, columnEnd).map((value) => ({
                  text: value ?? "",
                  isNull: value === null,
                  truncated: false,
                  encoding: "utf8" as const,
                })),
              );
              return { rowStart: start, columnStart, rows };
            },
            result_copy_range: async (args) => {
              if (state.cellDelayMs)
                await new Promise((resolve) =>
                  setTimeout(resolve, state.cellDelayMs),
                );
              const result = state.results[String(args.resultId)];
              const start = Number(args.rowStart ?? 0);
              const end = Number(args.rowEnd);
              const columnStart = Number(args.columnStart ?? 0);
              const columnEnd = Number(args.columnEnd);
              // The backend's 1 MiB bound on an exact copy, for a cell marked huge.
              if (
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
                row.slice(columnStart, columnEnd).map((value, i) => ({
                  data: value ?? "",
                  isNull: value === null,
                  encoding:
                    columnStart + i === state.binaryColumn
                      ? ("hex" as const)
                      : ("utf8" as const),
                })),
              );
              return rows;
            },
            result_edit_rows: (args) => {
              const rows = args.rows;
              const columns = args.columns;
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
                      encoding: "utf8" as const,
                    };
                  }),
                  version: {
                    tableOid: "16384",
                    xmin: "8",
                    ctid: `(0,${row + 1})`,
                  },
                };
              });
            },
            result_row_version: (args) => {
              if (Number(args.row) === state.failVersionRow) return null;
              const result = state.results[String(args.resultId)];
              return result?.rows[Number(args.row)]
                ? {
                    tableOid: "16384",
                    xmin: "8",
                    ctid: `(0,${Number(args.row) + 1})`,
                  }
                : null;
            },
            result_copy_cell: ({ resultId, row, column }) =>
              readCell(resultId, row, column),
            result_cell: ({ resultId, rowIndex, columnIndex }) =>
              readCell(resultId, rowIndex, columnIndex),
          },
          {
            plugins: {
              "plugin:event|listen": ({ event, handler }) => {
                events.set(event, handler);
                return handler;
              },
              "plugin:event|unlisten": ({ event, eventId }) => {
                callbacks.delete(eventId);
                events.delete(event);
              },
            },
          },
        ),
      });
    },
    connection,
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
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

test("a read-only connection shows table data without edit or import controls", async ({
  page,
}) => {
  await native(page, { ...profile, readOnly: true });
  await openTable(page, "accounts");
  await expect(
    page.getByRole("note").filter({ hasText: "This connection is read-only." }),
  ).toHaveCount(0);
  await expect(page.getByText("Read only", { exact: true })).toBeVisible();
  await expect(page.locator(".connection-node .read-only-badge")).toBeVisible();
  await expect(page.locator(".tab-item.active .read-only-badge")).toBeVisible();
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
    const internal = window.__TAURI_INTERNALS__;
    internal.invoke = window.__createNativeInvoke(
      {
        query_safety: () => {
          throw new Error("Safety check unavailable");
        },
      },
      { fallback: internal.invoke },
    );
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

test("the tab close shortcut protects text still in a grid cell editor", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  const editor = page.getByRole("textbox", { name: "Edit name" });
  await editor.fill("Ann");
  await editor.press("Meta+w");

  const dialog = page
    .getByRole("dialog")
    .filter({ hasText: "Close public.accounts?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(cell(page, 1, "name")).toHaveText("Ann");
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

test("an edit abandoned before filtering never lands on the row the filter shows", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page.getByRole("textbox", { name: "Edit name" }).press("Escape");
  // Nothing changed, so filtering does not ask; the grid now shows id 2 first.
  await page.getByRole("button", { name: "Filter", exact: true }).click();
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

test("CSV preview maps columns, imports rows, and refreshes the table", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  await expect(dialog).toContainText(
    "Destination: Warehouse · analytics · public.accounts",
  );
  await expect(dialog).toContainText("data.csv · 2 data rows");
  await expect(
    dialog.getByRole("table", { name: "CSV preview" }),
  ).toContainText("Cara");
  await expect(dialog.getByLabel("Map CSV column ID")).toHaveValue("id");
  await expect(dialog.getByLabel("Map CSV column name")).toHaveValue("name");
  await expect(dialog.getByLabel("Map CSV column extra")).toHaveValue("");
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.locator(".result-actions").getByRole("status"),
  ).toContainText("2 rows imported");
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
      "CSV data row 2 (column id): invalid input syntax (SQLSTATE 22P02). No rows from this import were saved.";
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

test("ClickHouse CSV import preserves an uncertain outcome", async ({
  page,
}) => {
  await native(page, { ...profile, engine: "clickhouse" as const, port: 8123 });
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
      .querySelector('[role="gridcell"][aria-label^="Row 1, name: "]')!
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

test("a failed row read leaves an Excel paste unapplied", async ({ page }) => {
  await native(page);
  await page.evaluate(() => ((window as any).__editTest.failVersionRow = 1));
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Ann\tfirst\nBee\tsecond\n");
    document
      .querySelector('[role="gridcell"][aria-label^="Row 1, name: "]')!
      .dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
  });
  const pasteError = page.getByRole("alert").filter({ hasText: "version" });
  await expect(pasteError).toBeVisible();
  await expect(cell(page, 1, "name")).toContainText("a");
  await expect(cell(page, 1, "name")).not.toHaveClass(/cell-changed/);
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Dismiss grid notice" }).click();
  await expect(pasteError).toHaveCount(0);
});
test("an untouched NULL stays NULL and an intentional empty string can be staged", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const note = cell(page, 1, "note");
  await note.click();
  const grid = page.getByRole("grid", { name: "Query results" });
  const input = page.getByRole("textbox", { name: "Edit note" });
  await grid.press("F2");
  await input.press("Enter");
  await expect(note).toHaveText("NULL");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toHaveCount(0);
  await grid.press("F2");
  await input.fill("temporary");
  await input.fill("");
  await input.press("Enter");
  await page.getByRole("button", { name: "Preview SQL" }).click();
  await expect(
    page.getByRole("dialog", { name: "Pending changes as SQL" }),
  ).toContainText(`SET "note" = E'' WHERE`);
});

test("rerunning a result guards the draft in an open inspector", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  await inspector.getByRole("button", { name: "Edit", exact: true }).click();
  const value = inspector.getByLabel("Edit value");
  await expect(value).toHaveValue("a");
  await value.fill("Do not lose this draft");
  const executionCount = () =>
    page.evaluate(() => (window as any).__editTest.sql.length);
  const before = await executionCount();
  const run = page.getByRole("button", { name: "Run query", exact: true });
  const guard = page.getByRole("dialog", { name: "Discard value changes" });
  await run.click();
  await guard.getByRole("button", { name: "Keep editing" }).click();
  await expect(value).toHaveValue("Do not lose this draft");
  expect(await executionCount()).toBe(before);
  await run.click();
  await guard.getByRole("button", { name: "Discard changes" }).click();
  await expect.poll(executionCount).toBe(before + 1);
  await expect(inspector).toBeVisible();
  await expect(value).toHaveCount(0);
});

test("CSV upload shows real progress and stays open until cancellation is confirmed", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.evaluate(() => {
    (window as any).__editTest.pauseImport = true;
  });
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  await page.setViewportSize({ width: 1280, height: 530 });
  await expect(
    dialog.getByRole("button", { name: "Import 2 rows" }),
  ).toBeVisible();
  const geometry = await dialog.evaluate((d) => {
    const body = d.querySelector(".csv-import-body")!;
    const footer = d.querySelector("footer")!;
    const header = d.querySelector("header")!;
    const top = header.getBoundingClientRect().top,
      bottom = footer.getBoundingClientRect().bottom;
    body.scrollTop = body.scrollHeight;
    return {
      scrollable: body.scrollTop > 0,
      pinned:
        top === header.getBoundingClientRect().top &&
        bottom === footer.getBoundingClientRect().bottom &&
        bottom <= window.innerHeight,
    };
  });
  expect(geometry).toEqual({ scrollable: true, pinned: true });
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog.getByRole("status")).toContainText("4.0 KiB sent");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel import" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "No rows from this import were saved",
  );
  await expect(
    dialog.getByRole("button", { name: "Import 2 rows" }),
  ).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__editTest.imports)).toEqual(
    [],
  );
});
