import { chooseConnection } from "./chooseConnection";
import type { Engine } from "../../src/ipc/generated/Engine";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

const base = {
  ...nativeProfileDefaults,
  engine: "postgresql" as const,
  port: 5432,
  username: "analyst",
  tlsMode: "disable" as const,
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  folder: "",
  hasPassword: true,
};
const warehouse = {
  ...base,
  id: "profile-1",
  name: "Warehouse",
  host: "db.example.test",
  database: "analytics",
  targetKey: "route-1",
};
const staging = {
  ...base,
  id: "profile-2",
  name: "Staging",
  host: "staging.example.test",
  database: "app",
  targetKey: "route-2",
};

async function native(
  page: Page,
  engine: Engine = "postgresql",
  host = warehouse.host,
) {
  await installNativeMock(
    page,
    (profiles) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const node = (nodeId: string, kind: MetadataKind, name: string) => ({
        primaryKey: false,
        id: nodeId,
        kind,
        name,
        detail: "",
        expandable: kind !== "column",
      });
      /** Each profile's server: its databases, and the tables in each. */
      const servers: Record<
        string,
        Record<string, Record<string, string[]>>
      > = {
        "profile-1": {
          analytics: { public: ["orders", "order_totals"] },
          reporting: { marts: ["revenue", "revenue_daily"], public: ["users"] },
        },
        "profile-2": { app: { public: ["users", "revenue_import"] } },
      };
      const listing = (profile: string, parent: string | null) => {
        const server = servers[profile] ?? {};
        if (profiles.find((p) => p.id === profile)?.engine === "clickhouse") {
          if (parent === null)
            return [node(id("d", "analytics"), "database", "analytics")];
          const [tag, database] = parent.split(unit);
          if (tag === "d")
            return [node(id("t", database!, "orders"), "table", "orders")];
          if (tag === "t")
            return [
              {
                ...node(id("c", database!, "orders", "id"), "column", "id"),
                detail: "UInt64",
                expandable: false,
              },
            ];
          return [];
        }
        if (parent === null)
          return Object.keys(server).map((name) =>
            node(id("d", name), "database", name),
          );
        const [tag, database, namespace, relation] = parent.split(unit);
        if (tag === "d")
          return Object.keys(server[database!] ?? {}).map((name) =>
            node(id("n", database!, name), "namespace", name),
          );
        if (tag === "n")
          return (server[database!]?.[namespace!] ?? []).map((name) =>
            node(
              id("t", database!, namespace!, name),
              name === "order_totals" ? "view" : "table",
              name,
            ),
          );
        if (tag === "t" && database === "reporting" && namespace && relation) {
          const names =
            relation === "users" ? ["id", "status"] : ["id", "user_id"];
          return names.map((name) => ({
            ...node(
              id("c", database, namespace, relation, name),
              "column",
              name,
            ),
            detail: name === "status" ? "status" : "bigint",
            expandable: false,
          }));
        }
        if (
          tag === "t" &&
          database === "analytics" &&
          namespace === "public" &&
          relation === "orders"
        )
          return [
            {
              ...node(
                id("c", database, namespace, relation, "id"),
                "column",
                "id",
              ),
              detail: "bigint",
              expandable: false,
              primaryKey: true,
            },
            {
              ...node(
                id("c", database, namespace, relation, "customer_id"),
                "column",
                "customer_id",
              ),
              detail: "bigint",
              expandable: false,
              primaryKey: false,
            },
          ];
        return [];
      };
      let clipboard = "";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            clipboard = value;
          },
        },
      });
      const state = {
        calls: [] as { command: string; [key: string]: unknown }[],
        profiles: [...profiles],
        pending: {} as Record<string, () => void>,
        denyRelation: false,
        composite: false,
        partialKey: false,
        holdMetadata: false,
        failDatabaseList: false,
        releaseMetadata: null as (() => void) | null,
        clipboard: () => clipboard,
      };
      Object.assign(window, {
        __nav: state,
        isTauri: true,
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
        },
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [...state.profiles],
            duplicate_connection: (args) => {
              const original = state.profiles.find(
                (profile) => profile.id === args.id,
              )!;
              const copy = {
                ...original,
                id: `${args.id}-copy`,
                name: `${original.name} copy`,
              };
              state.profiles.push(copy);
              return { profile: copy, warning: null };
            },
            delete_connection: (args) => {
              state.profiles = state.profiles.filter(
                (profile) => profile.id !== args.id,
              );
              return { warning: null };
            },
            metadata_search_path: () => ["public"],
            metadata_enum_labels: ({ nodeId, column }) =>
              nodeId === id("t", "reporting", "public", "users") &&
              column === "status"
                ? ["O'Brien"]
                : [],
            metadata_relation: ({ nodeId }) => {
              if (state.denyRelation) throw new Error("Metadata denied");
              const columns = state.composite ? ["user_id", "id"] : ["id"];
              return {
                view: false,
                rowKey: {
                  kind: "primary",
                  name: "orders_pkey",
                  columns: state.partialKey ? ["id"] : columns,
                },
                columns: [
                  {
                    name: "id",
                    dataType: "bigint",
                    notNull: true,
                    hasDefault: false,
                    generated: false,
                    identityAlways: false,
                  },
                  {
                    name: "user_id",
                    dataType: "integer",
                    notNull: false,
                    hasDefault: false,
                    generated: false,
                    identityAlways: false,
                  },
                ],
                keys: [{ name: "orders_pkey", kind: "primary", columns }],
                foreignKeys: [
                  {
                    name: "orders_user_fk",
                    columns: ["user_id"],
                    targetNamespace: "public",
                    targetRelation: "users",
                    targetColumns: ["id"],
                  },
                ],
                referencedBy:
                  nodeId === id("t", "reporting", "public", "users")
                    ? [
                        {
                          name: "orders_user_fk",
                          sourceNamespace: "marts",
                          sourceRelation: "revenue",
                          columns: ["user_id"],
                          targetColumns: ["id"],
                        },
                      ]
                    : [],
                indexes: [],
              };
            },
            metadata_children: async (args) => {
              if (state.failDatabaseList && args.parentId == null)
                throw new Error("Catalog temporarily unavailable");
              if (state.holdMetadata && args.parentId?.startsWith("n" + unit)) {
                await new Promise<void>((resolve) => {
                  state.releaseMetadata = resolve;
                });
              }
              return {
                nodes: listing(args.profileId, args.parentId ?? null),
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              };
            },
            metadata_search: (args) => {
              const server = servers[args.profileId] ?? {};
              const own = state.profiles.find(
                (profile) => profile.id === args.profileId,
              )?.database as string;
              const scope: string[] = args.databases?.length
                ? args.databases
                : [own];
              const term = String(args.term).toLowerCase();
              const hits = scope.flatMap((database) =>
                Object.entries(server[database] ?? {}).flatMap(
                  ([namespace, tables]) =>
                    tables
                      .filter((table) => table.includes(term))
                      .map((table) => ({
                        database,
                        namespace,
                        object: table,
                        column: null,
                        kind: "table" as const,
                        detail: "",
                        path: [
                          id("d", database),
                          id("n", database, namespace),
                          id("t", database, namespace, table),
                        ],
                      })),
                ),
              );
              return { failures: [], hits, truncated: false, scope };
            },
            metadata_ddl: () => {
              return "CREATE TABLE public.orders (\n    id bigint NOT NULL\n);";
            },
            cancel_query: (args) => {
              state.pending[args.tabId]?.();
            },
            execute_query: async (args) => {
              const sleeping = /sleep/i.test(args.sql);
              if (sleeping)
                await new Promise<void>(
                  (resolve) => (state.pending[args.tabId] = resolve),
                );
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: sleeping
                  ? ("cancelled" as const)
                  : ("completed" as const),
                elapsedMs: 1,
                rowsSeen: "0",
                message: sleeping ? "Query canceled." : "Done",
                session: {
                  currentDatabase: null,
                  searchPath: null,
                  profileId: args.profileId,
                  engine: "postgresql" as const,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState", "manualTransactions"],
                },
                result: {
                  tableNodeId: null,
                  resultId: String(args.queryId),
                  status: "completed" as const,
                  sets: /SELECT \* FROM/i.test(args.sql)
                    ? [
                        {
                          columns: [
                            {
                              name: "id",
                              nativeType: "int8",
                              nativeTypeId: null,
                              typeModifier: null,
                              nullable: false,
                              representation: "text" as const,
                            },
                          ],
                          rowCount: 0,
                          rowVersions: false,
                        },
                      ]
                    : [],
                  rowsRetained: 0,
                  retainedBytes: 0,
                  limitReason: null,
                },
                messages: [],
                messagesTruncated: false,
              };
            },
          },
          {
            plugins: {
              "plugin:event|listen": (args) => args.handler,
              "plugin:event|unlisten": () => {},
            },
            onInvoke: (command, args) => {
              if (command !== "query_safety")
                state.calls.push({ command, ...args });
            },
          },
        ),
      });
    },
    [{ ...warehouse, engine, host }, staging],
  );
  await page.goto("/");
}

const tree = (page: Page) =>
  page.getByRole("tree", { name: "Connections and objects" });
const connection = (page: Page, name: string) =>
  tree(page)
    .locator(".connection-node")
    .filter({
      has: page.locator("strong", { hasText: new RegExp(`^${name}$`) }),
    });
const calls = (page: Page, command: string) =>
  page.evaluate(
    (wanted) =>
      (window as any).__nav.calls.filter(
        (call: { command: string }) => call.command === wanted,
      ),
    command,
  );
const sqlTabs = (page: Page) =>
  page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab");
const activeTab = (page: Page) =>
  page
    .getByRole("tablist", { name: "SQL tabs" })
    .locator('[aria-selected="true"]');
const editor = (page: Page) => page.locator(".cm-content");

/** Click rows open in turn; a connection is found by its name alone. */
async function expand(page: Page, ...names: string[]) {
  for (const name of names)
    if (name === "Warehouse" || name === "Staging")
      await connection(page, name).click();
    else await tree(page).getByRole("treeitem", { name, exact: true }).click();
}

test("changed target favorites remain removable and never open", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "sonicdb:relation-favorites:v1",
      JSON.stringify([
        {
          profileId: "profile-1",
          targetKey: "old",
          engine: "postgresql",
          kind: "table",
          nodeId: ["t", "analytics", "public", "orders"].join(
            String.fromCharCode(31),
          ),
        },
      ]),
    ),
  );
  await native(page);
  await expand(page, "Warehouse", "analytics");
  await page.getByText("Favorites", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: /^Warehouse.*analytics.public.orders/ }),
  ).toBeDisabled();
  await page.keyboard.press("Meta+o");
  const dialog = page.getByRole("dialog", { name: "Go to table" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("listbox")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Remove favorite/ }).click();
  await expect(page.getByText("Favorites", { exact: true })).toHaveCount(0);
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Generate SQL requires both declared parts before opening a DELETE draft", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  const open = async () => {
    await tree(page)
      .getByRole("treeitem", { name: "revenue", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Generate SQL", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "DELETE by primary key" }).click();
  };
  await page.evaluate(() =>
    Object.assign((window as any).__nav, { composite: true, partialKey: true }),
  );
  await open();
  await expect(
    page.getByText(/Could not generate SQL.*complete primary key/),
  ).toBeVisible();
  await expect(sqlTabs(page)).toHaveCount(1);
  await page.evaluate(() => {
    (window as any).__nav.partialKey = false;
  });
  await open();
  await expect(editor(page)).toHaveText(
    'DELETE FROM "marts"."revenue" WHERE "user_id" = :key_user_id AND "id" = :key_id;',
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("production warnings are opt-in, persist locally and follow the connection", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  const warning = page.locator(".query-controls .prod-badge");
  await expect(warning).toHaveCount(0);
  await connection(page, "Warehouse").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as production" }).click();
  await expect(warning).toHaveText("PROD");
  await expect(activeTab(page).locator(".prod-badge")).toBeVisible();
  await expect(connection(page, "Staging").locator(".prod-badge")).toHaveCount(
    0,
  );
  await page.setViewportSize({ width: 900, height: 600 });
  await page.addInitScript(() =>
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ interfaceScale: 150 }),
    ),
  );
  await page.reload();
  const name = connection(page, "Warehouse").locator(
    ".connection-item-main strong",
  );
  await expect
    .poll(() => name.evaluate((el) => el.clientWidth))
    .toBeGreaterThan(40);
  await expect(
    connection(page, "Warehouse").locator(".prod-badge"),
  ).toBeVisible();
  await connection(page, "Warehouse").click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Remove production marker" })
    .click();
  await expect(
    connection(page, "Warehouse").locator(".prod-badge"),
  ).toHaveCount(0);
  await expect(warning).toHaveCount(0);
});
