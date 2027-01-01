import { chooseConnection } from "./chooseConnection";
import type { CommandArgs } from "../../src/ipc/commands";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";

const profile: ConnectionProfile & { id: string } = {
  ...nativeProfileDefaults,
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql" as const,
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full" as const,
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  hasPassword: true,
  targetKey: "original-target",
  readOnly: false,
  databases: [],
  folder: "",
};
async function native(
  page: Page,
  options: {
    bound?: boolean;
    any?: boolean;
    legacyHistory?: boolean;
    seed?: boolean;
    sessionDatabase?: string | null;
  } = {},
) {
  await installNativeMock(
    page,
    ([only, options]) => {
      const row = (id: string, name: string, sql: string) => ({
        id,
        name,
        sql,
        profileId: options.any ? null : only.id,
        targetKey: options.any ? null : "original-target",
        database: options.any ? "" : "analytics",
        sqlPreview: sql,
        sqlTruncated: false,
        createdAtMs: 1000,
        updatedAtMs: 1000,
      });
      const state = {
        rows:
          options.seed === false
            ? []
            : [
                row("saved-1", "Daily count", "SELECT count(*) FROM orders;"),
                row("saved-2", "Recent users", "SELECT * FROM users;"),
              ],
        saves: [] as CommandArgs<"saved_query_save">["draft"][],
        pendingSql: false,
        releaseSql: null as (() => void) | null,
        lists: [] as CommandArgs<"saved_query_list">[],
        executed: [] as CommandArgs<"execute_query">[],
        history: [
          {
            id: 10,
            profileId: only.id,
            targetKey: options.legacyHistory ? null : "original-target",
            database: "historic_database",
            sqlPreview: "SELECT historic_preview",
            sqlTruncated: true,
            startedAtMs: 1000,
            durationMs: 1,
            status: "completed",
            rowsSeen: "1",
            errorSummary: null,
          },
        ],
      };
      Object.assign(window, {
        __savedTest: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke({
            list_connections: () => [only],
            save_connection: (args) => {
              Object.assign(only, args.draft, {
                targetKey: "changed-target",
              });
              return { profile: { ...only }, warning: null };
            },
            metadata_children: (args) => ({
              nodes: args.parentId
                ? []
                : ["analytics", "reporting"].map((name) => ({
                    primaryKey: false,
                    id: `d\x1f${name}`,
                    kind: "database" as const,
                    name,
                    detail: "",
                    expandable: true,
                  })),
              truncated: false,
              source: "server" as const,
              loadedAtMs: Date.now(),
              warning: null,
            }),
            metadata_search_path: () => ["public"],
            query_safety: () => [],
            execute_query: (args) => {
              state.executed.push(args);
              if (options.sessionDatabase === undefined)
                throw "This test must never execute SQL.";
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: "completed" as const,
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Done",
                session: {
                  searchPath: null,
                  profileId: only.id,
                  engine: "clickhouse" as const,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: [],
                  currentDatabase: options.sessionDatabase,
                },
                result: {
                  tableNodeId: null,
                  resultId: String(args.queryId),
                  status: "completed" as const,
                  sets: [],
                  rowsRetained: 0,
                  retainedBytes: 0,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
              };
            },
            saved_query_list: (args) => {
              state.lists.push(args);
              const needle = String(args.filter ?? "").toLowerCase();
              return state.rows.filter(
                (row) =>
                  (!args.profileId ||
                    !row.profileId ||
                    row.profileId === args.profileId) &&
                  (row.name.toLowerCase().includes(needle) ||
                    row.sql.toLowerCase().includes(needle)),
              );
            },
            saved_query_sql: async (args) => {
              if (state.pendingSql) {
                await new Promise<void>((resolve) => {
                  state.releaseSql = resolve;
                });
              }
              const row = state.rows.find((row) => row.id === args.id);
              if (!row) throw "This saved query no longer exists.";
              return row.sql;
            },
            saved_query_save: (args) => {
              state.saves.push({ ...args.draft });
              const draft = args.draft;
              let existing = state.rows.find((row) => row.id === draft.id);
              if (!existing) {
                existing = row(
                  `new-${state.rows.length}`,
                  draft.name,
                  draft.sql,
                );
                state.rows.push(existing);
              }
              Object.assign(existing, draft, {
                id: existing.id,
                sqlPreview: draft.sql.slice(0, 4096),
                sqlTruncated: draft.sql.length > 4096,
                updatedAtMs: existing.updatedAtMs + 1,
              });
              return { ...existing };
            },
            saved_query_delete: (args) => {
              state.rows = state.rows.filter((row) => row.id !== args.id);
            },
            query_history_page: () => ({
              entries: state.history,
              nextCursor: null,
            }),
            query_history_sql: async () => {
              if (state.pendingSql) {
                await new Promise<void>((resolve) => {
                  state.releaseSql = resolve;
                });
              }
              return "SELECT full_historic_statement;";
            },
          }),
        },
      });
    },
    [
      {
        ...profile,
        engine:
          options.sessionDatabase !== undefined
            ? ("clickhouse" as const)
            : profile.engine,
      },
      options,
    ] as const,
  );
  await page.goto("/");
  if (options.bound) await chooseConnection(page, profile.id);
}
const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "Saved queries" });
const row = (page: Page, name: string) =>
  dialog(page)
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
async function editHost(page: Page) {
  await connectionAction(page, "Warehouse", "Edit…");
  const form = page.getByRole("dialog");
  await form
    .getByLabel("Host", { exact: true })
    .fill("production.example.test");
  await form.getByRole("button", { name: "Forget it" }).click();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
}
async function openFirst(page: Page) {
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await row(page, "Daily count")
    .getByRole("button", { name: "Open in new tab", exact: true })
    .click();
}

test("opens full SQL in a named tab on its original connection without executing", async ({
  page,
}) => {
  await native(page);
  await openFirst(page);
  await expect(
    page.getByRole("tab", { name: "Daily count", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".cm-content")).toHaveText(
    "SELECT count(*) FROM orders;",
  );
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "profile-1",
  );
  expect(
    await page.evaluate(() => (window as any).__savedTest.executed),
  ).toEqual([]);
});

test("renames and deletes only after row confirmation", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await row(page, "Daily count")
    .getByRole("button", { name: "Rename", exact: true })
    .click();
  await dialog(page).getByLabel("New name").fill("Abandoned name");
  await page.keyboard.press("Escape");
  await expect(dialog(page).getByLabel("New name")).toBeHidden();
  await row(page, "Daily count")
    .getByRole("button", { name: "Rename", exact: true })
    .click();
  await dialog(page).getByLabel("New name").fill("Order count");
  await dialog(page).getByRole("button", { name: "Save name" }).click();
  await expect(row(page, "Order count")).toBeVisible();
  await row(page, "Order count")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect(
    row(page, "Order count").getByText("Delete this saved query?"),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__savedTest.rows.length),
  ).toBe(2);
  await page.keyboard.press("Escape");
  await expect(row(page, "Order count")).toBeVisible();
  await expect(
    row(page, "Order count").getByRole("button", { name: "Confirm delete" }),
  ).toBeHidden();
  await row(page, "Order count")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await row(page, "Order count")
    .getByRole("button", { name: "Confirm delete" })
    .click();
  await expect(row(page, "Order count")).toHaveCount(0);
  await expect(row(page, "Recent users")).toBeVisible();
});

test("changed profile targets leave saved queries unbound", async ({
  page,
}) => {
  await native(page, { bound: true });
  await editHost(page);
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
  await expect(
    page.getByRole("button", { name: "Run query", exact: true }),
  ).toBeDisabled();
  await expect(page.locator(".query-notice")).toContainText(
    "original server and connection route",
  );
});

test("an unknown ClickHouse database never falls back to a saved default", async ({
  page,
}) => {
  await native(page, { bound: true, any: true, sessionDatabase: null });
  await page.locator(".cm-content").fill("USE unconfirmed;");
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__savedTest.executed.length),
    )
    .toBe(1);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Execute query and export all rows…" })
    .click();
  const exportDialog = page.getByRole("dialog", {
    name: "Execute query and export all rows",
  });
  await expect(exportDialog.getByRole("status")).toContainText(
    "The current database is unknown",
  );
  await expect(
    exportDialog.getByRole("button", { name: "Choose file…" }),
  ).toBeDisabled();
  await exportDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Unknown source");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__savedTest.saves.length))
    .toBe(1);
  const saved = await page.evaluate(() => (window as any).__savedTest.saves[0]);
  expect(saved.targetKey).toBeNull();
  expect(saved.database).toBe("");
  await page.keyboard.press("Escape");
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
});
