import type { DiagnosticData } from "../../src/ipc/generated/DiagnosticData";
import type { TerminationOutcome } from "../../src/ipc/generated/TerminationOutcome";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";

async function setup(page: Page, readOnly: boolean) {
  await installNativeMock(
    page,
    (readOnly) => {
      const state = {
        calls: [] as string[],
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
              list_connections: () => [
                {
                  ...window.__nativeProfileDefaults,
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
                  readOnly,
                  databases: [],
                  folder: "",
                  hasPassword: true,
                  targetKey: "route-1",
                },
              ],
              list_active_queries: () => [],
              execute_query: () => {
                throw new Error("Nothing should run.");
              },
              cancel_active_query: (args) => {
                Object.assign(window, { __cancelledDiagnostic: args });
                return false;
              },
              terminate_session: (args) => {
                Object.assign(window, { __terminated: args });
                return state.termination;
              },
              database_diagnostics: ({ profileId, targetKey, section }) => {
                if (profileId !== "profile-1" || targetKey !== "route-1")
                  throw new Error("Wrong connection route");
                if (section !== "blocking" && section !== "transactions")
                  throw new Error("Unexpected diagnostics section");
                state.calls.push(section);
                const data: DiagnosticData =
                  section === "blocking"
                    ? { kind: section, rows: [session] }
                    : {
                        kind: section,
                        rows: [
                          {
                            ...session,
                            pid: "741",
                            state: "idle in transaction",
                            blockers: [],
                            blockerCount: 0,
                          },
                        ],
                      };
                return { data, truncated: false, limitedVisibility: false };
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
    readOnly,
  );
  await page.goto("/");
  await connectionAction(page, "Warehouse", "Session monitor…");
  return page.getByRole("dialog", { name: "Session monitor" });
}

test("diagnostic cancellation retains the snapshot identity and an idle blocker has no cancel action", async ({
  page,
}) => {
  const dialog = await setup(page, false);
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
  const dialog = await setup(page, false);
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
  const dialog = await setup(page, false);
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

test("a read-only profile offers no termination", async ({ page }) => {
  const dialog = await setup(page, true);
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
