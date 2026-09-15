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
  await expect(page.getByText(/Transaction: Open/)).toBeVisible();
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit Local" }).click();
  await page
    .getByRole("combobox", { name: "Engine", exact: true })
    .selectOption("clickhouse");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator(".query-controls .dialect-label")).toHaveText(
    "PostgreSQL",
  );
  await expect(page.getByText(/Transaction: Open/)).toBeVisible();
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

// The sidebar, the header and the toolbar read one derivation, so this drives
// real sessions rather than asserting the model twice: the model's own rules
// are unit-tested, and what matters here is that the three views agree.
async function workbench(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const profiles = ["Warehouse", "Analytics"].map((name, index) => ({
      id: `p${index + 1}`,
      name,
      engine: "postgresql",
      host: "localhost",
      port: 5432,
      database: "test",
      username: "me",
      tlsMode: "disable",
      connectTimeoutSeconds: 10,
      queryTimeoutSeconds: 30,
      hasPassword: false,
    }));
    const snapshots: Record<string, any> = {};
    const pending: Record<string, () => void> = {};
    const viewports: string[] = [];
    Object.assign(window, {
      isTauri: true,
      __viewports: viewports,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: any = {}) => {
          if (command === "list_connections") return profiles;
          if (command === "execute_query") {
            // `lose` reports a session the server no longer holds; `hold`
            // stays running until the test cancels or closes it.
            const lost = args.sql.includes("lose");
            // `begin` and `fail` open a block that outlives the statement;
            // `commit` ends it. The start is stamped when the block opens, the
            // way the ReadyForQuery observer stamps it.
            const opens = /begin|fail/.test(args.sql);
            const session = {
              profileId: args.profileId,
              engine: "postgresql",
              activity: "running",
              transaction: opens
                ? args.sql.includes("fail")
                  ? "failed"
                  : "active"
                : "none",
              affinity: "clean",
              connected: true,
              queryId: args.queryId,
              transactionStartedAt: opens ? Date.now() : null,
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
              queryId: args.queryId,
              status: "completed",
              elapsedMs: 5,
              rowsSeen: "1",
              message: "Query complete",
              session,
              result: {
                resultId: args.queryId,
                status: "completed",
                sets: [
                  {
                    rowCount: 3,
                    columns: [
                      {
                        name: "n",
                        nativeType: "int4",
                        nativeTypeId: 23,
                        typeModifier: -1,
                        nullable: false,
                        representation: "textOrBinary",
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
          }
          if (command === "result_viewport") {
            viewports.push(args.resultId);
            return {
              rowStart: args.rowStart,
              columnStart: args.columnStart,
              rows: Array.from({ length: args.rowCount }, (_, r) =>
                Array.from({ length: args.columnCount }, () => ({
                  text: String(args.rowStart + r),
                  isNull: false,
                  truncated: false,
                  encoding: "utf8",
                })),
              ),
            };
          }
          if (command === "session_snapshot")
            return snapshots[args.tabId] ?? null;
          if (command === "cancel_query") pending[args.tabId]?.();
          if (command === "close_session") {
            pending[args.tabId]?.();
            delete snapshots[args.tabId];
          }
          return null;
        },
      },
    });
  });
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
  await page.getByLabel("Query connection").selectOption(profileId);
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}

test("each connection shows its own session state, and the header aggregates them", async ({
  page,
}) => {
  await workbench(page);
  // A stored profile is not a session, and neither row claims otherwise.
  await expect(row(page, "Warehouse")).toContainText("No session");
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".header-right")).toHaveText(
    "No active connections",
  );

  await runOn(page, "p1", "select 1");
  await expect(page.getByText("Query complete", { exact: true })).toBeVisible();
  await expect(row(page, "Warehouse")).toContainText("Connected");
  // Binding one profile says nothing about the other.
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".header-right")).toHaveText(
    "Connected · 1 connection",
  );
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Idle",
  );

  // A second connection whose session the server no longer holds.
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await runOn(page, "p2", "select lose");
  await expect(row(page, "Analytics")).toContainText("Lost");
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Lost",
  );
  // A lost session must not be masked by a healthy one, in either direction.
  await expect(row(page, "Warehouse")).toContainText("Connected");
  await expect(page.locator(".header-right")).toHaveText(
    "Lost · 2 connections",
  );

  // Switching to the healthy tab must not change what the header reports: it
  // speaks for the workspace, and the lost session is still there.
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Idle",
  );
  await expect(page.locator(".header-right")).toHaveText(
    "Lost · 2 connections",
  );
});

test("a running query shows as busy on its connection, not on the workspace only", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "select hold");
  await expect(row(page, "Warehouse")).toContainText("Busy");
  await expect(row(page, "Analytics")).toContainText("No session");
  await expect(page.locator(".header-right")).toHaveText("Busy · 1 connection");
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
  await expect(page.getByText("Query complete", { exact: true })).toBeVisible();
  const labels: Record<string, string> = {
    none: "No session",
    connecting: "Connecting",
    connected: "Connected",
    busy: "Busy",
    lost: "Lost",
  };
  const dots = await page.locator(".status-dot").evaluateAll((nodes) =>
    nodes.map((node) => ({
      state: node.getAttribute("data-state"),
      text: node.closest("[data-status-row]")?.textContent?.trim() ?? "",
    })),
  );
  expect(dots.length).toBeGreaterThan(2);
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
  await expect(page.getByText("Query complete", { exact: true })).toBeVisible();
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

// The clock is installed so the threshold is crossed deterministically rather
// than by waiting, and so ten one-second ticks cost no wall time.
test("the transaction warns once it is idle past the threshold, and not before", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin");
  await expect(page.getByText("Transaction: Open · 00:00")).toBeVisible();
  await expect(page.getByText("idle too long")).toHaveCount(0);

  await page.clock.fastForward(59_000);
  await expect(page.getByText("Transaction: Open · 00:59")).toBeVisible();
  await expect(page.getByText("idle too long")).toHaveCount(0);

  await page.clock.fastForward(1_000);
  await expect(page.getByText("Transaction: Open · 01:00")).toBeVisible();
  // The word, not only the colour: the warning is readable without hue.
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  // It is announced once, by appearing, not re-read on every tick.
  await expect(page.locator(".session-details [role='status']")).toHaveText(
    "idle too long",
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
  await expect(page.getByText("Transaction: Open · 10:00")).toBeVisible();
  await expect(page.getByText("idle too long")).toHaveCount(0);
  await expect(page.locator(".query-controls [role='status']")).toHaveText(
    "Running",
  );

  // Nothing about the transaction changes except that it stops executing, and
  // that alone is what raises the warning.
  await page.getByRole("button", { name: "Cancel query" }).click();
  await expect(page.getByText("idle too long", { exact: true })).toBeVisible();
  await expect(page.getByText("Transaction: Open · 10:00")).toBeVisible();
});

test("a failed transaction warns under its own name", async ({ page }) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "fail");
  await page.clock.fastForward(75_000);
  await expect(page.getByText("Transaction: Failed · 01:15")).toBeVisible();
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
  await expect(page.getByText("Transaction: None")).toBeVisible();
  await expect(page.getByText("idle too long")).toHaveCount(0);
  await expect(page.getByText(/Transaction: None ·/)).toHaveCount(0);

  // The clock only advances while a block is open, so a block opened after a
  // quiet stretch must start from zero and count from there, not inherit the
  // reading the previous one left behind.
  await page.clock.fastForward(300_000);
  await page.locator(".cm-content").fill("begin");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.getByText("Transaction: Open · 00:00")).toBeVisible();
  await page.clock.fastForward(5_000);
  await expect(page.getByText("Transaction: Open · 00:05")).toBeVisible();
});

test("the threshold survives a reload and refuses anything but whole seconds", async ({
  page,
}) => {
  await workbench(page);
  await runOn(page, "p1", "begin");
  const field = page.getByLabel("Transaction warning seconds");
  await expect(field).toHaveValue("60");

  await field.fill("30");
  await field.blur();
  await expect(field).toHaveValue("30");
  await page.reload();
  await runOn(page, "p1", "begin");
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "30",
  );

  // A zero or a negative would warn immediately and permanently.
  for (const refused of ["0", "-5"]) {
    await page.getByLabel("Transaction warning seconds").fill(refused);
    await page.getByLabel("Transaction warning seconds").blur();
    await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
      "60",
    );
  }

  // Text that never was a number is refused on the way back in, too.
  await page.evaluate(() =>
    localStorage.setItem("transaction-warning-seconds", "abc"),
  );
  await page.reload();
  await runOn(page, "p1", "begin");
  await expect(page.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
});

test("the one-second tick does not make the result grid read again", async ({
  page,
}) => {
  await page.clock.install();
  await workbench(page);
  await runOn(page, "p1", "begin");
  await expect(page.getByText("Transaction: Open · 00:00")).toBeVisible();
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
  await expect(page.getByText("Transaction: Open · 00:10")).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__viewports.length as number),
  ).toBe(before);
});
