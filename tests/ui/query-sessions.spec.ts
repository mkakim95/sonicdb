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

test("Run has a shared split-button hover and Stop keeps its warning color", async ({
  page,
}) => {
  await workbench(page);
  await chooseConnection(page, "p1");
  await page.locator(".cm-content").fill("select 1 /* hold */");
  await page.mouse.move(0, 0);

  const run = page.getByRole("button", { name: "Run query" });
  const options = page.getByRole("button", { name: "Run options" });
  const background = (button: typeof run) =>
    button.evaluate(async (element) => {
      // Sample the final color. Two IPC calls can span different frames of
      // the same hover transition even when both buttons animate together.
      await Promise.all(
        element.getAnimations().map((animation) => animation.finished),
      );
      return getComputedStyle(element).backgroundColor;
    });
  const runRest = await background(run);
  expect.soft(await background(options)).toBe(runRest);
  for (const button of [run, options]) {
    await button.hover();
    const runHover = await background(run);
    expect.soft(runHover).not.toBe(runRest);
    expect.soft(await background(options)).toBe(runHover);
  }

  await run.click();
  await page.mouse.move(0, 0);
  const stop = page.getByRole("button", { name: "Cancel query" });
  const stopRest = await background(stop);
  await stop.hover();
  const stopHover = await background(stop);
  expect.soft(stopHover).not.toBe(stopRest);
  expect.soft(stopHover).not.toBe(runRest);
  await stop.click();
});

test("Tx stays compact and opens settings without replacing query results", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "select 1");
  await expect(
    page.getByRole("group", { name: "Transaction actions" }),
  ).toHaveCount(0);
  await expect(page.locator(".session-details")).toHaveCount(0);
  await page.getByRole("button", { name: /Tx: Auto/ }).click();
  await page.getByRole("menuitem", { name: "Transaction settings…" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
  await expect(page.getByRole("grid", { name: "Query results" })).toHaveCount(
    1,
  );
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "select 1",
  ]);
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

test("Manual can be switched back to Auto before the first query", async ({
  page,
}) => {
  await workbench(page);
  await chooseConnection(page, "p1");
  await page.getByRole("button", { name: /Tx: Auto/ }).click();
  const menu = page.getByRole("menu", { name: "Transaction", exact: true });
  const auto = menu.getByRole("menuitemradio", { name: "Auto", exact: true });
  const manual = menu.getByRole("menuitemradio", {
    name: "Manual",
    exact: true,
  });
  await expect(auto.getByText("✓", { exact: true })).toBeVisible();
  await expect(manual.getByText("✓", { exact: true })).toHaveCount(0);
  await manual.click();
  await page.getByRole("button", { name: /Tx: Manual/ }).click();
  await expect(manual.getByText("✓", { exact: true })).toBeVisible();
  await expect(auto).toBeEnabled();
  await auto.click();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Auto");
});

test("each connection shows its own session state without a redundant header", async ({
  page,
}) => {
  await workbench(page);
  // A stored profile is not a session, and neither row claims otherwise.
  await expect(row(page, "Warehouse")).toContainText("No session");
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".app-header")).toHaveCount(0);

  await runOn(page, "p1", "select 1");
  await expect(page.locator(".output-status")).toHaveText("3 rows · 5 ms");
  await expect(row(page, "Warehouse")).toContainText("Connected");
  // Binding one profile says nothing about the other.
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".query-controls [role='status']")).toHaveCount(0);

  // A second connection whose session the server no longer holds.
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await runOn(page, "p2", "select lose");
  await expect(row(page, "Analytics")).toContainText("Lost");
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Lost",
  );
  // A lost session remains visible on its own connection.
  await expect(row(page, "Warehouse")).toContainText("Connected");

  // Switching tabs must not hide the other connection's state.
  await page
    .getByRole("tab", { name: "Warehouse — console", exact: true })
    .click();
  await expect(page.locator(".query-controls [role='status']")).toHaveCount(0);
  await expect(row(page, "Analytics")).toContainText("Lost");
});

test("a Redshift query mentions a possible wake-up only while connecting", async ({
  page,
}) => {
  await workbench(page, "redshift");
  await runOn(page, "p1", "select 1 /* hold_connection */");
  const hint = page
    .getByRole("status")
    .filter({ hasText: /may be waking up/i });
  await expect(hint).toBeVisible();
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(hint).toHaveCount(0);

  await runOn(page, "p1", "select 1 /* hold */");
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Running",
  );
  await expect(hint).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel query" }).click();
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

test("Run reopens a dropped session that held no state", async ({ page }) => {
  await workbench(page);
  await runOn(page, "p2", "select lose clean");
  await expect(row(page, "Analytics")).toContainText("Lost");
  await expect(page.locator(".query-notice")).toContainText(
    "Run reconnects automatically",
  );
  await expect(page.locator(".query-controls + .query-error")).toHaveCount(0);
  await page.locator(".cm-content").fill("select 2");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(row(page, "Analytics")).toContainText("Connected");
  await expect(page.locator(".query-notice")).toContainText(
    "reopened automatically",
  );
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "select lose clean",
    "select 2",
  ]);
});

test("Reconnect all restores every lost tab of the connection", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p2", "select lose");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await runOn(page, "p2", "select lose");
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
  await page.getByRole("button", { name: "Reconnect all (2)" }).click();
  await expect(row(page, "Analytics")).toContainText("Connected");
  await expect(page.getByRole("button", { name: /Reconnect all/ })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Run query" })).toBeEnabled();
  await page
    .getByRole("tab", { name: /Analytics — console$/ })
    .first()
    .click();
  await expect(page.getByRole("button", { name: "Run query" })).toBeEnabled();
});

test("failed Reconnect keeps SQL and offers another attempt", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p2", "select lose");
  await expect(row(page, "Analytics")).toContainText("Lost");
  await page.evaluate(() => ((window as any).__failReconnectOnce = true));

  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(page.locator(".query-error").last()).toContainText(
    "Connection timed out.",
  );
  await expect(page.locator(".cm-content")).toHaveText("select lose");
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "select lose",
  ]);

  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(row(page, "Analytics")).toContainText("Connected");
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "select lose",
  ]);
});

test("a running query shows as busy on its connection, not on the workspace only", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "select hold");
  await expect(row(page, "Warehouse")).toContainText("Busy");
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Running",
  );
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(row(page, "Warehouse")).toContainText("Connected");
});

test("no status indicator carries its state in colour alone", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "select 1");
  await expect(page.locator(".output-status")).toHaveText("3 rows · 5 ms");
  const labels: Record<string, string> = {
    none: "No session",
    connecting: "Connecting",
    connected: "Connected",
    busy: "Busy",
    lost: "Lost",
  };
  await expect(page.locator(".status-bar .status-dot")).toHaveAttribute(
    "data-state",
    "connected",
  );
  await expect(
    page.getByRole("status", { name: "Connection status" }),
  ).toHaveText("Connected");
  const dots = await page
    .locator("[data-status-row] .status-dot")
    .evaluateAll((nodes) =>
      nodes.map((node) => ({
        state: node.getAttribute("data-state"),
        text: node.closest("[data-status-row]")?.textContent?.trim() ?? "",
      })),
    );
  expect(dots.length).toBe(2);
  for (const dot of dots) {
    // Every dot names the state it colours, in the row it belongs to.
    expect(dot.state).toBeTruthy();
    expect(dot.text).not.toBe("");
    if (dot.state !== "none") expect(dot.text).toContain(labels[dot.state!]);
  }
});

// The workbench's own supported width is 900 px, which is what its overflow
// test uses; 420 px is the dialogs' minimum and the layout pins the sidebar at
// 220 px below ~800 px, so asserting the toolbar there would invent a contract
// the layout never made. The sidebar row is checked at that 220 px floor,
// which is the width the new indicator text actually has to live in.
test("the indicators fit the widths the workbench supports", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await workbench(page);
  await runOn(page, "p1", "select 1");
  await expect(page.locator(".output-status")).toHaveText("3 rows · 5 ms");
  for (const selector of [".connection-item", ".query-controls"]) {
    const overflow = await page
      .locator(selector)
      .first()
      .evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
  }
  for (const width of [1000, 1100, 1200, 1300]) {
    await page.setViewportSize({ width, height: 720 });
    const toolbar = await page
      .locator(".query-controls")
      .evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
    expect(
      toolbar.scrollWidth,
      `toolbar overflow at ${width}px`,
    ).toBeLessThanOrEqual(toolbar.clientWidth);
  }
  await page.setViewportSize({ width: 900, height: 720 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  // The sidebar never goes below 220 px, and the row must still not push the
  // list into a scroll once the state, the engine and the host share a line.
  await page.setViewportSize({ width: 420, height: 720 });
  const row = await page
    .locator(".connection-item")
    .first()
    .evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
});

test("the transaction warning stays within the toolbar at 900 px", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 900, height: 720 });
  await workbench(page);
  await runOn(page, "p1", "begin");
  await page.clock.fastForward(60_000);
  await expect(page.locator(".transaction-trigger")).toHaveAttribute(
    "aria-label",
    /open too long/,
  );
  const toolbar = await page.locator(".query-controls").evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth);
});

test("interface scaling keeps a connected toolbar usable in a 900 px window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await workbench(page);
  await runOn(page, "p1", "begin");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByLabel("Interface scale")
    .selectOption("150");
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("button", { name: "Done" })
    .click();
  const toolbar = page.locator(".query-controls");
  const bounds = (await toolbar.boundingBox())!;
  for (const control of [
    toolbar.getByRole("button", { name: "Run query" }),
    toolbar.getByLabel("Query connection"),
    toolbar.locator(".transaction-trigger"),
    toolbar.getByRole("button", {
      name: "Export",
      exact: true,
    }),
    toolbar.getByRole("button", { name: "More query actions" }),
  ]) {
    const box = (await control.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(bounds.x);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height);
  }
  await toolbar.getByRole("button", { name: "More query actions" }).click();
  await expect(
    toolbar.getByRole("button", { name: "Disconnect" }),
  ).toBeInViewport();
});

// The clock is installed so the threshold is crossed deterministically rather
// than by waiting, and so ten one-second ticks cost no wall time.
test("the transaction warns once it is idle past the threshold, and not before", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin");
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:00",
  );
  await expect(page.getByText("idle too long")).toHaveCount(0);

  await page.clock.fastForward(59_000);
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:59",
  );
  await expect(page.getByText("idle too long")).toHaveCount(0);

  await page.clock.fastForward(1_000);
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 01:00",
  );
  // The word, not only the colour: the warning is readable without hue.
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  // It is announced once, by appearing, not re-read on every tick.
  await expect(page.locator(".sr-only[role='status']")).toHaveText(
    "Transaction open too long",
  );
});

test("a transaction with a statement still running shows its age without warning", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin hold");
  await page.clock.fastForward(600_000);
  // Ten minutes old, far past the threshold, and still working.
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 10:00",
  );
  await expect(page.getByText("idle too long")).toHaveCount(0);
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Running",
  );

  // Nothing about the transaction changes except that it stops executing, and
  // that alone is what raises the warning.
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 10:00",
  );
});

test("a failed transaction warns under its own name", async ({ page }) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "fail");
  await page.clock.fastForward(75_000);
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Failed · 01:15",
  );
  await expect(page.locator(".transaction-trigger")).toHaveClass(
    /transaction-failed/,
  );
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
});

test("the duration and the warning end with the transaction", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin");
  await page.clock.fastForward(120_000);
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();

  await page.locator(".cm-content").fill("commit");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Auto");
  await expect(page.getByText("idle too long")).toHaveCount(0);
  await expect(page.locator(".transaction-trigger")).not.toContainText("· 00:");

  // The clock only advances while a block is open, so a block opened after a
  // quiet stretch must start from zero and count from there, not inherit the
  // reading the previous one left behind.
  await page.clock.fastForward(300_000);
  await page.locator(".cm-content").fill("begin");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:00",
  );
  await page.clock.fastForward(5_000);
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:05",
  );
});

test("the threshold survives a reload and refuses anything but whole seconds", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "begin");
  await page.getByRole("button", { name: "Settings" }).click();
  const field = page.getByLabel("Transaction warning seconds");
  await expect(field).toHaveValue("60");

  await field.fill("30");
  await field.blur();
  await expect(field).toHaveValue("30");
  await page.reload();
  await runOn(page, "p1", "begin");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "30",
  );

  // A zero or a negative would warn immediately and permanently.
  for (const refused of ["0", "-5"]) {
    await page.getByLabel("Transaction warning seconds").fill(refused);
    await page.getByLabel("Transaction warning seconds").blur();
    await expect(field).toHaveValue(refused);
    await expect(field).toHaveAttribute("aria-invalid", "true");
  }

  // Text that never was a number is refused on the way back in, too.
  await page.evaluate(() =>
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ transactionWarningSeconds: "abc" }),
    ),
  );
  await page.reload();
  await runOn(page, "p1", "begin");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
});

test("the old warning key is ignored, and Reset leaves the session, its block and its results alone", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("transaction-warning-seconds", "15"),
  );
  await workbench(page);
  await runOn(page, "p1", "begin");
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
  await page.getByLabel("Transaction warning seconds").fill("30");
  await page.getByLabel("Theme").selectOption("light");
  await page.getByRole("button", { name: "Reset settings" }).click();
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await expect(page.getByRole("grid", { name: "Query results" })).toHaveCount(
    1,
  );
  await expect(page.locator(".cm-content")).toHaveText("begin");
  expect(await page.evaluate(() => (window as any).__statements)).toEqual([
    "begin",
  ]);
  expect(
    await page.evaluate(() =>
      localStorage.getItem("transaction-warning-seconds"),
    ),
  ).toBe("15");
});

test("the one-second tick does not make the result grid read again", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin");
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:00",
  );
  await expect(
    page
      .getByRole("grid", { name: "Query results" })
      .getByRole("gridcell")
      .first(),
  ).toBeVisible();
  const before = await page.evaluate(
    () => (window as any).__viewports.length as number,
  );
  expect(before).toBeGreaterThan(0);

  // Ten ticks of the transaction clock, with the grid untouched.
  for (let tick = 0; tick < 10; tick += 1) await page.clock.fastForward(1_000);
  await expect(page.locator(".transaction-trigger")).toContainText(
    "Tx: Open · 00:10",
  );
  expect(
    await page.evaluate(() => (window as any).__viewports.length as number),
  ).toBe(before);
});

test("independent console leaves the source transaction open", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "BEGIN");
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await page.getByRole("button", { name: /^Query connection:/ }).click();
  await page
    .getByRole("menuitem", { name: "New console on current connection" })
    .click();
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.locator(".cm-content").fill("SELECT 1");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__statements))
    .toEqual(["BEGIN", "SELECT 1"]);
  const routes = await page.evaluate(() => (window as any).__routes);
  expect(routes).toHaveLength(2);
  expect(routes[0]).not.toBe(routes[1]);
  await page
    .getByRole("tablist", { name: "SQL tabs" })
    .getByRole("tab")
    .first()
    .click();
  await expect(page.locator(".transaction-trigger")).toContainText("Tx: Open");
  await expect(page.locator(".cm-content")).toHaveText("BEGIN");
});
