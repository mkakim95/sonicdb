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
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
  await page.getByLabel("SQL editor").click();
  await page.getByLabel("SQL editor").press("Meta+Enter");
  await expect(
    page.getByRole("dialog", { name: "Unsaved changes" }),
  ).toBeVisible();
  const pending = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect(pending.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(pending.getByRole("button")).toHaveText([
    "Discard",
    "Cancel",
    "Apply",
  ]);
  await pending.getByRole("button", { name: "Discard" }).click();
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

test("closing a tab with pending table edits asks before discarding them", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  const editor = page.getByRole("textbox", { name: "Edit name" });
  await editor.fill("Ann");
  await editor.press("Enter");

  const close = page.getByRole("button", { name: "Close public.accounts" });
  await close.click();
  const dialog = page
    .getByRole("dialog")
    .filter({ hasText: "Close public.accounts?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(cell(page, 1, "name")).toHaveText("Ann");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeVisible();

  await close.click();
  await dialog.getByRole("button", { name: "Discard and close" }).click();
  await expect(close).toHaveCount(0);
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

test("Keep editing is disabled while applying changes before Quit", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  const editor = page.getByRole("textbox", { name: "Edit name" });
  await editor.fill("Ann");
  await editor.press("Enter");
  await page.evaluate(() => {
    const state = (window as any).__editTest;
    state.holdApply = true;
    state.requestQuit();
  });

  const dialog = page.getByRole("dialog").filter({ hasText: "Close SonicDB?" });
  await dialog.getByRole("button", { name: "Apply and close" }).click();
  await page.waitForFunction(() => !!(window as any).__editTest.releaseApply);
  await page.keyboard.press("Escape");
  await expect(
    dialog.getByRole("button", { name: "Applying…" }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "Keep editing" }),
  ).toBeDisabled();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => (window as any).__editTest.releaseApply());

  await expect(dialog).toBeHidden();
  await expect.poll(() => sql(page)).toHaveLength(3);
  await expect
    .poll(() => page.evaluate(() => (window as any).__editTest.confirmedQuits))
    .toBe(1);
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
  await grid.press("Meta+Home");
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

test("the inspector edits a default into an empty value or NULL", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page
    .locator("main")
    .evaluate((main) => main.style.setProperty("--results-height", "480px"));
  const grid = page.getByRole("grid", { name: "Query results" });
  await grid.press("Meta+n");
  await page.getByRole("textbox", { name: "Edit id" }).press("Escape");
  const inserted = grid.getByRole("gridcell", { name: "New row 1, name" });
  await inserted.click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true });
  const value = inspector.getByLabel("Exact cell value");
  await expect(value).toHaveText("<default>");
  await expect(value.locator('[data-value-kind="default"]')).toBeVisible();
  await expect(inserted.locator('[data-value-kind="default"]')).toBeVisible();
  await inspector.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(
    inspector.getByRole("textbox", { name: "Edit value" }),
  ).toBeFocused();
  await expect(
    inspector.getByRole("button", { name: /(?:Previous|Next) part/ }),
  ).toHaveCount(0);
  await inspector.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(value).toHaveText("(empty)");
  await expect(inserted.locator('[data-value-kind="empty"]')).toBeVisible();
  await page.getByRole("button", { name: "Row view", exact: true }).click();
  const row = page.getByRole("dialog", { name: "Row view" });
  await expect(
    row
      .getByRole("button", { name: "Inspect name" })
      .locator('[data-value-kind="empty"]'),
  ).toHaveText("(empty)");
  await row.getByRole("button", { name: "Done" }).click();
  await inspector.getByRole("button", { name: "Edit", exact: true }).click();
  await inspector.getByRole("button", { name: "Set NULL" }).click();
  await expect(value.locator('[data-value-kind="null"]')).toHaveText("NULL");
  await expect(inserted.locator('[data-value-kind="null"]')).toBeVisible();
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

test("a large paste renders only visible staged rows and navigates to the last insert", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const grid = page.getByRole("grid", { name: "Query results" });
  await expect(cell(page, 1, "name")).toHaveText("a");
  await grid.press("Meta+n");
  await page.getByRole("textbox", { name: "Edit id" }).press("Escape");
  await grid.getByRole("gridcell", { name: "New row 1, name" }).click();
  const readsBefore = await page.evaluate(
    () => (window as any).__editTest.viewportReads,
  );
  await grid.evaluate((element) => {
    const data = new DataTransfer();
    data.setData(
      "text/plain",
      Array.from({ length: 1_500 }, (_, i) => `Insert ${i + 1}`).join("\n"),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
  });
  await expect(grid).toHaveAttribute("aria-rowcount", "1503");
  await expect(
    grid.getByRole("gridcell", { name: "New row 1500, name" }),
  ).toHaveCount(0);
  await grid.press("Meta+End");
  const last = grid.getByRole("gridcell", { name: "New row 1500, note" });
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last.locator("..")).toHaveAttribute("aria-rowindex", "1503");
  await grid.press("ArrowLeft");
  const name = grid.getByRole("gridcell", { name: "New row 1500, name" });
  await expect(name).toHaveText("Insert 1500");
  await grid.press("F2");
  const editor = page.getByRole("textbox", { name: "Edit name" });
  await expect(editor).toHaveValue("Insert 1500");
  await editor.fill("Last insert");
  await editor.press("Enter");
  await expect(name).toHaveText("Last insert");
  await expect(
    grid.getByRole("gridcell", { name: "New row 1, name" }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).__editTest.viewportReads),
  ).toBe(readsBefore);
});

test("an inline editor follows its pinned column while the grid scrolls", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    const accounts = (window as any).__editTest.tables.accounts;
    const extra = ["a", "b", "c", "d", "e", "f"];
    accounts.columns.push(...extra);
    for (const row of accounts.rows) row.push(...extra);
  });
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Result columns" });
  await dialog.getByRole("button", { name: "Pin note", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  const grid = page.getByRole("grid", { name: "Query results" });
  const pinnedCell = cell(page, 2, "note");
  await pinnedCell.dblclick();
  const editor = page.getByRole("textbox", { name: "Edit note" });
  await expect(editor).toHaveValue("x");
  const before = (await editor.boundingBox())!;
  const style = await editor.getAttribute("style");
  await grid.evaluate(async (element) => {
    element.scrollLeft = 550;
    element.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAttribute("style", style!);
  expect((await editor.boundingBox())!.x).toBe(before.x);
  expect((await pinnedCell.boundingBox())!.x).toBe(before.x);
  await editor.fill("Pinned edit");
  await editor.press("Enter");
  await expect(pinnedCell).toHaveText("Pinned edit");
  await grid.press("ArrowRight");
  await expect(pinnedCell).not.toHaveAttribute("aria-selected", "true");
  for (const theme of ["dark", "light", "umber"]) {
    const opacity = await pinnedCell.evaluate((element, palette) => {
      document.documentElement.dataset.theme = palette;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3];
    }, theme);
    expect.soft(opacity, `${theme} edited cell background alpha`).toBe(255);
  }
});

test("a relation shows key groups before columns and marks its primary key", async ({
  page,
}) => {
  await native(page);
  const tree = page.getByRole("tree", { name: "Connections and objects" });
  await tree.getByRole("treeitem", { name: "analytics" }).click();
  await tree.getByRole("treeitem", { name: "public" }).click();
  await tree
    .getByRole("treeitem", { name: "orders" })
    .locator(".explorer-twisty")
    .click();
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
  await page.getByRole("menuitem", { name: /Go to referenced row/ }).click();
  await page.getByRole("button", { name: "Show SQL", exact: true }).click();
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
  await expect(inspector.getByLabel("Edit value")).toHaveValue(json);
  await inspector.getByRole("button", { name: "JSON", exact: true }).click();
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

test("a wide CSV renders destination options only for the active mapping", async ({
  page,
}) => {
  await native(page);
  const width = 180;
  await page.evaluate((width) => {
    const state = (window as any).__editTest;
    const columns = Array.from({ length: width }, (_, i) => `field_${i}`);
    state.tables.accounts = { columns, rows: [columns.map(() => "1")] };
    state.csvHeaders = columns;
  }, width);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Import CSV" }).click();

  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  const mappings = dialog.getByRole("combobox", { name: /^Map CSV column / });
  const options = mappings.locator("option");
  const first = dialog.getByLabel("Map CSV column field_0", { exact: true });
  const second = dialog.getByLabel("Map CSV column field_1", { exact: true });
  await expect(mappings).toHaveCount(width);
  expect(await options.count()).toBeLessThanOrEqual(width);
  await expect(first).toHaveValue("field_0");

  await first.focus();
  await expect(first.locator("option")).toHaveCount(width + 1);
  expect(await options.count()).toBeLessThanOrEqual(width * 2);
  await expect(first).toHaveValue("field_0");
  await expect(first.locator('option[value="field_1"]')).toBeDisabled();
  await expect(first.locator('option[value="field_0"]')).toBeEnabled();
  await first.selectOption({ label: "Skip" });

  await page.keyboard.press("Tab");
  await expect(second).toBeFocused();
  await expect(first).toHaveValue("");
  await expect(first.locator("option")).toHaveCount(1);
  await expect(second.locator('option[value="field_0"]')).toBeEnabled();
  await second.selectOption("field_0");
  await expect(second).toHaveValue("field_0");

  await first.evaluate((select) => {
    select.addEventListener(
      "mousedown",
      () => {
        select.dataset.optionsAtMouseDown = String(
          select.querySelectorAll("option").length,
        );
      },
      { once: true },
    );
  });
  await first.click();
  await expect(first).toHaveAttribute(
    "data-options-at-mouse-down",
    String(width + 1),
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

test("ClickHouse CSV import maps writable columns and refreshes the table", async ({
  page,
}) => {
  await native(page, { ...profile, engine: "clickhouse" as const, port: 8123 });
  await openTable(page, "accounts", true);
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into ClickHouse",
  });
  await expect(dialog.getByLabel("Map CSV column ID")).toHaveValue("id");
  await expect(dialog.getByLabel("Map CSV column name")).toHaveValue("name");
  const extraMapping = dialog.getByLabel("Map CSV column extra");
  await expect(extraMapping).toHaveValue("");
  await extraMapping.focus();
  await expect(extraMapping.locator("option")).toHaveText([
    "Skip",
    "id · bigint · NOT NULL",
    "name · text",
  ]);
  await dialog.getByRole("button", { name: "Import 2 rows" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.locator(".result-actions").getByRole("status"),
  ).toContainText("2 rows imported");
  await expect(cell(page, 3, "name")).toContainText("Cara");
  const imported = await page.evaluate(
    () => (window as any).__editTest.imports,
  );
  expect(imported).toEqual([
    {
      profileId: profile.id,
      expectedTargetKey: profile.targetKey,
      nodeId: ["t", "analytics", "accounts"].join("\u001f"),
      sourceId: "source-1",
      attempt: 1,
      options: { delimiter: "comma", hasHeader: true, nullToken: "\\N" },
      expectedFingerprint: "previewed",
      mapping: ["id", "name", null],
    },
  ]);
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

test("the editable inspector keeps the bytea hex prefix", async ({ page }) => {
  await native(page);
  await page.evaluate(() => {
    const state = (window as any).__editTest;
    state.binaryColumn = 1;
    state.tables.accounts.rows[0][1] = "00ff";
  });
  await openTable(page, "accounts");
  await cell(page, 1, "name").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit in inspector" }).click();
  const editor = page.getByRole("textbox", { name: "Edit value" });
  await expect(editor).toHaveValue("\\x00ff");
  await editor.press("Meta+Enter");
  await expect(cell(page, 1, "name")).not.toHaveClass(/cell-changed/);
});

for (const [action, start, next] of [
  ["Hide name", "id", "note"],
  ["Pin note", "note", "id"],
] as const) {
  test(`range paste follows visible columns after ${action}`, async ({
    page,
  }) => {
    await native(page);
    await openTable(page, "accounts");
    await page.getByRole("button", { name: "Columns", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Result columns" });
    await dialog.getByRole("button", { name: action, exact: true }).click();
    await dialog.getByRole("button", { name: "Done" }).click();
    const first = cell(page, 1, start);
    await first.click();
    await first.evaluate((element) => {
      const data = new DataTransfer();
      data.setData("text/plain", "10\t20");
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    });
    await expect(first).toContainText("10");
    await expect(cell(page, 1, next)).toContainText("20");
    if (action === "Pin note") {
      await expect(cell(page, 1, "name")).toHaveAttribute(
        "aria-selected",
        "false",
      );
    }
    await page.getByRole("button", { name: "Preview SQL" }).click();
    const preview = page.getByRole("dialog", {
      name: "Pending changes as SQL",
    });
    await expect(preview).toContainText(`"${next}" = E'20'`);
    await expect(preview).not.toContainText(`"name" =`);
  });
}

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

test("grid undo restores a reverted selection and treats a paste as one edit", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const first = cell(page, 1, "name");
  const second = cell(page, 2, "name");
  await first.click();
  await first.evaluate((element) => {
    const data = new DataTransfer();
    data.setData("text/plain", "Ann\nBee");
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  });
  await expect(first).toHaveText("Ann");
  await expect(second).toHaveText("Bee");
  await expect(first).toHaveAccessibleDescription(/^Modified/);
  const grid = page.getByRole("grid", { name: "Query results" });
  await first.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert row" }).click();
  await expect(first).toHaveText("a");
  await expect(second).toHaveText("Bee");
  await grid.press("Meta+z");
  await expect(first).toHaveText("Ann");
  await first.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Revert selection" }).click();
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();

  await grid.press("Meta+z");
  await expect(first).toHaveText("Ann");
  await expect(second).toHaveText("Bee");
  await grid.press("Control+z");
  await expect(
    page.getByRole("group", { name: "Pending changes" }),
  ).toBeHidden();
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
      .querySelector('[role="gridcell"][aria-label^="New row 1, name: "]')!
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

test("grid clipboard feedback stays outside the scroller and clears on dismissal or selection changes", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const grid = page.getByRole("grid", { name: "Query results" });
  const status = page.getByRole("status").filter({ hasText: "row pasted" });
  const dismiss = page.getByRole("button", {
    name: "Dismiss grid notice",
  });
  const paste = () =>
    grid.evaluate((element) => {
      const data = new DataTransfer();
      data.setData("text/plain", "new name");
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    });

  await cell(page, 1, "name").click();
  await paste();
  await expect(status).toBeVisible();
  const gridBox = (await grid.boundingBox())!;
  const statusBox = (await status.boundingBox())!;
  expect(statusBox.y).toBeGreaterThanOrEqual(gridBox.y + gridBox.height);
  await dismiss.click();
  await expect(status).toHaveCount(0);
  await expect(grid).toBeFocused();

  await paste();
  await expect(status).toBeVisible();
  await grid.press("ArrowRight");
  await expect(status).toHaveCount(0);

  await paste();
  await expect(status).toBeVisible();
  await grid.press("Escape");
  await expect(status).toHaveCount(0);

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        write: async (items: ClipboardItem[]) => {
          await items[0]!.getType("text/plain");
        },
      },
    });
  });
  await cell(page, 2, "name").click();
  await paste();
  await expect(status).toBeVisible();
  await grid.press("Meta+c");
  await expect(
    page.getByRole("status").filter({ hasText: "Cells copied." }),
  ).toBeVisible();
  await expect(status).toHaveCount(0);
});

test("paste preserves later changes when the first cell is unchanged", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  const target = cell(page, 1, "name");
  await target.click();
  await target.evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "a\tnew note");
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  });
  await expect(page.getByText(/1 row pasted/)).toBeVisible();
  await expect(cell(page, 1, "note")).toHaveText("new note");
  await page.getByRole("button", { name: "Preview SQL" }).click();
  await expect(
    page.getByRole("dialog", { name: "Pending changes as SQL" }),
  ).toContainText(`SET "note" = E'new note' WHERE`);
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
test("tabbing past an untouched new row key preserves DEFAULT", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("grid", { name: "Query results" }).press("Meta+n");
  await page.getByRole("textbox", { name: "Edit id" }).press("Tab");
  const name = page.getByRole("textbox", { name: "Edit name" });
  await name.fill("Ada");
  await name.press("Enter");
  await page.getByRole("button", { name: "Preview SQL" }).click();
  await expect(
    page.getByRole("dialog", { name: "Pending changes as SQL" }),
  ).toContainText("VALUES (DEFAULT, E'Ada', DEFAULT)");
});
test("typing during an exact cell read retains all characters", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.evaluate(() => ((window as any).__editTest.cellDelayMs = 250));
  await page.getByRole("grid", { name: "Query results" }).focus();
  await page.keyboard.type("abc", { delay: 15 });
  const input = page.getByRole("textbox", { name: "Edit name" });
  await expect(input).toHaveValue("abc");
  await input.press("Enter");
  await expect(cell(page, 1, "name")).toHaveText("abc");
});

test("Enter during a delayed edit preserves the confirmed cell after moving on", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click();
  await page.evaluate(() => ((window as any).__editTest.cellDelayMs = 250));
  await page.getByRole("grid", { name: "Query results" }).focus();
  await page.keyboard.type("abc");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("memo");
  const input = page.getByRole("textbox", { name: "Edit note" });
  await expect(input).toHaveValue("memo");
  await expect(cell(page, 1, "name")).toHaveText("abc");
  await input.press("Enter");
  await expect(cell(page, 1, "note")).toHaveText("memo");
});

test("adding a row to an empty table focuses its editor and exposes its selection", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(
    () => ((window as any).__editTest.tables.accounts.rows = []),
  );
  await openTable(page, "accounts");
  await expect(
    page.getByRole("button", { name: "Restore results" }),
  ).toBeVisible();
  await expect(page.getByText("No rows returned")).toBeVisible();
  await page.getByRole("button", { name: "Add row" }).click();
  const editor = page.getByRole("textbox", { name: "Edit id" });
  await expect(editor).toBeFocused();
  await expect(page.getByText("No rows returned")).toHaveCount(0);
  await editor.press("Escape");
  await page
    .getByRole("gridcell", { name: "New row 1, note" })
    .click({ modifiers: ["Shift"] });
  await expect(page.getByRole("gridcell", { selected: true })).toHaveCount(3);
  const first = (await page
    .getByRole("gridcell", { name: /^New row 1, id: / })
    .boundingBox())!;
  const second = (await page
    .getByRole("gridcell", { name: /^New row 1, name: / })
    .boundingBox())!;
  await page.mouse.move(first.x + 10, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(second.x + 10, second.y + second.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(page.getByRole("gridcell", { selected: true })).toHaveCount(2);
});

test("adding a row from the toolbar reveals its editor on a long page", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(
    () =>
      ((window as any).__editTest.tables.accounts.rows = Array.from(
        { length: 150 },
        (_, i) => [String(i), "name", "note"],
      )),
  );
  await openTable(page, "accounts");
  const grid = page.getByRole("grid", { name: "Query results" });
  await page.getByRole("button", { name: "Add row" }).click();
  const editor = grid.getByRole("textbox", { name: "Edit id" });
  await expect(editor).toBeFocused();
  await expect(editor).toBeInViewport();
  expect(await grid.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  await editor.press("Escape");
  await page.getByRole("button", { name: /Close result / }).click();
  await expect(
    page.getByRole("dialog", { name: "Unsaved changes" }),
  ).toBeVisible();
});

test("closing a result commits an active editor to the pending-changes guard", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  await page
    .getByRole("textbox", { name: "Edit name" })
    .fill("Retain this text");
  await page.getByRole("button", { name: /Close result / }).click();
  const guard = page.getByRole("dialog", { name: "Unsaved changes" });
  await expect(guard).toBeVisible();
  await guard.getByRole("button", { name: "Cancel" }).click();
  await expect(cell(page, 1, "name")).toHaveText("Retain this text");
});

test("protects inspector drafts and stages the displayed value with the keyboard", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit in inspector" }).click();
  const inspector = page.getByLabel("Value inspector", { exact: true }),
    editor = inspector.getByLabel("Edit value");
  await expect(editor).toHaveValue("a");
  await editor.fill("kept");
  await cell(page, 2, "name").click();
  const guard = page.getByRole("dialog", { name: "Discard value changes" });
  await guard.getByRole("button", { name: "Keep editing" }).click();
  await expect(editor).toHaveValue("kept");
  await expect(cell(page, 1, "name")).toHaveAttribute("aria-selected", "true");
  await editor.press("Control+Enter");
  await expect(cell(page, 1, "name")).toHaveText("kept");
  await expect(cell(page, 1, "name")).toHaveAttribute("title", "a → kept");
  await inspector
    .getByRole("button", { name: "Close value inspector" })
    .click();
  await expect(cell(page, 1, "name")).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Row view", exact: true }).click();
  const rowView = page.getByRole("dialog", { name: "Row view" });
  await expect(
    rowView.getByRole("button", { name: "Inspect name" }),
  ).toHaveText("kept");
  await expect(
    rowView
      .getByRole("button", { name: "Inspect note" })
      .locator('[data-value-kind="null"]'),
  ).toHaveText("NULL");
  await rowView.getByRole("button", { name: "Inspect name" }).click();
  await expect(rowView.getByLabel("Exact cell value")).toHaveText("kept");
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

test("copies staged and inserted values with exact types and confirms a bulk revert", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async write(items: ClipboardItem[]) {
          (window as any).__copied = await (
            await items[0]!.getType("text/plain")
          ).text();
        },
        async writeText(value: string) {
          (window as any).__copied = value;
        },
      },
    });
  });
  await cell(page, 2, "name").dblclick();
  await page.getByLabel("Edit name", { exact: true }).fill("staged");
  await page.getByLabel("Edit name", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Add row", exact: true }).click();
  const newEditor = page.locator(".cell-editor");
  await newEditor.fill("3");
  await newEditor.press("Enter");
  const last = page.getByRole("gridcell", { name: "New row 1, name" });
  await last.dblclick();
  await newEditor.fill("new");
  await newEditor.press("Enter");
  await cell(page, 2, "id").click();
  await last.click({ modifiers: ["Shift"] });
  await last.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as JSON" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse((window as any).__copied || "null")),
    )
    .toEqual([
      { id: 2, name: "staged" },
      { id: 3, name: "new" },
    ]);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy to clipboard" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__copied))
    .toBe("1\ta\tNULL\n2\tstaged\tx\n3\tnew\tDEFAULT");
  await page.getByRole("button", { name: "Revert", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Revert pending changes" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Keep changes" }).click();
  await expect(last).toHaveText("new");
  await page.getByRole("button", { name: "Revert", exact: true }).click();
  await dialog.getByRole("button", { name: "Revert changes" }).click();
  await expect(last).toHaveCount(0);
  await expect(cell(page, 2, "name")).toHaveText("b");
});

test("filters table rows by exact values and NULL from the cell menu", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "id").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Filter by value" }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue('"id" = 1');
  await cell(page, 1, "note").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Filter IS NULL" }).click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue('"note" IS NULL');
  await page.getByLabel("ORDER BY clause").fill('"note" DESC, na');
  const options = await page
    .getByLabel("ORDER BY clause")
    .evaluate((el) =>
      Array.from((el as HTMLInputElement).list?.options ?? []).map(
        (o) => o.value,
      ),
    );
  expect(options).toContain('"note" DESC, "name"');
});

test("CSV dialect changes reparse the selected file and map headerless data", async ({
  page,
}) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Import CSV into PostgreSQL",
  });
  await dialog.getByLabel("Delimiter").selectOption("semicolon");
  await dialog.getByLabel("First row contains headers").uncheck();
  await dialog.getByLabel("NULL token").fill("NA");
  await expect(
    dialog.getByRole("table", { name: "CSV preview" }),
  ).toContainText("Column 1");
  const firstMapping = dialog.getByLabel("Map CSV column Column 1", {
    exact: true,
  });
  await firstMapping.focus();
  await firstMapping.selectOption("id");
  await dialog.getByRole("button", { name: "Import 3 rows" }).click();
  await expect(dialog).toBeHidden();
  expect(
    (await page.evaluate(() => (window as any).__editTest.imports))[0],
  ).toMatchObject({
    options: { delimiter: "semicolon", hasHeader: false, nullToken: "NA" },
    mapping: ["id", null, null],
  });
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

test("compound filters preserve drafts", async ({ page }) => {
  await native(page);
  await openTable(page, "accounts");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  await where.fill("id = 1 OR id = 2");
  const before = await sql(page);
  await cell(page, 1, "id").click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Filter by value" }),
  ).toBeDisabled();
  await page.getByRole("menuitem", { name: "Add to filter (AND)" }).click();
  await expect(where).toHaveValue('(id = 1 OR id = 2) AND ("id" = 1)');
  expect(await sql(page)).toEqual(before);
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect
    .poll(async () => (await sql(page)).length)
    .toBe(before.length + 1);

  await expect(page.getByLabel("Recent filters").locator("option")).toHaveCount(
    2,
  );
  await page.getByLabel("Undo filter").click();
  await expect(where).toHaveValue("");
  await page.getByLabel("Recent filters").selectOption({ index: 1 });
  await expect(where).toHaveValue('(id = 1 OR id = 2) AND ("id" = 1)');
  expect(await sql(page)).toHaveLength(before.length + 1);
});

test("late range filter cannot mutate a different tab", async ({ page }) => {
  await native(page);
  await openTable(page, "accounts");
  const before = await sql(page);
  await page.evaluate(() => ((window as any).__editTest.cellDelayMs = 350));
  await cell(page, 1, "id").click();
  await page.keyboard.press("Shift+ArrowDown");
  await cell(page, 1, "id").click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Filter IN selected values" })
    .click();
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page.waitForTimeout(450);
  await page.getByRole("tab", { name: "public.accounts", exact: true }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue("");
  expect(await sql(page)).toEqual(before);
  await cell(page, 1, "id").click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Filter IN selected values" })
    .click();
  await expect(page.getByLabel("WHERE clause")).toHaveValue('"id" IN (1, 2)');
});

test("cancelled clear preserves draft and filter history", async ({ page }) => {
  await native(page);
  await openTable(page, "accounts");
  await cell(page, 1, "name").dblclick();
  const input = page.getByRole("textbox", { name: "Edit name" });
  await input.fill("Ann");
  await input.press("Enter");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const where = page.getByLabel("WHERE clause");
  await where.fill("id > 7");
  const before = await sql(page);
  await page.getByLabel("Clear WHERE").click();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Cancel" })
    .click();
  const order = page.getByLabel("ORDER BY clause");
  await order.fill("id desc");
  await page.getByLabel("Clear ORDER BY").click();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Cancel" })
    .click();
  await expect(order).toHaveValue("id desc");
  await expect(where).toHaveValue("id > 7");
  await expect(page.getByLabel("Undo filter")).toBeDisabled();
  await expect(page.getByLabel("Recent filters")).toBeDisabled();
  expect(await sql(page)).toEqual(before);
  await page.getByLabel("Clear ORDER BY").click();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Discard" })
    .click();
  await expect(order).toHaveValue("");
  await expect(where).toHaveValue("id > 7");
});
