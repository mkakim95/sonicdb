import { chooseConnection } from "./chooseConnection";
import { expect, test } from "@playwright/test";
import { installNativeMock, type NativeMockHandlers } from "./nativeMock";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";

const redshift: ConnectionProfile = {
  id: "warehouse",
  name: "Redshift warehouse",
  engine: "redshift",
  host: "warehouse.example.test",
  port: 5439,
  database: "analytics",
  username: "reporter",
  tlsMode: "verify-full",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: false,
  hasSshPassphrase: false,
  historyEnabled: true,
  readOnly: true,
  ssh: null,
  folder: "",
  databases: [],
  targetKey: "redshift-test",
};

test("Redshift requests EXPLAIN on demand and highlights redistribution", async ({
  page,
}) => {
  await installNativeMock(
    page,
    (profile) => {
      let queryId = "";
      let planCalls = 0;
      const session = {
        profileId: profile.id!,
        engine: "redshift" as const,
        activity: "idle" as const,
        transaction: "none" as const,
        affinity: "unknown" as const,
        connected: true,
        queryId: null,
        transactionStartedAt: null,
        capabilities: [],
        currentDatabase: "analytics",
        searchPath: ["public"],
      };
      const result = (id: string) => ({
        resultId: id,
        status: "completed" as const,
        sets: [{ columns: [], rowCount: 0, rowVersions: false }],
        rowsRetained: 0,
        retainedBytes: 0,
        limitReason: null,
        tableNodeId: null,
      });
      const handlers = {
        list_connections: () => [profile],
        query_safety: () => [],
        execute_query: (
          args: Parameters<NonNullable<NativeMockHandlers["execute_query"]>>[0],
        ) => {
          queryId = args.queryId;
          return {
            queryId,
            status: "completed" as const,
            elapsedMs: 1,
            rowsSeen: "0",
            message: "Query completed.",
            analysisAvailable: true,
            session,
            result: result(queryId),
            messages: [],
            messagesTruncated: false,
            committed: false,
          };
        },
        result_descriptor: () => result(queryId),
        session_snapshot: () => session,
        set_result_active: () => {},
        analyze_redshift_query: (args: { tabId: string; queryId: string }) => {
          if (!args.tabId || args.queryId !== queryId)
            throw new Error("Wrong analysis target");
          planCalls++;
          return [
            "XN Hash Join DS_BCAST_INNER (cost=1.00..10.00 rows=2 width=8)",
            "  Hash Cond: outer.id = inner.id",
            "  -> XN Seq Scan on orders (cost=0.00..1.00 rows=1 width=4)",
            "  -> XN Hash Join DS_DIST_ALL_INNER (cost=1.00..2.00 rows=1 width=8)",
            "       -> XN Seq Scan on items (cost=0.00..1.00 rows=1 width=4)",
          ];
        },
      };
      Object.assign(window, {
        isTauri: true,
        __redshiftPlanCalls: () => planCalls,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(handlers),
        },
      });
    },
    redshift,
  );
  await page.goto("/");
  await chooseConnection(page, "warehouse");
  await page.locator(".cm-content").fill("SELECT * FROM orders");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("tab", { name: "Analysis" }).click();
  const panel = page.getByRole("tabpanel", { name: "Redshift analysis" });
  await expect(panel).toBeVisible();
  const planCalls = () =>
    page.evaluate(() =>
      (
        window as unknown as {
          __redshiftPlanCalls(): number;
        }
      ).__redshiftPlanCalls(),
    );
  expect(await planCalls()).toBe(0);
  await panel.getByRole("button", { name: "Run EXPLAIN", exact: true }).click();
  await expect(panel.locator("mark")).toHaveText([
    "DS_BCAST_INNER",
    "DS_DIST_ALL_INNER",
  ]);
  await panel.getByRole("button", { name: "Graph", exact: true }).click();
  const graph = panel.getByRole("region", { name: "Execution plan graph" });
  const root = graph.getByRole("listitem").first();
  const join = root.getByRole("article").first();
  await expect(join).toContainText(/Estimated cost\s*1\.00–10\.00/);
  await expect(join).toContainText(/Estimated rows\s*2/);
  await expect(join).toContainText(/Estimated width\s*8 bytes/);
  await expect(join).toContainText("DS_BCAST_INNER");
  await expect(join).toContainText("Hash Cond: outer.id = inner.id");
  const nestedJoin = root
    .getByRole("listitem")
    .filter({ hasText: "DS_DIST_ALL_INNER" });
  await expect(nestedJoin).toHaveCount(1);
  await expect(
    nestedJoin.getByRole("article", { name: "XN Seq Scan on items" }),
  ).toBeVisible();
  await expect(graph.getByRole("article")).toHaveCount(4);
  await panel.getByRole("button", { name: "Text", exact: true }).click();
  await expect(panel.locator("mark")).toHaveCount(2);
  expect(await planCalls()).toBe(1);
});
