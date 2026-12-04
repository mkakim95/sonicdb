import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test } from "@playwright/test";
import { connectionAction } from "./rowMenu";

const profile = {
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
  readOnly: false,
  databases: [],
  folder: "",
  hasPassword: true,
  targetKey: "route-1",
};

test("a connection's active query can be cancelled by its execution identity", async ({
  page,
}) => {
  await installNativeMock(
    page,
    (only) => {
      const state = {
        calls: [] as { command: string; args: Record<string, unknown> }[],
        active: true,
        holdRefresh: false,
        releaseRefresh: null as (() => void) | null,
      };
      Object.assign(window, {
        isTauri: true,
        __monitorTest: state,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => [only],
              list_active_queries: async (args) => {
                state.calls.push({ command: "list_active_queries", args });
                if (state.holdRefresh) {
                  await new Promise<void>((resolve) => {
                    state.releaseRefresh = resolve;
                  });
                  return [];
                }
                return state.active
                  ? [
                      {
                        id: "741",
                        startedAt: "2026-09-26 13:02:03+00",
                        user: "analyst",
                        database: "analytics",
                        elapsedMs: 2500,
                        application: "reporting",
                        client: "10.0.0.8",
                        clientPort: 0,
                        query: "SELECT pg_sleep(30)",
                      },
                    ]
                  : [];
              },
              cancel_active_query: (args) => {
                state.calls.push({ command: "cancel_active_query", args });
                state.active = false;
                return true;
              },
              metadata_children: () => ({
                nodes: [],
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              }),
              metadata_search: () => ({
                failures: [],
                hits: [],
                truncated: false,
                scope: [],
              }),
              session_snapshot: () => null,
            },
            {
              plugins: {
                "plugin:event|listen": () => 1,
                "plugin:event|unlisten": () => {},
              },
            },
          ),
        },
      });
    },
    profile,
  );
  await page.clock.install();
  await page.goto("/");
  await connectionAction(page, "Warehouse", "Database monitor…");
  const dialog = page.getByRole("dialog", { name: "Database monitor" });
  await expect(dialog.getByText("SELECT pg_sleep(30)")).toBeVisible();
  await expect(dialog.getByText("1 active query (up to 200)")).toBeVisible();
  await dialog.getByLabel("Filter queries").fill("unmatched");
  await expect(dialog.getByText("No matching queries.")).toBeVisible();
  await dialog.getByLabel("Filter queries").fill("reporting");
  await dialog.getByLabel("Sort by").selectOption("user");
  await expect(dialog.locator(".tok-keyword").first()).toHaveText("SELECT");
  const auto = dialog.getByRole("checkbox", { name: /Auto-refresh/ });
  await auto.uncheck();
  const count = await page.evaluate(
    () => (window as any).__monitorTest.calls.length,
  );
  await page.clock.fastForward(6000);
  expect(
    await page.evaluate(() => (window as any).__monitorTest.calls.length),
  ).toBe(count);
  await auto.check();
  await page.evaluate(() => ((window as any).__monitorTest.holdRefresh = true));
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(
    () => !!(window as any).__monitorTest.releaseRefresh,
  );
  await dialog.getByRole("button", { name: "Cancel query" }).click();
  await page.evaluate(() => {
    (window as any).__monitorTest.holdRefresh = false;
    (window as any).__monitorTest.releaseRefresh();
  });
  await expect(dialog.getByText(/Cancel this query/)).toBeVisible();
  const refreshCount = () =>
    page.evaluate(
      () =>
        (window as any).__monitorTest.calls.filter(
          (call: { command: string }) => call.command === "list_active_queries",
        ).length,
    );
  const before = await refreshCount();
  await page.clock.fastForward(6000);
  expect(await refreshCount()).toBe(before);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Cancel this query/)).toBeHidden();
  await page.clock.fastForward(3000);
  await expect.poll(refreshCount).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "Cancel query" }).click();
  await dialog.getByRole("button", { name: "Confirm cancellation" }).click();
  await expect(dialog.getByText(/No active queries/)).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__monitorTest.calls);
  expect(calls).toContainEqual({
    command: "cancel_active_query",
    args: {
      profileId: "profile-1",
      targetKey: "route-1",
      id: "741",
      startedAt: "2026-09-26 13:02:03+00",
      user: "analyst",
      client: "10.0.0.8",
      clientPort: 0,
    },
  });
});

test("monitor expansion and copying identify the displayed SQL as a possible prefix", async ({
  page,
}) => {
  const prefix = "SELECT '" + "x".repeat(4088);
  await installNativeMock(
    page,
    ([only, query]) => {
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke({
            list_connections: () => [only],
            list_active_queries: () => [
              {
                id: "31",
                startedAt: "2026-01-01",
                user: "analyst",
                database: "analytics",
                elapsedMs: 10,
                application: "",
                client: "",
                clientPort: 0,
                query,
              },
            ],
          }),
        },
      });
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: (sql: string) => {
            (window as any).__copied = sql;
          },
          write: async (items: ClipboardItem[]) => {
            (window as any).__copied = await (
              await items[0]!.getType("text/plain")
            ).text();
          },
        },
      });
    },
    [{ ...profile, readOnly: true }, prefix] as const,
  );
  await page.goto("/");
  await connectionAction(page, "Warehouse", "Database monitor…");
  const dialog = page.getByRole("dialog", { name: "Database monitor" });
  await expect(dialog.getByText(/SQL may be truncated/)).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Cancel query" }),
  ).toHaveCount(0);
  await dialog.getByRole("button", { name: "Expand displayed SQL" }).click();
  await dialog.getByRole("button", { name: "Copy displayed SQL" }).click();
  await expect(dialog.getByText("Displayed SQL copied.")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__copied)).toBe(prefix);
});
