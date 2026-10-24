import { expect, test } from "@playwright/test";
import { connectionAction } from "./rowMenu";

const profile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "disable",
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
  await page.addInitScript((only) => {
    const state = {
      calls: [] as { command: string; args: Record<string, unknown> }[],
      active: true,
    };
    Object.assign(window, {
      isTauri: true,
      __monitorTest: state,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "plugin:event|listen") return 1;
          if (command === "plugin:event|unlisten") return null;
          if (command === "list_connections") return [only];
          if (command === "list_active_queries") {
            state.calls.push({ command, args });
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
          }
          if (command === "cancel_active_query") {
            state.calls.push({ command, args });
            state.active = false;
            return true;
          }
          if (command === "metadata_children")
            return {
              nodes: [],
              truncated: false,
              source: "server",
              loadedAtMs: Date.now(),
              warning: null,
            };
          if (command === "metadata_search")
            return { hits: [], truncated: false, scope: [] };
          if (command === "session_snapshot") return null;
          return null;
        },
      },
    });
  }, profile);
  await page.goto("/");
  await connectionAction(page, "Warehouse", "Database monitor…");
  const dialog = page.getByRole("dialog", { name: "Database monitor" });
  await expect(dialog.getByText("SELECT pg_sleep(30)")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel query" }).click();
  await expect(dialog.getByText(/Cancel this query/)).toBeVisible();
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
