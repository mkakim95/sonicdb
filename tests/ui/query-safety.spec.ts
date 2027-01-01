import { storedWorkspace } from "./workspaceStorage";
import { chooseConnection } from "./chooseConnection";
import type { Warning } from "../../src/ipc/generated/Warning";
import type { SessionSnapshot } from "../../src/ipc/generated/SessionSnapshot";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

async function workbench(
  page: Page,
  dangerousSql: string,
  warnings: Warning[],
) {
  await installNativeMock(
    page,
    ({ dangerousSql, warnings }) => {
      const calls: { command: string; [key: string]: unknown }[] = [];
      const snapshots: Record<string, SessionSnapshot> = {};
      Object.assign(window, {
        isTauri: true,
        __safetyCalls: calls,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => [
                {
                  ...window.__nativeProfileDefaults,
                  id: "pg",
                  name: "Warehouse",
                  engine: "postgresql" as const,
                  host: "localhost",
                  port: 5432,
                  database: "app",
                  username: "postgres",
                  tlsMode: "disable" as const,
                  connectTimeoutSeconds: 10,
                  queryTimeoutSeconds: 30,
                  hasPassword: false,
                },
              ],
              query_safety: (args) =>
                args.sql === dangerousSql ? warnings : [],
              execute_query: (args) => {
                const session: SessionSnapshot = {
                  currentDatabase: null,
                  searchPath: null,
                  profileId: args.profileId,
                  engine: "postgresql" as const,
                  activity: "idle",
                  transaction: args.sql === "BEGIN" ? "active" : "none",
                  affinity: "clean",
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["manualTransactions"],
                };
                snapshots[args.tabId] = session;
                return {
                  analysisAvailable: false,
                  queryId: args.queryId,
                  status: "completed" as const,
                  elapsedMs: 1,
                  rowsSeen: "0",
                  message: "Query completed.",
                  session,
                  result: {
                    tableNodeId: null,
                    resultId: args.queryId,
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
              session_snapshot: (args) => snapshots[args.tabId] ?? null,
            },
            {
              onInvoke: (command, args) => {
                calls.push({ command, ...args });
              },
            },
          ),
        },
      });
    },
    { dangerousSql, warnings },
  );
  await page.goto("/");
  await chooseConnection(page, "pg");
}

async function executed(page: Page) {
  return page.evaluate(() =>
    (window as any).__safetyCalls.filter(
      (call: any) => call.command === "execute_query",
    ),
  );
}

test("cancel and Escape leave dangerous SQL and manual transactions unexecuted", async ({
  page,
}) => {
  await workbench(page, "DELETE FROM users", ["deleteWithoutWhere"]);
  await page.getByRole("button", { name: /Tx: Auto/ }).click();
  await page.getByRole("menuitemradio", { name: "Manual" }).click();
  await page.locator(".cm-content").fill("DELETE FROM users");
  await page.getByRole("button", { name: "Run query" }).click();
  const dialog = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("DELETE without WHERE");
  await expect(dialog).toContainText("Warehouse");
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  expect(await executed(page)).toEqual([]);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(await executed(page)).toEqual([]);
  await page.locator(".cm-content").press("Meta+Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  expect(await executed(page)).toEqual([]);
});

test("confirmation executes the displayed SQL once and prompts again next time", async ({
  page,
}) => {
  const sql = "UPDATE users SET active = false";
  await workbench(page, sql, ["updateWithoutWhere"]);
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
  const dialog = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(dialog.getByLabel("SQL to execute")).toHaveText(sql);
  await page.keyboard.press("Meta+Enter");
  expect(await executed(page)).toEqual([]);
  await dialog.getByRole("button", { name: "Run anyway" }).click();
  await expect.poll(() => executed(page)).toHaveLength(1);
  expect((await executed(page))[0]).toMatchObject({
    sql,
    dangerousConfirmed: true,
  });
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(dialog).toBeVisible();
  expect(await executed(page)).toHaveLength(1);
});

test("Run all checks the whole script before executing its first statement", async ({
  page,
}) => {
  const sql = "SELECT 1;\nDROP TABLE users;\nTRUNCATE logs;";
  await workbench(page, sql, ["drop", "truncate"]);
  await page.locator(".cm-content").fill(sql);
  await page.locator(".cm-content").press("Meta+Shift+Enter");
  const dialog = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("DROP");
  await expect(dialog).toContainText("TRUNCATE");
  expect(await executed(page)).toEqual([]);
  await dialog.getByRole("button", { name: "Run anyway" }).click();
  await expect.poll(() => executed(page)).toHaveLength(1);
  expect((await executed(page))[0].sql).toBe(sql);
});

test("selection and cursor check only the SQL they will execute", async ({
  page,
}) => {
  await workbench(page, "DROP TABLE users;", ["drop"]);
  const editor = page.locator(".cm-content");
  await editor.fill("SELECT 1;\nDROP TABLE users;");
  await editor.press("Meta+Home");
  await editor.press("Meta+Enter");
  await expect.poll(() => executed(page)).toHaveLength(1);
  expect((await executed(page))[0].sql).toBe("SELECT 1;");
  await editor.press("Meta+End");
  await editor.press("Shift+Home");
  await page.getByRole("button", { name: "Run selection" }).click();
  const dialog = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(dialog.getByLabel("SQL to execute")).toHaveText(
    "DROP TABLE users;",
  );
  expect(await executed(page)).toHaveLength(1);
});

test("a failed safety check does not execute anything", async ({ page }) => {
  await workbench(page, "DELETE FROM users", ["deleteWithoutWhere"]);
  await page.evaluate(() => {
    const internal = window.__TAURI_INTERNALS__;
    internal.invoke = window.__createNativeInvoke(
      {
        query_safety: () => {
          throw new Error("Unavailable");
        },
      },
      { fallback: internal.invoke },
    );
  });
  await page.locator(".cm-content").fill("DELETE FROM users");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByText(/Nothing was run/)).toBeVisible();
  expect(await executed(page)).toEqual([]);
});

test("private SQL is excluded from automatic storage, execution history and closed tabs", async ({
  page,
}) => {
  await workbench(page, "", []);
  await page.locator(".cm-content").fill("SELECT 12");
  await page.getByRole("button", { name: "New private SQL tab" }).click();
  await chooseConnection(page, "pg");
  await page.locator(".cm-content").fill("SELECT 'test-only-secret'");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect
    .poll(async () => (await executed(page))[0]?.privateSession)
    .toBe(true);
  await page
    .locator(".sql-tabs")
    .getByRole("tab", { selected: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Duplicate tab" }).click();
  await expect(page.locator(".private-badge")).toHaveCount(2);
  await page.getByRole("button", { name: "New SQL tab", exact: true }).click();
  await page.locator(".cm-content").fill("SELECT 23");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs.map((t) => t.doc))
    .toEqual(["SELECT 12", "SELECT 23"]);
  await page
    .locator(".tab-item")
    .filter({ hasText: "Private" })
    .first()
    .getByRole("button", { name: /Close/ })
    .click();
  await expect(page.getByRole("dialog")).toContainText("cannot be restored");
  await page.getByRole("button", { name: "Discard and close" }).click();
  await expect(page.locator(".private-badge")).toHaveCount(1);
});
