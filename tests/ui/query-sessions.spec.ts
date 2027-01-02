import { chooseConnection } from "./chooseConnection";
import type { SessionSnapshot } from "../../src/ipc/generated/SessionSnapshot";
import { installNativeMock } from "./nativeMock";
import { test, expect } from "@playwright/test";
import { connectionAction } from "./rowMenu";
test("executes selection, preserves per-tab binding, cancels and protects erased SQL sessions", async ({
  page,
}) => {
  await installNativeMock(page, () => {
    const profiles = [
      {
        ...window.__nativeProfileDefaults,
        id: "p",
        name: "Local",
        engine: "postgresql" as const,
        host: "localhost",
        port: 5432,
        database: "test",
        username: "me",
        tlsMode: "disable" as const,
        connectTimeoutSeconds: 10,
        queryTimeoutSeconds: 30,
        hasPassword: false,
      },
    ];
    const calls: { command: string; [key: string]: unknown }[] = [];
    const snapshots: Record<string, SessionSnapshot> = {};
    const pending: Record<string, () => void> = {};
    const reads: Record<string, number> = {};
    const columns = [
      {
        name: "value",
        nativeType: "int4",
        nativeTypeId: 23,
        typeModifier: -1,
        nullable: false,
        representation: "textOrBinary" as const,
      },
    ];
    Object.assign(window, {
      isTauri: true,
      __queryCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => profiles,
            save_connection: (args) => {
              const profile = {
                ...window.__nativeProfileDefaults,
                ...args.draft,
              };
              return { profile, warning: null };
            },
            execute_query: async (args) => {
              const session: SessionSnapshot = {
                currentDatabase: null,
                searchPath: null,
                profileId: args.profileId,
                engine: "postgresql" as const,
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
                analysisAvailable: false,
                queryId: args.queryId,
                status: args.sql.includes("sleep")
                  ? ("cancelled" as const)
                  : ("completed" as const),
                elapsedMs: 5,
                rowsSeen: "1",
                message: "Query complete",
                session,
                result: {
                  tableNodeId: null,
                  resultId: args.queryId,
                  status: "completed" as const,
                  sets: [{ rowVersions: false, columns, rowCount: 1 }],
                  rowsRetained: 1,
                  retainedBytes: 128,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
              };
            },
            result_descriptor: (args) => {
              reads[args.resultId] = (reads[args.resultId] ?? 0) + 1;
              return {
                tableNodeId: null,
                resultId: args.resultId,
                status:
                  reads[args.resultId] > 1
                    ? ("evicted" as const)
                    : ("completed" as const),
                sets: [{ rowVersions: false, columns, rowCount: 1 }],
                rowsRetained: 0,
                retainedBytes: 0,
                limitReason: null,
              };
            },
            result_viewport: (args) => ({
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: [
                [
                  {
                    text: "1",
                    isNull: false,
                    truncated: false,
                    encoding: "utf8" as const,
                  },
                ],
              ],
            }),
            session_snapshot: (args) => snapshots[args.tabId] ?? null,
            cancel_query: (args) => {
              pending[args.tabId]?.();
            },
            close_session: (args) => {
              delete snapshots[args.tabId];
            },
          },
          {
            onInvoke: (command, args) => {
              if (command !== "query_safety") calls.push({ command, ...args });
            },
          },
        ),
      },
    });
  });
  await page.goto("/");
  await chooseConnection(page, "p");
  const editor = page.locator(".cm-content");
  await editor.fill("select 1; select 2");
  await editor.press("Home");
  await editor.press("Shift+End");
  // Select all authored SQL with a nonempty CodeMirror selection.
  await editor.press("Meta+a");
  await page.getByRole("button", { name: "Run selection" }).click();
  await expect(page.locator(".output-status")).toHaveText("1 row · 5 ms");
  await expect(page.getByLabel("Query connection")).toBeEnabled();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  await connectionAction(page, "Local", "Edit…");
  await page
    .getByRole("combobox", { name: "Engine", exact: true })
    .selectOption("clickhouse");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator(".query-controls .dialect-label")).toHaveText(
    "PostgreSQL",
  );
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await expect(page.getByLabel("Query connection")).toBeEnabled();
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
  await page.getByRole("tab", { name: "Local — console", exact: true }).click();
  await expect(
    page.getByText("Results were cleared. Run the query again."),
  ).toBeVisible();
  await editor.fill("select sleep");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByText(/^Press \S+ to stop\.$/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(page.locator(".output-status")).toContainText("Canceled");
  await editor.fill("");
  await page.getByRole("button", { name: "Close Local — console" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Discard and close" }).click();
  await expect(
    page.getByRole("tab", { name: "Local — console", exact: true }),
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

// The sidebar shows each connection's session state; the query toolbar shows
// only activity that needs attention.
async function workbench(
  page: import("@playwright/test").Page,
  engine: "postgresql" | "redshift" = "postgresql",
) {
  const setup = (engine: "postgresql" | "redshift") => {
    const profiles = ["Warehouse", "Analytics"].map((name, index) => ({
      ...window.__nativeProfileDefaults,
      id: `p${index + 1}`,
      targetKey: `route-${index}`,
      name,
      engine,
      host: "localhost",
      port: 5432,
      database: "test",
      username: "me",
      tlsMode: "disable" as const,
      connectTimeoutSeconds: 10,
      queryTimeoutSeconds: 30,
      hasPassword: false,
    }));
    const snapshots: Record<string, SessionSnapshot> = {};
    const pending: Record<string, () => void> = {};
    const viewports: string[] = [];
    const statements: string[] = [],
      routes: string[] = [];
    Object.assign(window, {
      isTauri: true,
      __viewports: viewports,
      __statements: statements,
      __routes: routes,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          query_safety: () => [],
          list_connections: () => profiles,
          execute_query: async (args) => {
            statements.push(args.sql);
            routes.push(args.tabId);
            // `lose` reports a session the server no longer holds; `hold`
            // stays running until the test cancels or closes it.
            const lost = args.sql.includes("lose");
            const connecting = args.sql.includes("hold_connection");
            // `begin` and `fail` open a block that outlives the statement;
            // `commit` ends it. The start is stamped when the block opens, the
            // way the ReadyForQuery observer stamps it.
            const opens = /begin|fail/i.test(args.sql);
            const ends = /^(commit|rollback)$/i.test(args.sql.trim());
            const previous = snapshots[args.tabId];
            const transaction = opens
              ? /fail/i.test(args.sql)
                ? "failed"
                : "active"
              : ends
                ? "none"
                : (previous?.transaction ?? "none");
            const session: SessionSnapshot = {
              currentDatabase: null,
              searchPath: null,
              profileId: args.profileId,
              engine,
              activity: connecting ? "connecting" : "running",
              transaction,
              // A lost session held state unless the statement says it
              // was a state-free read the backend could prove clean.
              affinity:
                lost && !args.sql.includes("clean") ? "unknown" : "clean",
              connected: !connecting,
              queryId: args.queryId,
              transactionStartedAt:
                transaction === "none"
                  ? null
                  : (previous?.transactionStartedAt ?? Date.now()),
              capabilities: ["manualTransactions"],
            };
            snapshots[args.tabId] = session;
            if (args.sql.includes("hold"))
              await new Promise<void>(
                (resolve) => (pending[args.tabId] = resolve),
              );
            session.activity = "idle";
            session.queryId = null;
            session.connected = !lost;
            return {
              analysisAvailable: false,
              queryId: args.queryId,
              status: "completed" as const,
              elapsedMs: 5,
              rowsSeen: "3",
              message: "Query complete",
              session,
              result: {
                tableNodeId: null,
                resultId: args.queryId,
                status: "completed" as const,
                sets: [
                  {
                    rowVersions: false,
                    rowCount: 3,
                    columns: [
                      {
                        name: "n",
                        nativeType: "int4",
                        nativeTypeId: 23,
                        typeModifier: -1,
                        nullable: false,
                        representation: "textOrBinary" as const,
                      },
                    ],
                  },
                ],
                rowsRetained: 3,
                retainedBytes: 32,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            };
          },
          result_viewport: (args) => {
            viewports.push(args.resultId);
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: Array.from({ length: args.rowCount }, (_, r) =>
                Array.from({ length: args.columnCount }, () => ({
                  text: String(args.rowStart + r),
                  isNull: false,
                  truncated: false,
                  encoding: "utf8" as const,
                })),
              ),
            };
          },
          session_snapshot: (args) => snapshots[args.tabId] ?? null,
          reconnect_session: (args) => {
            if ((window as any).__failReconnectOnce) {
              (window as any).__failReconnectOnce = false;
              throw new Error("Connection timed out.");
            }
            const previous = snapshots[args.tabId];
            snapshots[args.tabId] = {
              ...previous,
              connected: true,
              transaction: "none",
              transactionStartedAt: null,
              affinity: "clean",
              currentDatabase: null,
            };
            return snapshots[args.tabId];
          },
          cancel_query: (args) => {
            pending[args.tabId]?.();
          },
          close_session: (args) => {
            routes.push("closed");
            pending[args.tabId]?.();
            delete snapshots[args.tabId];
          },
        }),
      },
    });
  };
  await installNativeMock(page, setup, engine);
  await page.goto("/");
}

function row(page: import("@playwright/test").Page, name: string) {
  return page.locator(".connection-item", { hasText: name });
}

async function runOn(
  page: import("@playwright/test").Page,
  profileId: string,
  sql: string,
) {
  await chooseConnection(page, profileId);
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}

test("a first query says how to stop it while it runs", async ({ page }) => {
  await workbench(page);
  await runOn(page, "p1", "select hold");
  const results = page.getByRole("tabpanel", { name: "Results" });
  await expect(results).toContainText("Running query…");
  await expect(results).toContainText(/Press \S+ to stop\./);
});

test("Manual starts a transaction before SQL and Commit or Rollback leaves the grid visible", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "select 1");
  await page.getByRole("button", { name: /Tx: Auto/ }).click();
  await page.getByRole("menuitemradio", { name: "Manual" }).click();
  await page.locator(".cm-content").fill("select 2");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · ",
  );
  await expect
    .poll(() => page.evaluate(() => (window as any).__statements))
    .toEqual(["select 1", "BEGIN", "select 2"]);
  await page.getByRole("button", { name: "Commit transaction" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__statements))
    .toEqual(["select 1", "BEGIN", "select 2", "COMMIT"]);
  await expect(page.getByRole("grid", { name: "Query results" })).toBeVisible();
  await page.locator(".cm-content").fill("select 3");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("button", { name: "Roll back transaction" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__statements))
    .toEqual([
      "select 1",
      "BEGIN",
      "select 2",
      "COMMIT",
      "BEGIN",
      "select 3",
      "ROLLBACK",
    ]);
  await expect(page.getByRole("grid", { name: "Query results" })).toBeVisible();
});

test("Reconnect preserves SQL and waits for a manual Run after session loss", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p2", "select lose");
  await expect(row(page, "Analytics")).toContainText("Lost");
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
  await expect(page.locator(".query-controls + .query-error")).toContainText(
    "Session state was lost",
  );

  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(row(page, "Analytics")).toContainText("Connected");
  await expect(page.locator(".cm-content")).toHaveText("select lose");
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "select lose",
  ]);
  await expect(page.getByRole("button", { name: "Run query" })).toBeEnabled();

  await page.getByRole("button", { name: "Run query" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__statements))
    .toEqual(["select lose", "select lose"]);
});
