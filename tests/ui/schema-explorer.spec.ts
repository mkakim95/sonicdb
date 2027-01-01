import { chooseConnection } from "./chooseConnection";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

const profile = {
  ...nativeProfileDefaults,
  id: "profile-1",
  targetKey: "route-1",
  name: "Warehouse",
  engine: "postgresql" as const,
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full" as const,
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: true,
};

/**
 * Mock the metadata IPC at the native boundary and select the profile the
 * explorer follows, the way a user picks a connection for the active tab.
 */
async function native(page: Page) {
  await installNativeMock(
    page,
    (only) => {
      const unit = String.fromCharCode(0x1f);
      const state = {
        queries: [] as string[],
      };
      Object.assign(window, { __metadataTest: state });
      Object.assign(window, { isTauri: true });
      const reply = (nodes: MetadataNode[], truncated = false) => ({
        nodes,
        truncated,
        source: "server" as const,
        loadedAtMs: Date.now(),
        warning: null,
      });
      const listing = (parentId: string | null) => {
        if (parentId === null)
          return reply([
            {
              primaryKey: false,
              id: `d${unit}analytics`,
              kind: "database" as const,
              name: "analytics",
              detail: "queries run here",
              expandable: true,
            },
            {
              primaryKey: false,
              id: `d${unit}reporting`,
              kind: "database" as const,
              name: "reporting",
              detail: "",
              expandable: true,
            },
          ]);
        if (parentId === `d${unit}reporting`)
          return reply([
            {
              primaryKey: false,
              id: `n${unit}reporting${unit}marts`,
              kind: "namespace" as const,
              name: "marts",
              detail: "",
              expandable: true,
            },
          ]);
        if (parentId === `n${unit}reporting${unit}marts`)
          return reply([
            {
              primaryKey: false,
              id: `t${unit}reporting${unit}marts${unit}revenue`,
              kind: "table" as const,
              name: "revenue",
              detail: "",
              expandable: true,
            },
          ]);
        return reply([]);
      };
      Object.assign(window, {
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              query_safety: () => [],
              list_connections: () => [only],
              execute_query: (args) => {
                state.queries.push(
                  `${String(args.database ?? "")}|${String(args.sql ?? "")}`,
                );
                return {
                  analysisAvailable: false,
                  queryId: args.queryId,
                  status: "completed" as const,
                  elapsedMs: 1,
                  rowsSeen: "0",
                  message: "Done",
                  session: {
                    currentDatabase: null,
                    searchPath: null,
                    profileId: only.id,
                    engine: "postgresql" as const,
                    activity: "idle" as const,
                    transaction: "none" as const,
                    affinity: "unknown" as const,
                    connected: true,
                    queryId: null,
                    transactionStartedAt: null,
                    capabilities: [],
                  },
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
              metadata_children: ({ parentId }) => listing(parentId ?? null),
            },
            { plugins: { "plugin:event|listen": () => 1 } },
          ),
        },
      });
    },
    profile,
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
}

const tree = (page: Page) =>
  page.getByRole("tree", { name: "Connections and objects" });
const executed = (page: Page) =>
  page.evaluate(() => (window as any).__metadataTest.queries as string[]);

/**
 * The tree browses every database on the server and a PostgreSQL session stays
 * in the one it connected to, so the tab has to connect to the database the
 * object lives in — the profile's own would name a schema in the wrong one.
 */
test("double-clicking a table in another database runs it in that database", async ({
  page,
}) => {
  await native(page);
  await tree(page).getByRole("treeitem", { name: "reporting" }).click();
  await tree(page).getByRole("treeitem", { name: "marts" }).click();
  await tree(page).getByRole("treeitem", { name: "revenue" }).dblclick();

  await expect(page.getByRole("tab", { name: "marts.revenue" })).toBeVisible();
  // The statement reaches `reporting`, not the profile's `analytics`.
  await expect
    .poll(() => executed(page))
    .toEqual([`reporting|SELECT * FROM "marts"."revenue" LIMIT 500`]);
  // Nothing else on screen would say which database this tab is in, and the
  // relation's statement names it there, so it is not offered to change.
  const database = page.getByLabel("Query database");
  await expect(database).toHaveText(/reporting/);
  await expect(database).toBeDisabled();
});
