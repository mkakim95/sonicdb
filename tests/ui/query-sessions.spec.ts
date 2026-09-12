import { test, expect } from "@playwright/test";
test("executes selection, preserves per-tab binding, cancels and protects erased SQL sessions", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const profiles = [
      {
        id: "p",
        name: "Local",
        engine: "postgresql",
        host: "localhost",
        port: 5432,
        database: "test",
        username: "me",
        tlsMode: "disable",
        connectTimeoutSeconds: 10,
        queryTimeoutSeconds: 30,
        hasPassword: false,
      },
    ];
    const calls: any[] = [];
    const snapshots: Record<string, any> = {};
    const pending: Record<string, () => void> = {};
    const reads: Record<string, number> = {};
    Object.assign(window, {
      isTauri: true,
      __queryCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: any = {}) => {
          calls.push({ command, ...args });
          if (command === "list_connections") return profiles;
          if (command === "save_connection") {
            const profile = { ...args.draft, hasPassword: false };
            return { profile, warning: null };
          }
          if (command === "execute_query") {
            const session = {
              profileId: args.profileId,
              engine: "postgresql",
              activity: "running",
              transaction: "active",
              affinity: "dirty",
              connected: true,
              queryId: args.queryId,
              transactionStartedAt: Date.now() - 61000,
              capabilities: ["manualTransactions"],
            };
            snapshots[args.tabId] = session;
            if (args.sql.includes("sleep"))
              await new Promise<void>(
                (resolve) => (pending[args.tabId] = resolve),
              );
            session.activity = "idle";
            session.queryId = null;
            return {
              queryId: args.queryId,
              status: args.sql.includes("sleep") ? "cancelled" : "completed",
              elapsedMs: 5,
              rowsSeen: "1",
              message: "Query complete",
              session,
              result: {
                resultId: args.queryId,
                status: "completed",
                sets: [],
                rowsRetained: 1,
                retainedBytes: 128,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            };
          }
          if (command === "result_descriptor") {
            reads[args.resultId] = (reads[args.resultId] ?? 0) + 1;
            return {
              resultId: args.resultId,
              status: reads[args.resultId] > 1 ? "evicted" : "completed",
              sets: [],
              rowsRetained: 0,
              retainedBytes: 0,
              limitReason: null,
            };
          }
          if (command === "session_snapshot")
            return snapshots[args.tabId] ?? null;
          if (command === "cancel_query") pending[args.tabId]?.();
          if (command === "close_session") delete snapshots[args.tabId];
          return null;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption("p");
  const editor = page.locator(".cm-content");
  await editor.fill("select 1; select 2");
  await editor.press("Home");
  await editor.press("Shift+End");
  // Select all authored SQL with a nonempty CodeMirror selection.
  await editor.press("Meta+a");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByText("Query complete", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Query connection")).toBeDisabled();
  await expect(page.getByText(/Transaction: active/)).toBeVisible();
  await expect(page.locator(".transaction-warning")).toBeVisible();
  await page.getByRole("button", { name: "Edit Local" }).click();
  await page
    .getByRole("combobox", { name: "Engine", exact: true })
    .selectOption("clickhouse");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator(".query-controls .dialect-label")).toHaveText(
    "PostgreSQL",
  );
  await expect(page.getByText(/Transaction: active/)).toBeVisible();
  await expect(page.getByLabel("Query connection")).toBeDisabled();
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await expect(page.getByLabel("Query connection")).toHaveValue("");
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(
    page.getByText(
      "Result data was evicted to keep memory bounded. Run the query again.",
    ),
  ).toBeVisible();
  await editor.fill("select sleep");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(
    page.getByRole("heading", { name: "cancelled", exact: true }),
  ).toBeVisible();
  await editor.fill("");
  await page.getByRole("button", { name: "Close Query 1" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Discard and close" }).click();
  await expect(
    page.getByRole("tab", { name: "Query 1", exact: true }),
  ).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__queryCalls);
  const firstResult = calls.find(
    (c: any) => c.command === "execute_query",
  ).queryId;
  expect(
    calls.some(
      (c: any) =>
        c.command === "set_result_active" &&
        c.resultId === firstResult &&
        c.active,
    ),
  ).toBe(true);
  expect(
    calls.some(
      (c: any) =>
        c.command === "set_result_active" &&
        c.resultId === firstResult &&
        !c.active,
    ),
  ).toBe(true);
  expect(calls.filter((c: any) => c.command === "execute_query")).toHaveLength(
    2,
  );
  expect(calls.find((c: any) => c.command === "cancel_query").queryId).toBe(
    calls.filter((c: any) => c.command === "execute_query")[1].queryId,
  );
  expect(
    calls.some(
      (c: any) => c.command === "close_session" && c.tabId === "sql-1",
    ),
  ).toBe(true);
});
