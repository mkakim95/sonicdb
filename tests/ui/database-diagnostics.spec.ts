import type { DiagnosticData } from "../../src/ipc/generated/DiagnosticData";
import type { TerminationOutcome } from "../../src/ipc/generated/TerminationOutcome";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";

async function setup(
  page: Page,
  engine: "postgresql" | "clickhouse" | "redshift",
  readOnly = true,
) {
  await installNativeMock(
    page,
    ([engine, readOnly]) => {
      const state = {
        calls: [] as string[],
        fail: false,
        showAlerts: false,
        rejectLoadErrors: false,
        rowCount: 1,
        limitedVisibility: false,
        holdSection: "",
        release: null as (() => void) | null,
        termination: "requested" as TerminationOutcome,
      };
      const session = {
        pid: "742",
        startedAt: "2026-12-01 15:00:00+00",
        backendStartedAt: "2026-12-01 14:00:00+00",
        transactionStartedAt: "2026-12-01 14:58:00+00",
        user: "reporter",
        database: "analytics",
        application: "billing",
        client: "10.0.0.8",
        state: "active",
        query: "UPDATE invoices SET paid = true WHERE id = 1",
        queryAgeMs: 90000,
        transactionAgeMs: 120000,
        waitEventType: "Lock",
        waitEvent: "transactionid",
        blockers: [
          {
            pid: "741",
            startedAt: null,
            backendStartedAt: "2026-12-01 14:00:00+00",
            transactionStartedAt: "2026-12-01 14:58:00+00",
            user: "writer",
            state: "idle in transaction",
            query: "UPDATE invoices SET total = 100 WHERE id = 1",
          },
        ],
        blockerCount: 1,
      };
      Object.assign(window, {
        isTauri: true,
        __diagnosticsTest: state,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () =>
                [
                  {
                    ...window.__nativeProfileDefaults,
                    id: "profile-1",
                    name: "Warehouse",
                    engine,
                    host: "db.example.test",
                    port:
                      engine === "postgresql"
                        ? 5432
                        : engine === "redshift"
                          ? 5439
                          : 8123,
                    database: "analytics",
                    username: "analyst",
                    tlsMode: "disable" as const,
                    caCertificatePem: null,
                    connectTimeoutSeconds: 10,
                    queryTimeoutSeconds: 30,
                    ssh: null,
                    historyEnabled: false,
                    readOnly,
                    databases: [],
                    folder: "",
                    hasPassword: true,
                    targetKey: "route-1",
                  },
                ].flatMap((profile) => [
                  profile,
                  {
                    ...profile,
                    id: "profile-2",
                    name: "Secondary",
                    targetKey: "route-2",
                  },
                ]),
              list_active_queries: () => [],
              cancel_active_query: (args) => {
                Object.assign(window, { __cancelledDiagnostic: args });
                return false;
              },
              terminate_session: (args) => {
                Object.assign(window, { __terminated: args });
                return state.termination;
              },
              database_diagnostics: async (args) => {
                if (!(
                  (args.profileId === "profile-1" &&
                    args.targetKey === "route-1") ||
                  (args.profileId === "profile-2" &&
                    args.targetKey === "route-2")
                ))
                  throw new Error("Wrong connection route");
                const kind = args.section;
                state.calls.push(kind);
                if (state.fail || kind === "merges")
                  throw new Error("This account cannot read system.merges.");
                if (kind === "redshiftLocks") {
                  return {
                    data: {
                      kind,
                      rows: [
                        {
                          pid: "742",
                          user: "reporter",
                          database: "analytics",
                          transactionId: "9007199254740993",
                          startedAt: "2026-10-25 10:00:00",
                          mode: "AccessExclusiveLock",
                          objectType: "relation",
                          relationId: "51",
                          granted: false,
                        },
                        {
                          pid: "741",
                          user: "writer",
                          database: "analytics",
                          transactionId: "20",
                          startedAt: "2026-10-25 09:59:00",
                          mode: "AccessShareLock",
                          objectType: "relation",
                          relationId: "51",
                          granted: true,
                        },
                      ],
                    },
                    truncated: false,
                    limitedVisibility: true,
                  };
                }
                if (kind === "redshiftTableHealth") {
                  return {
                    data: {
                      kind,
                      rows: [
                        {
                          schema: "public",
                          table: "events",
                          tableId: "51",
                          sizeMb: "128",
                          rowCount: "9007199254740993",
                          unsortedPercent: "12.50",
                          statsOffPercent: null,
                          rowSkew: "2.25",
                          distributionStyle: "KEY(account_id)",
                          firstSortKey: "account_id",
                          sortKeyCount: "2",
                          sortKeys: "account_id, created_at",
                        },
                      ],
                    },
                    truncated: false,
                    limitedVisibility: false,
                  };
                }
                if (kind === "redshiftPerformance") {
                  return {
                    data: {
                      kind,
                      rows: {
                        queries: [
                          {
                            queryId: "9007199254740993",
                            queryType: "SELECT",
                            status: "success",
                            startedAt: "2026-12-04 12:30:00",
                            queueTimeUs: "1250000",
                            executionTimeUs: "22100",
                            spilledLocalBlocks: "7",
                            spilledRemoteBlocks: "0",
                            nestedLoopSteps: "1",
                            broadcastSteps: "2",
                            redistributionSteps: "3",
                            query: "SELECT * FROM events",
                          },
                        ],
                        alerts: state.showAlerts
                          ? [
                              {
                                queryId: "611",
                                occurredAt: "2026-12-04 12:30:00",
                                event: "Nested Loop Join in the query plan",
                                solution: "Review the join predicates.",
                              },
                            ]
                          : [],
                        stepNotice: null,
                        alertsNotice: state.showAlerts
                          ? null
                          : "This Redshift endpoint does not expose STL_ALERT_EVENT_LOG.",
                        alertsTruncated: false,
                      },
                    },
                    truncated: false,
                    limitedVisibility: true,
                  };
                }
                if (kind === "redshiftLoadErrors") {
                  if (state.rejectLoadErrors) {
                    throw new Error(
                      "This account cannot read SYS_LOAD_ERROR_DETAIL.",
                    );
                  }
                  return {
                    data: {
                      kind,
                      rows: {
                        source: "stl",
                        errors: [
                          {
                            queryId: "742",
                            tableId: "51",
                            startedAt: "2026-12-04 12:30:00",
                            fileName: "s3://imports/events.csv",
                            lineNumber: "9007199254740993",
                            columnName: "id",
                            columnType: "int4",
                            position: "0",
                            errorCode: "1207",
                            message: "Invalid digit",
                          },
                        ],
                      },
                    },
                    truncated: false,
                    limitedVisibility: true,
                  };
                }
                const data: DiagnosticData =
                  kind === "blocking"
                    ? {
                        kind,
                        rows: Array.from(
                          { length: state.rowCount },
                          (_, index) => ({
                            ...session,
                            pid: String(742 + index),
                          }),
                        ),
                      }
                    : kind === "transactions"
                      ? {
                          kind,
                          rows: Array.from(
                            { length: state.rowCount },
                            (_, index) => ({
                              ...session,
                              pid: String(741 + index),
                              state: "idle in transaction",
                              blockers: [],
                              blockerCount: 0,
                            }),
                          ),
                        }
                      : kind === "mutations"
                        ? {
                            kind,
                            rows: [
                              {
                                database: "analytics",
                                table: "events",
                                id: "mutation_4.txt",
                                command: "DELETE WHERE expired = 1",
                                createdAt: "2026-10-25 10:00:00",
                                partsToDo: "0",
                                latestFailedPart: "all_1_4_1",
                                latestFailReason: "Disk is full",
                              },
                            ],
                          }
                        : {
                            kind,
                            rows: [
                              {
                                database: "analytics",
                                table: "events",
                                replica: "replica-2",
                                readOnly: true,
                                sessionExpired: false,
                                queueSize: "18446744073709551615",
                                delaySeconds: "90",
                                totalReplicas: "3",
                                activeReplicas: "2",
                                lastQueueError: "Cannot fetch part",
                                keeperError: "",
                              },
                            ],
                          };
                if (state.holdSection === kind)
                  await new Promise<void>((resolve) => {
                    state.release = resolve;
                  });
                if (args.profileId === "profile-2") {
                  for (const row of data.rows)
                    if ("query" in row) row.query = "SELECT 'second target'";
                }
                return {
                  data,
                  truncated: kind === "replicas",
                  limitedVisibility: state.limitedVisibility,
                };
              },
              metadata_children: () => ({
                nodes: [],
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              }),
            },
            { plugins: { "plugin:event|listen": () => 1 } },
          ),
        },
      });
    },
    [engine, readOnly] as const,
  );
  await page.goto("/");
  await connectionAction(page, "Warehouse", "Session monitor…");
  return page.getByRole("dialog", { name: "Session monitor" });
}

test("PostgreSQL diagnostics show blockers and idle long transactions, loading only the selected section", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql");
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls),
  ).toEqual([]);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByText("Lock · transactionid", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Cancel query", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByText("Blocked by PID 741 · writer · idle in transaction", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByText("UPDATE invoices SET total = 100 WHERE id = 1", {
      exact: true,
    }),
  ).toBeVisible();
  await page.screenshot({ path: "/tmp/sonicdb-postgres-diagnostics.png" });
  await dialog
    .getByRole("tab", { name: "Long transactions", exact: true })
    .click();
  await expect(
    dialog.getByText("Transaction age: 2m 0s", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("idle in transaction", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls),
  ).toEqual(["blocking", "transactions"]);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).not.toBeVisible();
});

test("ClickHouse diagnostics distinguish unfinished mutations, unavailable merges and replica failures", async ({
  page,
}) => {
  const dialog = await setup(page, "clickhouse");
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(dialog.getByText("Disk is full", { exact: true })).toBeVisible();
  await expect(
    dialog.getByText("Parts remaining: 0", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Mutation is not finished, even when no parts remain.", {
      exact: true,
    }),
  ).toBeVisible();
  await dialog.getByRole("tab", { name: "Merges", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "This account cannot read system.merges.",
  );
  await expect(
    dialog.getByText("No running merges.", { exact: true }),
  ).not.toBeVisible();
  await dialog.getByRole("tab", { name: "Replicas", exact: true }).click();
  await expect(
    dialog.getByText("Read-only replica", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: "/tmp/sonicdb-clickhouse-diagnostics.png" });
  await expect(
    dialog.getByText("Cannot fetch part", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      /18[\s,.]?446[\s,.]?744[\s,.]?073[\s,.]?709[\s,.]?551[\s,.]?615/,
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText("More rows are available. Showing the first 100.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.fail = true;
  });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(
    dialog.getByText("replica-2", { exact: true }),
  ).not.toBeVisible();
});

test("diagnostic polling pauses, stops when hidden and ignores a late response from another section", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql");
  await page.clock.install();
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByText("Lock · transactionid", { exact: true }),
  ).toBeVisible();
  await page.clock.fastForward(5000);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
    )
    .toBe(2);
  await dialog
    .getByRole("checkbox", { name: "Auto-refresh every 5 seconds" })
    .uncheck();
  await page.clock.fastForward(15000);
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
  ).toBe(2);
  await dialog
    .getByRole("checkbox", { name: "Auto-refresh every 5 seconds" })
    .check();
  await page.evaluate(() =>
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    }),
  );
  await page.clock.fastForward(10000);
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
  ).toBe(2);
  await page.evaluate(() =>
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    }),
  );
  await dialog
    .getByRole("checkbox", { name: "Auto-refresh every 5 seconds" })
    .uncheck();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.holdSection = "blocking";
  });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
    )
    .toBe(3);
  await dialog
    .getByRole("tab", { name: "Long transactions", exact: true })
    .click();
  await expect(
    dialog.getByText("idle in transaction", { exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.release();
  });
  await expect(
    dialog.getByText("Blocked by PID 741 · writer · idle in transaction", {
      exact: true,
    }),
  ).not.toBeVisible();
  await dialog
    .getByRole("tab", { name: "Active queries", exact: true })
    .click();
  await page.clock.fastForward(15000);
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
  ).toBe(4);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.clock.fastForward(15000);
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
  ).toBe(4);
});

test("large diagnostic lists scroll within the dialog and keep Close reachable", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql");
  await page.setViewportSize({ width: 900, height: 600 });
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.rowCount = 100;
  });
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(dialog.locator(".session-monitor-entry")).toHaveCount(100);
  await expect(
    dialog.getByRole("button", { name: "Close", exact: true }),
  ).toBeInViewport();
  const scroll = dialog.locator(".session-monitor-scroll");
  expect(
    await scroll.evaluate((node) => node.scrollHeight > node.clientHeight),
  ).toBe(true);
  await dialog
    .locator(".session-monitor-entry")
    .last()
    .scrollIntoViewIfNeeded();
  await expect(
    dialog.locator(".session-monitor-entry").last(),
  ).toBeInViewport();
  await expect(
    dialog.getByRole("button", { name: "Close", exact: true }),
  ).toBeInViewport();
  await dialog
    .getByRole("tab", { name: "Blocking sessions", exact: true })
    .focus();
  await page.keyboard.press("ArrowRight");
  await expect(
    dialog.getByRole("tab", { name: "Long transactions", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
});

test("PostgreSQL names restricted visibility even when its diagnostic list is empty", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql");
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.limitedVisibility = true;
    (window as any).__diagnosticsTest.rowCount = 0;
  });
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByText(
      "Limited visibility: other users’ sessions may be hidden. Results cover only sessions this account can inspect.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText("No blocked sessions visible to this account.", {
      exact: true,
    }),
  ).toBeVisible();
});

test("reopening the monitor on another connection ignores an old diagnostic response", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql");
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.holdSection = "blocking";
  });
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__diagnosticsTest.calls.length),
    )
    .toBe(1);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.holdSection = "";
  });
  await connectionAction(page, "Secondary", "Session monitor…");
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByText("SELECT 'second target'", { exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.release();
  });
  await expect(
    dialog.getByText("SELECT 'second target'", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("UPDATE invoices SET paid = true WHERE id = 1", {
      exact: true,
    }),
  ).not.toBeVisible();
});

test("Redshift diagnostics show pending locks and visible holders on the same relation", async ({
  page,
}) => {
  const dialog = await setup(page, "redshift");
  await dialog.getByRole("tab", { name: "Diagnostics" }).click();
  await expect(
    dialog.getByRole("tab", { name: "Lock contention" }),
  ).toBeVisible();
  await expect(dialog.getByText("Waiting", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Granted", { exact: true })).toBeVisible();
  await expect(dialog.getByText("PID 742", { exact: true })).toBeVisible();
  await expect(
    dialog.getByText("Transaction 9007199254740993", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Limited visibility:", { exact: false }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__diagnosticsTest.calls),
  ).toEqual(["redshiftLocks"]);
});

test("Redshift diagnostics preserve large counts and separate query history from unavailable alerts", async ({
  page,
}) => {
  const dialog = await setup(page, "redshift");
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await dialog.getByRole("tab", { name: "Table health", exact: true }).click();
  await expect(
    dialog.getByText("9 007 199 254 740 993", { exact: false }),
  ).toBeVisible();
  await expect(dialog.getByText("Size: 128 MB", { exact: true })).toBeVisible();
  await expect(
    dialog.getByText("Stats off: Unavailable", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Sort keys: account_id, created_at", { exact: true }),
  ).toBeVisible();

  await dialog
    .getByRole("tab", { name: "Query performance", exact: true })
    .click();
  await expect(
    dialog.getByText("Queue time: 1.25 s", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Execution time: 22.1 ms", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Local spill: 7 blocks", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      "This Redshift endpoint does not expose STL_ALERT_EVENT_LOG.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText("No optimizer alerts visible to this account.", {
      exact: true,
    }),
  ).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.showAlerts = true;
  });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  const alerts = dialog.getByRole("region", { name: "Optimizer alerts" });
  await alerts.getByText("1 alert", { exact: true }).click();
  await expect(
    alerts.getByText("Nested Loop Join in the query plan"),
  ).toBeVisible();
  await expect(
    alerts.getByText("Legacy query 611", { exact: true }),
  ).toBeVisible();
});

test("Redshift load errors identify legacy coverage and surface denied access", async ({
  page,
}) => {
  const dialog = await setup(page, "redshift");
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await dialog.getByRole("tab", { name: "Load errors", exact: true }).click();
  await expect(
    dialog.getByText(
      "STL_LOAD_ERRORS covers only the main provisioned cluster.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    dialog.getByText("Invalid digit", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("s3://imports/events.csv", { exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Line 9 007 199 254 740 993", { exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__diagnosticsTest.rejectLoadErrors = true;
  });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "This account cannot read SYS_LOAD_ERROR_DETAIL.",
  );
  await expect(dialog.getByText("Invalid digit", { exact: true })).toHaveCount(
    0,
  );
});

test("diagnostic cancellation retains the snapshot identity and an idle blocker has no cancel action", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql", false);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Cancel blocking query" }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "Cancel query", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: "Cancel query", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Confirm cancellation" }).click();
  await expect(
    dialog.getByText("That query is no longer active."),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__cancelledDiagnostic),
  ).toMatchObject({
    id: "742",
    user: "reporter",
    startedAt: "2026-12-01 15:00:00+00",
    targetKey: "route-1",
  });
});

test("an idle blocker can be terminated after confirmation", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql", false);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  const terminate = dialog
    .locator(".monitor-blocker")
    .getByRole("button", { name: "Terminate session", exact: true });
  await terminate.click();
  const confirmation = dialog.getByRole("alert");
  await expect(confirmation).toContainText(
    "Terminate the session from writer (PID 741)? Its connection closes and any open transaction is rolled back.",
  );
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => (window as any).__terminated)).toBe(
    undefined,
  );

  await terminate.click();
  await confirmation
    .getByRole("button", { name: "Keep session", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__terminated)).toBe(
    undefined,
  );

  const calls = () =>
    page.evaluate(() => (window as any).__diagnosticsTest.calls.length);
  const before = await calls();
  await terminate.click();
  await confirmation
    .getByRole("button", { name: "Terminate session", exact: true })
    .click();
  await expect(
    dialog.getByText(
      "Termination requested. PostgreSQL rolls back any open transaction.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(await page.evaluate(() => (window as any).__terminated)).toEqual({
    profileId: "profile-1",
    targetKey: "route-1",
    session: {
      pid: "741",
      user: "writer",
      backendStartedAt: "2026-12-01 14:00:00+00",
      transactionStartedAt: "2026-12-01 14:58:00+00",
    },
  });
  await expect.poll(calls).toBeGreaterThan(before);
});

test("termination reports a changed session and a missing privilege", async ({
  page,
}) => {
  const dialog = await setup(page, "postgresql", false);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await dialog
    .getByRole("tab", { name: "Long transactions", exact: true })
    .click();
  for (const [outcome, message] of [
    [
      "sessionChanged",
      "That session has ended or started another transaction. Nothing was terminated.",
    ],
    ["notPermitted", "This account cannot terminate that session."],
  ]) {
    await page.evaluate((value) => {
      (window as any).__diagnosticsTest.termination = value;
    }, outcome);
    await dialog
      .locator(".session-monitor-entry")
      .getByRole("button", { name: "Terminate session", exact: true })
      .click();
    await dialog
      .getByRole("alert")
      .getByRole("button", { name: "Terminate session", exact: true })
      .click();
    await expect(dialog.getByText(message!, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  }
});

test("a waiting session offers no termination", async ({ page }) => {
  const dialog = await setup(page, "postgresql", false);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  // The only button belongs to the blocker, not to the session that waits.
  await expect(
    dialog.getByRole("button", { name: "Terminate session", exact: true }),
  ).toHaveCount(1);
  await expect(
    dialog
      .locator(".monitor-blocker")
      .getByRole("button", { name: "Terminate session", exact: true }),
  ).toHaveCount(1);
});

test("a read-only profile offers no termination", async ({ page }) => {
  const dialog = await setup(page, "postgresql", true);
  await dialog.getByRole("tab", { name: "Diagnostics", exact: true }).click();
  await expect(
    dialog.getByText("Blocked by PID 741 · writer · idle in transaction", {
      exact: true,
    }),
  ).toBeVisible();
  const terminate = dialog.getByRole("button", {
    name: "Terminate session",
    exact: true,
  });
  await expect(terminate).toHaveCount(0);
  await dialog
    .getByRole("tab", { name: "Long transactions", exact: true })
    .click();
  await expect(
    dialog.getByText("Transaction age: 2m 0s", { exact: true }),
  ).toBeVisible();
  await expect(terminate).toHaveCount(0);
});
