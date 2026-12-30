import { chooseConnection } from "./chooseConnection";
import type { Engine } from "../../src/ipc/generated/Engine";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

/**
 * Finding one's way round the workbench the way DataGrip does: every row's
 * actions in its right-click menu, ⌘O to a table in any open database, tabs
 * named for where they run and coloured for the server, ⌘E back to the last
 * tab, and ⌘. to stop a statement.
 */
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

test("schema tree shows object icons without changing row labels", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "analytics", "public");
  const item = (name: string) =>
    tree(page).getByRole("treeitem", { name, exact: true });

  await expect(
    item("analytics").locator('[data-tree-icon="database"]'),
  ).toBeVisible();
  await expect(
    item("public").locator('[data-tree-icon="namespace"]'),
  ).toBeVisible();
  await expect(
    item("orders").locator('[data-tree-icon="table"]'),
  ).toBeVisible();
  await expect(
    item("order_totals").locator('[data-tree-icon="view"]'),
  ).toBeVisible();

  await item("orders").locator(".explorer-twisty").click();
  await expect(
    tree(page)
      .getByRole("treeitem", { name: "Primary key id" })
      .locator('[data-tree-icon="primaryKey"]'),
  ).toBeVisible();
  await expect(
    tree(page)
      .getByRole("treeitem", { name: "customer_id" })
      .locator('[data-tree-icon="column"]'),
  ).toBeVisible();
});

test("a connection exposes its actions through one hover menu", async ({
  page,
}) => {
  await native(page);
  const row = connection(page, "Warehouse");
  await row.hover();
  // Nothing to hit by accident while the pointer passes over the row.
  await expect(
    page.getByRole("button", { name: /^(Edit|Delete|Refresh) Warehouse$/ }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Actions for Warehouse" }).click();
  const menu = page.getByRole("menu", { name: "Connection Warehouse" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    /New query console/,
    /Session monitor…/,
    /Refresh/,
    /Edit…/,
    /Duplicate/,
    /Move to folder/,
    /Color/,
    /Mark as production/,
    /Delete…/,
  ]);
  // Delete stands apart, after a separator, in the danger colour.
  await expect(menu.getByRole("separator")).toHaveCount(2);
  await expect(menu.getByRole("menuitem", { name: "Delete…" })).toHaveClass(
    /menu-danger/,
  );
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(row).toBeFocused();

  // The keyboard's menu key opens the same menu.
  await row.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(connection(page, "Warehouse copy")).toBeVisible();
  expect(await calls(page, "duplicate_connection")).toMatchObject([
    { id: "profile-1" },
  ]);

  // Deleting still asks first.
  await connection(page, "Warehouse copy").click({ button: "right" });
  await page
    .getByRole("menu", { name: "Connection Warehouse copy" })
    .getByRole("menuitem", { name: "Delete…" })
    .click();
  await expect(page.getByText("Delete Warehouse copy?")).toBeVisible();
  await page.getByRole("button", { name: "Delete profile" }).click();
  await expect(connection(page, "Warehouse copy")).toHaveCount(0);
  expect(await calls(page, "delete_connection")).toMatchObject([
    { id: "profile-1-copy" },
  ]);
});

test("a connection's color marks its tabs and the toolbar, and is remembered", async ({
  page,
}) => {
  await native(page);
  await connection(page, "Warehouse").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Connection Warehouse" });
  await menu.getByRole("menuitem", { name: "Color" }).click();
  const colors = page.getByRole("menu", { name: "Color" });
  await expect(
    colors.getByRole("menuitemradio", { name: "None" }),
  ).toHaveAttribute("aria-checked", "true");
  const red = colors.getByRole("menuitemradio", { name: "Red" });
  await expect(red.locator(".menu-swatch")).toHaveCSS(
    "background-color",
    "rgb(242, 118, 123)",
  );
  await red.click();

  // The row itself carries it, and the other connection's does not.
  await expect(connection(page, "Warehouse")).toHaveClass(/colored/);
  await expect(connection(page, "Staging")).not.toHaveClass(/colored/);
  await connection(page, "Warehouse").click();
  const child = page.locator(".colored-descendant > .explorer-node").first();
  await expect(child).toHaveCSS("box-shadow", /rgb\(242, 118, 123\).*2px/);
  await connection(page, "Warehouse").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(connection(page, "Warehouse copy")).toHaveClass(/colored/);
  await connection(page, "Warehouse").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "New query console" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("Warehouse — console");
  const tab = page.locator(".tab-item.active");
  await expect(tab).toHaveClass(/colored/);
  await expect(page.locator(".query-controls")).toHaveClass(/colored/);
  // A tab on another connection is not coloured.
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await expect(page.locator(".tab-item.active")).not.toHaveClass(/colored/);
  await expect(page.locator(".query-controls")).not.toHaveClass(/colored/);

  await page.reload();
  await expect(page.locator(".tab-item.colored")).toHaveCount(1);
  await connection(page, "Warehouse").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Color" }).click();
  await expect(
    colors.getByRole("menuitemradio", { name: "Red" }),
  ).toHaveAttribute("aria-checked", "true");
  await colors.getByRole("menuitemradio", { name: "None" }).click();
  await expect(page.locator(".tab-item.colored")).toHaveCount(0);
});

test("a table's menu opens its data, writes SELECT *, shows its DDL and copies its name", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  const revenue = tree(page).getByRole("treeitem", {
    name: "revenue",
    exact: true,
  });
  const menu = page.getByRole("menu", { name: "table revenue" });
  await revenue.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Open data/,
    /SELECT \* in console/,
    /Generate SQL/,
    /Show DDL/,
    /ER Diagram/,
    /Copy name/,
    /Insert into editor/,
    /Copy qualified name/,
    /Add to favorites/,
  ]);

  await menu.getByRole("menuitem", { name: "SELECT * in console" }).click();
  // A console in the table's own database, named for it, holding the query.
  await expect(activeTab(page)).toHaveAccessibleName("revenue");
  await expect(activeTab(page).locator(".tab-context")).toHaveText(
    "Warehouse · reporting",
  );
  await expect(editor(page)).toHaveText('SELECT * FROM "marts"."revenue";');
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  expect(await calls(page, "execute_query")).toEqual([]);

  await revenue.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Show DDL" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("revenue DDL");
  await expect(editor(page)).toContainText("CREATE TABLE public.orders");
  expect(await calls(page, "metadata_ddl")).toMatchObject([
    {
      profileId: "profile-1",
      nodeId: ["t", "reporting", "marts", "revenue"].join(
        String.fromCharCode(0x1f),
      ),
    },
  ]);

  await revenue.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  expect(await page.evaluate(() => (window as any).__nav.clipboard())).toBe(
    "revenue",
  );

  await revenue.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Open data" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("marts.revenue");
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
});

test("⌘O goes to a table in any database open in the tree", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "analytics", "Staging");
  await page.keyboard.press("Meta+o");
  const dialog = page.getByRole("dialog", { name: "Go to table" });
  const input = dialog.getByRole("combobox", { name: "Table name" });
  await expect(input).toBeFocused();
  // It says where it looks: the databases open under each connection.
  await expect(dialog.locator(".goto-note").first()).toHaveText(
    "Searching Warehouse: analytics, reporting · Staging: app",
  );
  await input.fill("r");
  await expect(dialog.getByRole("status")).toHaveText(
    "Type at least 2 characters to search.",
  );
  await input.fill("revenue");
  await expect(dialog.getByText("Searching…", { exact: true })).toBeVisible();
  const options = dialog
    .getByRole("listbox", { name: "Tables" })
    .getByRole("option");
  await expect(options).toHaveCount(3);
  // The exact name first, then the longer ones, each saying where it is.
  await expect(options.nth(0)).toContainText("revenue");
  await expect(options.nth(0)).toContainText("reporting.marts");
  await expect(options.nth(0)).toContainText("Warehouse");
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
  expect(
    (await calls(page, "metadata_search")).filter(
      (call: { objectsOnly?: boolean }) => call.objectsOnly,
    ),
  ).toMatchObject([
    { profileId: "profile-1", databases: ["analytics", "reporting"] },
    // Nothing open under Staging: its own database is searched.
    { profileId: "profile-2", databases: [] },
  ]);

  await input.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowUp");
  await input.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(activeTab(page)).toHaveAccessibleName("marts.revenue");
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({ database: "reporting", profileId: "profile-1" });

  // The sidebar's own search covers the open databases too.
  await page.getByRole("searchbox", { name: "Search objects" }).fill("rev");
  await expect
    .poll(async () => (await calls(page, "metadata_search")).at(-1))
    .toMatchObject({
      profileId: "profile-1",
      term: "rev",
      databases: ["analytics", "reporting"],
      objectsOnly: false,
    });
  await expect(
    page.getByRole("status").filter({ hasText: "Search covers" }),
  ).toContainText("Search covers analytics, reporting.");
});

test("Go to table starts on the active connection with the sidebar hidden", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await page.getByRole("button", { name: "Query database" }).click();
  await page.getByRole("menuitem", { name: "reporting" }).click();
  await page.keyboard.press("Shift+Meta+b");
  const sidebar = page.getByRole("complementary", {
    name: "Connections",
  });
  await expect(sidebar).toBeHidden();
  await page.keyboard.press("Meta+o");
  const dialog = page.getByRole("dialog", { name: "Go to table" });
  const input = dialog.getByRole("combobox", { name: "Table name" });
  await expect(input).toBeFocused();
  await input.fill("revenue");
  await expect(
    dialog.getByRole("option", { name: /revenue.*Warehouse/ }).first(),
  ).toBeVisible();
  await dialog
    .getByRole("combobox", { name: "Connection", exact: true })
    .selectOption("profile-2");
  await expect(
    dialog.getByRole("option", { name: /revenue_import.*Staging/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+Meta+f");
  await expect(
    sidebar.getByRole("searchbox", { name: "Search objects" }),
  ).toBeFocused();
});

test("explorer actions insert and copy quoted table and column names", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "analytics", "public");
  const orders = tree(page).getByRole("treeitem", { name: /^orders$/ });
  await orders.locator(".explorer-twisty").click();
  await orders.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Insert into editor" }).click();
  await expect(editor(page)).toHaveText('"public"."orders"');
  await expect(editor(page)).toBeFocused();
  const column = tree(page).getByRole("treeitem", { name: /customer_id/ });
  await column.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy qualified name" }).click();
  expect(await page.evaluate(() => (window as any).__nav.clipboard())).toBe(
    '"public"."orders"."customer_id"',
  );
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await column.dispatchEvent("dragstart", { dataTransfer: transfer });
  expect(await transfer.evaluate((data) => data.getData("text/plain"))).toBe(
    '"public"."orders"."customer_id"',
  );
  await editor(page).fill("");
  const content = (await editor(page).boundingBox())!;
  await editor(page).dispatchEvent("drop", {
    dataTransfer: transfer,
    clientX: content.x + 6,
    clientY: content.y + 7,
  });
  await expect(editor(page)).toHaveText('"public"."orders"."customer_id"');
});

test("connection and database menus filter choices and retry database listing", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "Query connection" }).click();
  const connections = page.getByRole("menu", { name: "Query connections" });
  await connections
    .getByRole("searchbox", { name: "Search connections" })
    .fill("ware");
  await expect(
    connections.getByRole("menuitemradio", { name: /Staging/ }),
  ).toHaveCount(0);
  await connections.getByRole("menuitemradio", { name: /Warehouse/ }).click();
  await expect(
    page.getByRole("button", {
      name: "Query connection: Warehouse",
      exact: true,
    }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__nav.failDatabaseList = true;
  });
  await page.getByRole("button", { name: "Query database" }).click();
  const databaseMenu = page.getByRole("menu", { name: "Databases" });
  await expect(databaseMenu.getByRole("alert")).toContainText(
    "Catalog temporarily unavailable",
  );
  await page.evaluate(() => {
    (window as any).__nav.failDatabaseList = false;
  });
  await databaseMenu.getByRole("button", { name: "Retry" }).click();
  await databaseMenu
    .getByRole("searchbox", { name: "Search databases" })
    .fill("report");
  await expect(
    databaseMenu.getByRole("menuitem", { name: "analytics" }),
  ).toHaveCount(0);
  await databaseMenu.getByRole("menuitem", { name: "reporting" }).click();
  await expect(
    page.getByRole("button", { name: "Query database" }),
  ).toHaveAccessibleName("Query database: reporting");
});

test("a long hostname leaves the connection status visible inside the explorer row", async ({
  page,
}) => {
  await native(
    page,
    "postgresql",
    "this-is-a-long-database-host.really-long-region.rds.amazonaws.com",
  );
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT 1;");
  await page.keyboard.press("Meta+Enter");
  const row = connection(page, "Warehouse");
  const status = row.getByText("Connected", { exact: true });
  await expect(status).toBeVisible();
  const rowBox = (await row.boundingBox())!;
  const statusBox = (await status.boundingBox())!;
  expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(
    rowBox.x + rowBox.width,
  );
});

test("a tab is named for where it runs until it is renamed", async ({
  page,
}) => {
  await native(page);
  await expect(activeTab(page)).toHaveAccessibleName("Query 1");
  await chooseConnection(page, "profile-1");
  await expect(activeTab(page)).toHaveAccessibleName("Warehouse — console");
  await expect(activeTab(page).locator(".tab-context")).toHaveText("analytics");
  await page.getByRole("button", { name: "Query database" }).click();
  await page
    .getByRole("menu", { name: "Databases" })
    .getByRole("menuitem", { name: "reporting" })
    .click();
  await expect(activeTab(page)).toHaveAccessibleName("reporting — console");
  await expect(activeTab(page).locator(".tab-context")).toHaveText("Warehouse");

  // A second console on the same database is numbered, not a twin. Picking
  // the connection for the tab has already opened it in the tree.
  await tree(page)
    .getByRole("treeitem", { name: "reporting", exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "Database reporting" })
    .getByRole("menuitem", { name: "New query console" })
    .click();
  await expect(activeTab(page)).toHaveAccessibleName("reporting — console 2");

  // Double-click names it; Escape leaves it as it was.
  await activeTab(page).dblclick();
  const name = page.getByRole("textbox", { name: "Tab name" });
  await expect(name).toBeFocused();
  await name.fill("never mind");
  await name.press("Escape");
  await expect(activeTab(page)).toHaveAccessibleName("reporting — console 2");
  await activeTab(page).dblclick();
  await name.fill("month-end checks");
  await name.press("Enter");
  await expect(activeTab(page)).toHaveAccessibleName("month-end checks");
  await expect(editor(page)).toBeFocused();
  // A name the user gave stays put, across a restart too.
  await page.reload();
  await expect(sqlTabs(page).locator(".tab-title")).toHaveText([
    /reporting — console$/,
    /month-end checks/,
  ]);
  // Clearing it hands the tab back to its connection.
  await sqlTabs(page).nth(1).dblclick();
  await name.fill("");
  await name.press("Enter");
  await expect(sqlTabs(page).nth(1)).toHaveAccessibleName(
    "reporting — console 2",
  );
});

test("⌘E goes back to the tab that was in front before", async ({ page }) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await chooseConnection(page, "profile-2");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("Query 3");

  await page.keyboard.press("Meta+e");
  const dialog = page.getByRole("dialog", { name: "Recent tabs" });
  const options = dialog.getByRole("option");
  await expect(options).toHaveText([
    /Query 3/,
    /Staging — console/,
    /Warehouse — console/,
  ]);
  // The one before this is already chosen, so ⌘E, Enter goes straight back.
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toHaveAccessibleName("Staging — console");

  await page.keyboard.press("Meta+e");
  await dialog.getByRole("combobox").fill("wareh");
  await expect(options).toHaveText([/Warehouse — console/]);
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toHaveAccessibleName("Warehouse — console");
});

test("⌘. cancels the statement the tab is running", async ({ page }) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT pg_sleep(60)");
  await editor(page).press("Meta+Enter");
  await expect(
    page.getByRole("button", { name: "Cancel query" }),
  ).toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleDescription(/Running query/);
  await expect(page.getByRole("button", { name: "Cancel query" })).toHaveText(
    "■ Stop",
  );
  await editor(page).press("Meta+.");
  await expect(page.locator(".output-status")).toContainText("Canceled");
  expect(await calls(page, "cancel_query")).toHaveLength(1);
});

test("SQL quick documentation shows keys without executing SQL and reveals the table", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM public.orders");
  await editor(page).press("Alt+Space");
  const docs = page.getByRole("dialog", { name: "Quick documentation" });
  await expect(docs).toBeVisible();
  await expect(docs).toContainText("public.orders");
  await expect(docs).toContainText("bigint");
  await expect(docs).toContainText("PK");
  await expect(docs).toContainText("public.users");
  expect(await calls(page, "execute_query")).toEqual([]);
  await docs.getByRole("button", { name: "Show in Connections" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "orders", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(docs).toBeHidden();
});

test("Cmd+B opens table data from SQL using its connection and database", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM orders");
  if (process.platform === "darwin") {
    const cursor = page.locator(".status-cursor");
    await expect(cursor).toHaveText("Ln 1, Col 21");
    await editor(page).press("Control+b");
    await expect(cursor).toHaveText("Ln 1, Col 20");
    await expect(activeTab(page)).toHaveAccessibleName("orders");
    expect(await calls(page, "execute_query")).toEqual([]);
  }
  await editor(page).press("Meta+b");
  await expect(activeTab(page)).toHaveAccessibleName("public.orders");
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({
      profileId: "profile-1",
      sql: expect.stringContaining('"public"."orders"'),
    });
});

test("SQL documentation closes on editing and the context menu opens it", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM orders");
  await editor(page).press("Alt+Space");
  const docs = page.getByRole("dialog", { name: "Quick documentation" });
  await expect(docs).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(docs).toBeHidden();
  await editor(page).press("Shift+F10");
  await page.getByRole("menuitem", { name: "Quick documentation" }).click();
  await expect(docs).toBeVisible();
  await editor(page).press("ArrowLeft");
  await expect(docs).toBeHidden();
});

test("navigation ignores a catalog response after switching consoles", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM orders");
  await page.evaluate(() => {
    (window as any).__nav.holdMetadata = true;
  });
  await editor(page).press("Meta+b");
  await expect
    .poll(() => page.evaluate(() => !!(window as any).__nav.releaseMetadata))
    .toBe(true);
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page.evaluate(() => {
    (window as any).__nav.releaseMetadata();
  });
  await expect(
    page.getByRole("dialog", { name: "Quick documentation" }),
  ).toBeHidden();
  await expect(activeTab(page)).toHaveAccessibleName("Query 2");
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("SQL navigation uses the console database and offers a retry after an unresolved name", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await page.getByRole("button", { name: "Query database" }).click();
  await page
    .getByRole("menu", { name: "Databases" })
    .getByRole("menuitem", { name: "reporting" })
    .click();
  await editor(page).fill("SELECT * FROM marts.missing");
  await editor(page).press("Meta+b");
  await expect(
    page.getByRole("dialog", { name: "Quick documentation" }),
  ).toContainText("could not be resolved");
  expect(await calls(page, "execute_query")).toEqual([]);
  await editor(page).fill("SELECT * FROM marts.revenue");
  await editor(page).press("Meta+b");
  await expect(activeTab(page)).toHaveAccessibleName("marts.revenue");
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({ database: "reporting", profileId: "profile-1" });
});

test("ClickHouse SQL documentation reads columns and opens the qualified table", async ({
  page,
}) => {
  await native(page, "clickhouse");
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM analytics.orders");
  await editor(page).press("Alt+Space");
  const docs = page.getByRole("dialog", { name: "Quick documentation" });
  await expect(docs).toContainText("UInt64");
  expect(await calls(page, "metadata_relation")).toEqual([]);
  expect(await calls(page, "execute_query")).toEqual([]);
  await docs.getByRole("button", { name: "Open data" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("analytics.orders");
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({ sql: expect.stringContaining("`analytics`.`orders`") });
});

for (const scale of [100, 150]) {
  test(`SQL table actions open at the pointer or caret at ${scale}% scale`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.addInitScript(
      (scale) =>
        localStorage.setItem(
          "sonicdb.preferences",
          JSON.stringify({ interfaceScale: scale }),
        ),
      scale,
    );
    await native(page);
    await chooseConnection(page, "profile-1");
    await editor(page).fill("SELECT * FROM orders");
    // Match the fixed-position containing block created by container-type in macOS 15 WebKit.
    await page.addStyleTag({
      content: ".query-workspace { contain: layout; }",
    });
    const word = await editor(page)
      .locator(".cm-line")
      .evaluate((line) => {
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const i = node.textContent!.indexOf("orders");
          if (i < 0) continue;
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 6);
          const { left, right, top, bottom } = range.getBoundingClientRect();
          return { left, right, top, bottom };
        }
        throw new Error("Table name not rendered");
      });
    const point = {
      x: Math.round((word.left + word.right) / 2),
      y: Math.round((word.top + word.bottom) / 2),
    };
    const menu = page.getByRole("menu", { name: "SQL table" });
    await page.mouse.click(point.x, point.y, { button: "right" });
    await expect(menu).toBeVisible();
    const mouseBox = (await menu.boundingBox())!;
    expect(Math.abs(mouseBox.x - point.x)).toBeLessThan(3);
    expect(Math.abs(mouseBox.y - point.y)).toBeLessThan(3);
    await page.keyboard.press("Escape");
    await editor(page).press("End");
    await editor(page).press("Shift+F10");
    await expect(menu).toBeVisible();
    const keyboardBox = (await menu.boundingBox())!;
    expect(Math.abs(keyboardBox.x - word.right)).toBeLessThan(3);
    expect(Math.abs(keyboardBox.y - word.bottom)).toBeLessThan(5);
    await menu.getByRole("menuitem", { name: "Quick documentation" }).click();
    const docs = page.getByRole("dialog", { name: "Quick documentation" });
    await expect(docs).toContainText("bigint");
    const docBox = (await docs.boundingBox())!;
    expect(Math.abs(docBox.x - word.left)).toBeLessThan(3);
    expect(docBox.y - word.bottom).toBeGreaterThanOrEqual(0);
    expect(docBox.y - word.bottom).toBeLessThan(15);
    await page.keyboard.press("Escape");
    await page.addStyleTag({ content: ".cm-line { text-align: right; }" });
    await editor(page).press("End");
    await editor(page).press("Shift+F10");
    await expect(menu).toBeVisible();
    const edgeBox = (await menu.boundingBox())!;
    expect(Math.abs(edgeBox.x + edgeBox.width - (1600 - 4))).toBeLessThan(3);
  });
}

test("right-click preserves selected SQL for the native copy menu", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM orders");
  await editor(page).press("Meta+a");
  const selected = await page.evaluate(() => window.getSelection()?.toString());
  expect(selected).toBe("SELECT * FROM orders");
  await editor(page).click({ button: "right", position: { x: 20, y: 8 } });
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    selected,
  );
  await expect(page.getByRole("menu", { name: "SQL table" })).toBeHidden();
});

test("Escape from the SQL table menu returns keyboard focus to the editor", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill("SELECT * FROM orders");
  await editor(page).press("Shift+F10");
  await expect(page.getByRole("menu", { name: "SQL table" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor(page)).toBeFocused();
});

test("window titles follow the selected connection without updating on each edit", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  const title = "Warehouse — console — Warehouse — SonicDB";
  await expect(page).toHaveTitle(title);
  await expect
    .poll(
      async () => (await calls(page, "plugin:window|set_title")).at(-1)?.value,
    )
    .toBe(title);
  const count = (await calls(page, "plugin:window|set_title")).length;
  await editor(page).fill("select 1");
  expect((await calls(page, "plugin:window|set_title")).length).toBe(count);
  await editor(page).press("Meta+Shift+b");
  await expect(tree(page)).toBeHidden();
  await editor(page).press("Meta+Shift+b");
  await expect(tree(page)).toBeVisible();
  await editor(page).press("Meta+,");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("favorites open in their own database", async ({ page }) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  await tree(page)
    .getByRole("treeitem", { name: "revenue", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  const before = await calls(page, "metadata_search");
  await page.keyboard.press("Meta+o");
  const dialog = page.getByRole("dialog", { name: "Go to table" });
  await expect(
    dialog.getByRole("listbox").getByRole("option").first(),
  ).toContainText("revenue");
  expect(await calls(page, "metadata_search")).toEqual(before);
  expect(await calls(page, "execute_query")).toEqual([]);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({ profileId: "profile-1", database: "reporting" });

  await page.getByRole("button", { name: "New SQL tab" }).click();
  await tree(page)
    .getByRole("treeitem", { name: "revenue_daily", exact: true })
    .dblclick();
  await expect(page.getByText("Recent tables", { exact: true })).toBeVisible();
  await page.keyboard.press("Meta+o");
  await expect(
    dialog.getByRole("listbox").getByRole("option").nth(1),
  ).toContainText("revenue_daily");
  await page.keyboard.press("ArrowDown");
  await expect(
    dialog.getByRole("listbox").getByRole("option").nth(1),
  ).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.getByText("Favorites", { exact: true }).click();
  await page
    .getByRole("button", { name: /^Warehouse.*reporting.marts.revenue/ })
    .click();
  await expect
    .poll(async () => (await calls(page, "execute_query")).at(-1))
    .toMatchObject({ database: "reporting" });
});

test("independent console keeps reporting database", async ({ page }) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  await tree(page)
    .getByRole("treeitem", { name: "revenue", exact: true })
    .dblclick();
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
  await page.getByRole("button", { name: /^Query connection:/ }).click();
  await page
    .getByRole("menuitem", { name: "New console on current connection" })
    .click();
  await expect(editor(page)).toBeFocused();
  await expect(editor(page).locator(".cm-placeholder")).toBeVisible();
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  expect(await calls(page, "execute_query")).toHaveLength(1);

  await page.keyboard.press("Meta+k");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await search.fill("New console on current connection");
  await search.press("Enter");
  await expect(sqlTabs(page)).toHaveCount(4);
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  await page.keyboard.press("Meta+t");
  await expect(
    page.getByRole("button", { name: "Query connection: Select connection" }),
  ).toBeVisible();
  expect(await calls(page, "execute_query")).toHaveLength(1);
});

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

test("Generate SQL opens a draft on reporting", async ({ page }) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  const revenue = tree(page).getByRole("treeitem", {
    name: "revenue",
    exact: true,
  });
  await revenue.dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("marts.revenue");
  const previous = await calls(page, "execute_query");
  await revenue.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Generate SQL", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "SELECT with columns" }).click();
  await expect(editor(page)).toContainText('FROM "marts"."revenue"');
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  expect(await calls(page, "execute_query")).toEqual(previous);
  await expect(editor(page)).toBeFocused();
});

test("Generate SQL waits for explicit Run before prompting for parameters", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  await tree(page)
    .getByRole("treeitem", { name: "revenue", exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Generate SQL", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "UPDATE by primary key" }).click();
  await expect(editor(page)).toContainText(
    'UPDATE "marts"."revenue" SET "user_id" = :set_user_id WHERE "id" = :key_id;',
  );
  expect(await calls(page, "execute_query")).toEqual([]);
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Query parameters" }),
  ).toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Generate SQL refuses writes when metadata is denied", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  await page.evaluate(() => {
    (window as any).__nav.denyRelation = true;
  });
  await tree(page)
    .getByRole("treeitem", { name: "revenue", exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Generate SQL", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "INSERT", exact: true }).click();
  await expect(
    page.getByText(/Could not generate SQL.*Metadata denied/),
  ).toBeVisible();
  await expect(sqlTabs(page)).toHaveCount(1);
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

test("Generate SQL previews a direct join in reporting and cancels by keyboard", async ({
  page,
}) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  async function open() {
    await tree(page)
      .getByRole("treeitem", { name: "revenue", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Generate SQL", exact: true })
      .click();
    await page.getByRole("menuitem", { name: /JOIN related tables/ }).click();
  }
  await open();
  const dialog = page.getByRole("dialog", { name: "Generate JOIN" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(sqlTabs(page)).toHaveCount(1);
  await open();
  await dialog.getByRole("checkbox", { name: /orders_user_fk/ }).check();
  await expect(
    dialog.getByRole("textbox", { name: "SQL preview" }),
  ).toHaveValue(/r.user_id = u.id/);
  await dialog.getByRole("button", { name: "Open in SQL console" }).click();
  await expect(editor(page)).toContainText(
    'INNER JOIN "public"."users" AS u ON r.user_id = u.id',
  );
  await expect(page.getByLabel("Query database")).toHaveText(/reporting/);
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("SQL productivity authoring stays local until Run", async ({ page }) => {
  await native(page);
  await expand(page, "Warehouse", "reporting", "marts");
  await tree(page)
    .getByRole("treeitem", { name: "revenue", exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Generate SQL", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "SELECT with columns" }).click();
  const input = editor(page);
  const generated = 'SELECT "id", "user_id" FROM "marts"."revenue";';
  await expect(input).toHaveText(generated);
  // Qualify id before adding a second table with an id column.
  await input.press("Home");
  for (let i = 0; i < 7; i++) await input.press("ArrowRight");
  await page.keyboard.insertText("r.");
  await input.press("End");
  await input.press("Backspace");
  await page.keyboard.insertText(" r JOIN public.users u ON ");
  const accept = async (text: string) => {
    await input.press("Control+Space");
    await page
      .getByRole("listbox")
      .getByRole("option")
      .filter({ hasText: text })
      .click();
  };
  await accept("orders_user_fk");
  await expect(input).toContainText("r.user_id = u.id");
  await page.keyboard.insertText(" WHERE u.status = ");
  await accept("O'Brien");
  const sql = `SELECT r."id", "user_id" FROM "marts"."revenue" r JOIN public.users u ON r.user_id = u.id WHERE u.status = E'O''Brien'`;
  await expect(input).toHaveText(sql);
  await sqlTabs(page).first().click();
  await expect(input).not.toHaveText(sql);
  await sqlTabs(page).last().click();
  await expect(input).toHaveText(sql);
  expect(await calls(page, "execute_query")).toEqual([]);
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect
    .poll(() => calls(page, "execute_query"))
    .toMatchObject([
      { profileId: "profile-1", database: "reporting", sql: sql + "\n" },
    ]);
});

test("console titles follow relations and recent tabs search SQL behind manual names", async ({
  page,
}) => {
  await native(page);
  await chooseConnection(page, "profile-1");
  await editor(page).fill(
    'SELECT \'FROM ignored\' FROM "public"."orders" WHERE customer_id = 18',
  );
  await expect(activeTab(page)).toHaveAccessibleName("orders");
  await expect(activeTab(page).locator(".tab-context")).toHaveText(
    "Warehouse · analytics",
  );
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await editor(page).fill("SELECT * FROM orders");
  await expect(activeTab(page)).toHaveAccessibleName("orders 2");
  await activeTab(page).dblclick();
  const rename = page.getByRole("textbox", { name: "Tab name" });
  await rename.fill("Review");
  await rename.press("Enter");
  await editor(page).fill("SELECT amount FROM invoices");
  await expect(activeTab(page)).toHaveAccessibleName("Review");
  await sqlTabs(page).first().click();
  await page.keyboard.press("Meta+e");
  const filter = page.getByRole("combobox", { name: "Filter tabs" });
  await filter.fill("AMOUNT FROM INVOICES");
  await expect(
    page.getByRole("dialog", { name: "Recent tabs" }).getByRole("option"),
  ).toHaveText([/Review.*No connection/]);
  await filter.press("Enter");
  await expect(activeTab(page)).toHaveAccessibleName("Review");
  await expect(editor(page)).toHaveText("SELECT amount FROM invoices");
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
