import { expect, test, type Page } from "@playwright/test";

async function workbench(page: Page, dangerousSql: string, warnings: string[]) {
  await page.addInitScript(
    ({ dangerousSql, warnings }) => {
      const calls: { command: string; [key: string]: unknown }[] = [];
      const snapshots: Record<string, any> = {};
      Object.assign(window, {
        isTauri: true,
        __safetyCalls: calls,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            calls.push({ command, ...args });
            if (command === "list_connections")
              return [
                {
                  id: "pg",
                  name: "Warehouse",
                  engine: "postgresql",
                  host: "localhost",
                  port: 5432,
                  database: "app",
                  username: "postgres",
                  tlsMode: "disable",
                  connectTimeoutSeconds: 10,
                  queryTimeoutSeconds: 30,
                  hasPassword: false,
                },
              ];
            if (command === "query_safety")
              return args.sql === dangerousSql ? warnings : [];
            if (command === "execute_query") {
              const session = {
                profileId: args.profileId,
                engine: "postgresql",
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
                queryId: args.queryId,
                status: "completed",
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Query completed.",
                session,
                result: {
                  resultId: args.queryId,
                  status: "completed",
                  sets: [],
                  rowsRetained: 0,
                  retainedBytes: 0,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
              };
            }
            if (command === "session_snapshot")
              return snapshots[args.tabId] ?? null;
            return null;
          },
        },
      });
    },
    { dangerousSql, warnings },
  );
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption("pg");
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
  await page.getByRole("button", { name: "Run query" }).click();
  const dialog = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(dialog.getByLabel("SQL to execute")).toHaveText(
    "DROP TABLE users;",
  );
  expect(await executed(page)).toHaveLength(1);
});

test("a failed safety check does not execute anything", async ({ page }) => {
  await workbench(page, "DELETE FROM users", ["deleteWithoutWhere"]);
  await page.evaluate(() => {
    const internal = (window as any).__TAURI_INTERNALS__;
    const original = internal.invoke;
    internal.invoke = (command: string, args: any) => {
      if (command === "query_safety")
        return Promise.reject(new Error("Unavailable"));
      return original(command, args);
    };
  });
  await page.locator(".cm-content").fill("DELETE FROM users");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByText(/Nothing was run/)).toBeVisible();
  expect(await executed(page)).toEqual([]);
});
