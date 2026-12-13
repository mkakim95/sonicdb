import { chooseConnection } from "./chooseConnection";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";

/** U+001F, the node-id separator the backend encodes. */
const UNIT = String.fromCharCode(0x1f);
/** The profile's own database, and the schema level inside it. */
const ANALYTICS = `d${UNIT}analytics`;
const PUBLIC = `n${UNIT}analytics${UNIT}public`;
const ORDERS = `t${UNIT}analytics${UNIT}public${UNIT}orders`;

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
        calls: [] as { parentId: string | null; refresh: boolean }[],
        queries: [] as string[],
        definitions: [] as string[],
        diagramExports: [] as { format: string; contents: number[] }[],
        copied: "",
        refreshes: 0,
        failNode: "",
        truncated: false,
        extraTable: false,
        dropFk: false,
        callbacks: {} as Record<number, (event: unknown) => void>,
        listeners: {} as Record<string, number>,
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
        // The root is the server's databases; only the one the profile names is
        // where queries run, and the other is there to be browsed.
        if (parentId === null) {
          const chosen: string[] =
            (only as { databases?: string[] }).databases ?? [];
          return reply(
            [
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
              // Chosen databases narrow the listing itself, as they do on the
              // server: an empty choice is every one of them.
            ].filter((node) => !chosen.length || chosen.includes(node.name)),
          );
        }
        if (parentId === `d${unit}analytics`)
          return reply([
            {
              primaryKey: false,
              id: `n${unit}analytics${unit}public`,
              kind: "namespace" as const,
              name: "public",
              detail: "",
              expandable: true,
            },
            {
              primaryKey: false,
              id: `n${unit}analytics${unit}sales`,
              kind: "namespace" as const,
              name: "sales",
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
        if (parentId === `n${unit}analytics${unit}public`)
          return reply(
            [
              {
                primaryKey: false,
                id: `t${unit}analytics${unit}public${unit}orders`,
                kind: "table" as const,
                name: "orders",
                detail: "",
                expandable: true,
              },
              ...(state.extraTable
                ? [
                    {
                      primaryKey: false,
                      id: `t${unit}analytics${unit}public${unit}shipments`,
                      kind: "table" as const,
                      name: "shipments",
                      detail: "",
                      expandable: true,
                    },
                  ]
                : []),
            ],
            state.truncated,
          );
        if (parentId === `t${unit}analytics${unit}public${unit}orders`)
          return reply([
            {
              primaryKey: false,
              id: `c${unit}analytics${unit}public${unit}orders${unit}id`,
              kind: "column" as const,
              name: "id",
              detail: "int4",
              expandable: false,
            },
          ]);
        return reply([]);
      };
      Object.assign(window, {
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          transformCallback: (callback: (event: unknown) => void) => {
            const id = Object.keys(state.callbacks).length + 1;
            state.callbacks[id] = callback;
            return id;
          },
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
              close_session: () => {
                state.callbacks[state.listeners["metadata-disconnected"]]?.({
                  payload: only.id,
                });
              },
              save_connection: (args) => {
                Object.assign(only, args.draft);
                state.extraTable = true;
                return { profile: { ...only }, warning: null };
              },
              metadata_children: (args) => {
                const parentId = args.parentId ?? null;
                state.calls.push({ parentId, refresh: !!args.refresh });
                if (state.failNode && parentId === state.failNode)
                  throw "Could not reach db.example.test.";
                return listing(parentId);
              },
              metadata_relation: ({ nodeId }) => {
                const orders = nodeId.endsWith(`${unit}orders`);
                return {
                  view: false,
                  columns: (orders
                    ? ["tenant_id", "id", "customer_id"]
                    : nodeId.endsWith(`${unit}line_items`)
                      ? ["tenant_id", "id", "order_id"]
                      : ["tenant_id", "id"]
                  ).map((name) => ({
                    name,
                    dataType: "integer",
                    notNull: true,
                    hasDefault: false,
                    generated: false,
                    identityAlways: false,
                  })),
                  rowKey: null,
                  keys: [
                    {
                      name: `${nodeId.split(unit).at(-1)}_pk`,
                      kind: "primary",
                      columns: ["tenant_id", "id"],
                    },
                  ],
                  foreignKeys:
                    orders && !state.dropFk
                      ? [
                          {
                            name: "orders_customer_fk",
                            columns: ["tenant_id", "customer_id"],
                            targetNamespace: "sales",
                            targetRelation: "customers",
                            targetColumns: ["tenant_id", "id"],
                          },
                        ]
                      : [],
                  referencedBy: orders
                    ? [
                        {
                          name: "line_items_order_fk",
                          sourceNamespace: "sales",
                          sourceRelation: "line_items",
                          columns: ["tenant_id", "order_id"],
                          targetColumns: ["tenant_id", "id"],
                        },
                      ]
                    : [],
                  indexes: [],
                };
              },
              export_er_diagram: ({ format, contents }) => {
                state.diagramExports.push({ format, contents });
                return "saved";
              },
              metadata_search: (args) => {
                const term = String(args.term ?? "");
                if (state.truncated && term === "shipments")
                  return {
                    failures: [],
                    hits: [
                      {
                        database: "analytics",
                        namespace: "public",
                        object: "shipments",
                        column: null,
                        detail: "",
                        kind: "table" as const,
                        path: [
                          `d${unit}analytics`,
                          `n${unit}analytics${unit}public`,
                          `t${unit}analytics${unit}public${unit}shipments`,
                        ],
                      },
                    ],
                    truncated: false,
                    scope: ["analytics"],
                  };
                return {
                  failures: [],
                  hits: "orders".includes(term)
                    ? [
                        {
                          database: "analytics",
                          namespace: "public",
                          object: "orders",
                          column: "id",
                          detail: "",
                          kind: "column" as const,
                          path: [
                            `d${unit}analytics`,
                            `n${unit}analytics${unit}public`,
                            `t${unit}analytics${unit}public${unit}orders`,
                            `c${unit}analytics${unit}public${unit}orders${unit}id`,
                          ],
                        },
                      ]
                    : [],
                  truncated: false,
                  // One database's catalog: the other one in the tree was not read.
                  scope: ["analytics"],
                };
              },
              metadata_ddl: ({ nodeId }) => {
                state.definitions.push(nodeId);
                return "CREATE TABLE public.shipments (id bigint);";
              },
              metadata_refresh: () => {
                state.refreshes++;
              },
            },
            {
              plugins: {
                "plugin:event|listen": (args) => {
                  state.listeners[String(args.event)] = Number(args.handler);
                  return args.handler;
                },
              },
            },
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
const calls = (page: Page) =>
  page.evaluate(() => (window as any).__metadataTest.calls);
const executed = (page: Page) =>
  page.evaluate(() => (window as any).__metadataTest.queries as string[]);
/** Open the database a profile connects to; its schemas are one level in. */
const openDatabase = (page: Page) =>
  tree(page).getByRole("treeitem", { name: "analytics" }).click();

test("a schema opens an ER diagram with searchable cross-schema composite relationships", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  const schema = tree(page).getByRole("treeitem", { name: "public" });
  await schema.click({ button: "right" });
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();

  await expect(
    page.getByRole("tab", { name: "public — ER Diagram" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveTitle("public — ER Diagram — Warehouse — SonicDB");
  await expect(page.getByLabel("SQL editor")).toBeHidden();
  const search = page.getByRole("combobox", { name: "Find table" });
  await search.fill("sales.cust");
  await search.press("Enter");
  await expect(
    page.getByRole("button", { name: "sales.customers", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByText("orders_customer_fk", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("customer_id → id", { exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Warehouse — console" }).click();
  await expect(page.getByLabel("SQL editor")).toBeVisible();
  expect(await executed(page)).toEqual([]);
});

test("a table opens its ER diagram and shows incoming and outgoing relationships", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  const orders = tree(page).getByRole("treeitem", { name: "orders" });
  const diagramTab = page.getByRole("tab", { name: "public — ER Diagram" });
  const panel = page.getByRole("region", { name: "ER Diagram", exact: true });
  const details = panel.getByRole("complementary", {
    name: "Diagram selection",
  });
  const openOrdersDiagram = async () => {
    await orders.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "ER Diagram", exact: true })
      .click();
  };

  await openOrdersDiagram();
  await expect(diagramTab).toHaveAttribute("aria-selected", "true");
  const card = panel.getByRole("button", {
    name: "public.orders",
    exact: true,
  });
  await expect(card).toHaveAttribute("aria-pressed", "true");
  await expect(
    details.getByRole("button", { name: /orders_customer_fk/ }),
  ).toContainText("public.orders → sales.customers");
  await expect(
    details.getByRole("button", { name: /line_items_order_fk/ }),
  ).toContainText("sales.line_items → public.orders");

  const search = panel.getByRole("combobox", { name: "Find table" });
  await search.fill("customers");
  await search.press("Enter");
  await expect(card).toHaveAttribute("aria-pressed", "false");
  await openOrdersDiagram();
  await expect(diagramTab).toHaveCount(1);
  await expect(card).toHaveAttribute("aria-pressed", "true");
});

test("a table found by search can be selected outside a truncated diagram listing", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await page.evaluate(() => {
    (window as any).__metadataTest.truncated = true;
  });
  const schema = tree(page).getByRole("treeitem", { name: "public" });
  await schema.click({ button: "right" });
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();
  const panel = page.getByRole("region", { name: "ER Diagram", exact: true });
  await expect(
    panel.getByRole("button", { name: "public.orders", exact: true }),
  ).toBeVisible();

  await page
    .getByRole("searchbox", { name: "Search objects" })
    .fill("shipments");
  await page
    .getByRole("button", { name: "analytics.public.shipments" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "public.shipments", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("switching through a diagram preserves the SQL draft and its scroll position", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  const editor = page.getByLabel("SQL editor");
  await editor.fill(
    Array.from({ length: 130 }, (_, index) => `SELECT ${index};`).join("\n"),
  );
  const scroller = page.locator(".editor-region .cm-scroller");
  const position = () => scroller.evaluate((element) => element.scrollTop);
  await scroller.evaluate((element) => {
    element.scrollTop = 900;
  });
  const before = await position();
  expect(before).toBeGreaterThan(500);

  const schema = tree(page).getByRole("treeitem", { name: "public" });
  await schema.click();
  await schema.press("Shift+F10");
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();
  await expect(
    page.getByRole("tab", { name: "public — ER Diagram" }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Warehouse — console" }).click();
  await expect
    .poll(async () => Math.abs((await position()) - before))
    .toBeLessThan(25);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(editor).toContainText("SELECT 129;");
});

test("diagram exports include offscreen tables in all four formats", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).press("Shift+F10");
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();

  const panel = page.getByRole("region", { name: "ER Diagram", exact: true });
  const format = panel.getByRole("combobox", { name: "Diagram export format" });
  const readExports = () =>
    page.evaluate(
      () =>
        (window as any).__metadataTest.diagramExports as {
          format: string;
          contents: number[];
        }[],
    );
  const search = panel.getByRole("combobox", { name: "Find table" });
  await search.fill("customers");
  await search.press("Enter");
  const stage = panel.locator("[data-viewport]");
  const beforeZoom = await stage.getAttribute("transform");
  await panel.getByRole("button", { name: "Zoom in" }).click();
  await expect(stage).not.toHaveAttribute("transform", beforeZoom!);
  const canvas = panel.getByLabel("Diagram canvas");
  const canvasBox = (await canvas.boundingBox())!;
  const beforePan = await stage.getAttribute("transform");
  await page.mouse.move(canvasBox.x + 10, canvasBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 50, canvasBox.y + 30);
  await page.mouse.up();
  await expect(stage).not.toHaveAttribute("transform", beforePan!);

  for (const [index, kind] of ["svg", "mmd", "puml", "png"].entries()) {
    await format.selectOption(kind);
    await panel.getByRole("button", { name: "Export", exact: true }).click();
    await expect.poll(async () => (await readExports()).length).toBe(index + 1);
  }
  const [svg, mermaid, plantUml, png] = (await readExports()).map(
    ({ contents }) => Uint8Array.from(contents),
  );
  const decode = (file: Uint8Array) => new TextDecoder().decode(file);
  expect(decode(svg)).toContain("public.orders");
  expect(decode(svg)).toContain("sales.customers");
  expect(decode(svg)).not.toContain("data-interaction");
  expect(decode(mermaid)).toContain("tenant_id → tenant_id, customer_id → id");
  expect(decode(plantUml)).toMatch(
    /^@startuml[\s\S]*orders_customer_fk[\s\S]*@enduml/,
  );
  expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
});

test("hover keeps the selected tree row highlighted", async ({ page }) => {
  await native(page);
  await openDatabase(page);
  const row = tree(page).getByRole("treeitem", { name: "analytics" });
  await expect(row).toHaveAttribute("aria-selected", "true");
  const editor = page.getByLabel("SQL editor");
  await editor.hover();
  const selected = await row.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await row.hover();
  await expect(row).toHaveCSS("background-color", selected);
});

test("sidebar header actions keep 24-pixel targets and SVG icons at 90% scale", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "sonicdb.preferences",
      JSON.stringify({ interfaceScale: 90 }),
    );
  });
  await native(page);
  for (const name of [
    "Refresh objects",
    "Collapse all",
    "Go to table",
    "New",
  ]) {
    const button = page.getByRole("button", { name, exact: true });
    const size = await button.boundingBox();
    expect(size?.width).toBeGreaterThanOrEqual(24);
    expect(size?.height).toBeGreaterThanOrEqual(24);
    await expect(button.locator('svg[aria-hidden="true"]')).toBeVisible();
  }
});

test("double-clicking a table opens its first 500 rows in a tab of its own", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await tree(page).getByRole("treeitem", { name: "orders" }).dblclick();

  const tab = page.getByRole("tab", { name: "public.orders" });
  await expect(tab).toBeVisible();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Show SQL" }).click();
  // The statement is the tab's own text, so the 500 is an edit away.
  await expect(page.getByLabel("SQL editor")).toContainText(
    `SELECT * FROM "public"."orders" LIMIT 500`,
  );
  // The profile already connects to analytics, so no database is sent.
  await expect
    .poll(() => executed(page))
    .toEqual([`|SELECT * FROM "public"."orders" LIMIT 500`]);
  expect(
    (await calls(page)).map((call: { parentId: string }) => call.parentId),
  ).not.toContain(ORDERS);
  await expect(tree(page).getByRole("treeitem", { name: "id" })).toBeHidden();
});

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

test("double-clicking a column or a schema opens nothing", async ({ page }) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  // A schema's two clicks toggle it twice, so it is still open afterwards.
  await tree(page).getByRole("treeitem", { name: "public" }).dblclick();
  await tree(page)
    .getByRole("treeitem", { name: "orders" })
    .locator(".explorer-twisty")
    .click();
  await tree(page).getByRole("treeitem", { name: "id" }).dblclick();
  const sqlTabs = page.getByRole("tablist", { name: "SQL tabs" });
  await expect(
    sqlTabs.getByRole("tab", { name: "Warehouse — console" }),
  ).toBeVisible();
  expect(await sqlTabs.getByRole("tab").count()).toBe(1);
  expect(await executed(page)).toEqual([]);
});

test("DDL invalidation reloads the open tree without clicking Refresh", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "orders" }),
  ).toBeVisible();
  await page.evaluate(() => {
    const state = (window as any).__metadataTest;
    state.extraTable = true;
    state.callbacks[state.listeners["metadata-invalidated"]]?.({
      payload: "profile-1",
    });
  });
  await expect(
    tree(page).getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
});

test("the TTL timer updates open nodes while keeping unopened tables lazy", async ({
  page,
}) => {
  await page.clock.install();
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "orders" }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).__metadataTest.extraTable = true;
  });
  await page.clock.fastForward(16 * 60 * 1000);
  await expect(
    tree(page).getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
  expect(
    (await calls(page)).every(
      (call: { parentId: string | null }) =>
        call.parentId === null ||
        call.parentId === ANALYTICS ||
        call.parentId === PUBLIC,
    ),
  ).toBe(true);
});

test("editing the active profile target loads a new tree without changing selection", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await expect(
    tree(page).getByRole("treeitem", { name: "public" }),
  ).toBeVisible();
  await connectionAction(page, "Warehouse", "Edit…");
  const form = page.getByRole("dialog");
  await form.getByLabel("Host", { exact: true }).fill("other.example.test");
  await form.getByRole("button", { name: "Forget it" }).click();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
  await openDatabase(page);
  await expect(
    tree(page).getByRole("treeitem", { name: "public" }),
  ).toBeVisible();
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
});

test("routing the active profile through a bastion drops the previous server's tree", async ({
  page,
}) => {
  await native(page);
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "orders" }),
  ).toBeVisible();

  await connectionAction(page, "Warehouse", "Edit…");
  const form = page.getByRole("dialog");
  await form
    .locator("summary")
    .getByText("Route & SSH", { exact: true })
    .click();
  await form.getByLabel("Connection route").selectOption("ssh");
  await form.getByLabel("Authentication").selectOption("privateKey");
  await form
    .getByRole("textbox", { name: /SSH host/i })
    .fill("bastion.example.test");
  await form.getByRole("spinbutton", { name: /SSH port/i }).fill("22");
  await form.getByRole("textbox", { name: /SSH username/i }).fill("tunnel");
  await form
    .getByRole("textbox", { name: /SSH private key/i })
    .fill("/Users/me/.ssh/id_ed25519");
  // The route is part of the target, so the saved password must be decided.
  await form.getByRole("button", { name: "Forget it" }).click();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();

  // Nothing the old route loaded survives: the namespace is closed again, and
  // reopening it reads the server the tunnel now reaches.
  await expect(
    tree(page).getByRole("treeitem", { name: "orders" }),
  ).toBeHidden();
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(
    tree(page).getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
});

/**
 * A schema far past what one sidebar can draw: ten tables of a thousand
 * columns, the shape a review measured the tree growing without bound on.
 */
async function huge(page: Page, tables = 10, columns = 1000) {
  await installNativeMock(
    page,
    ([only, tableCount, columnCount]) => {
      const unit = String.fromCharCode(0x1f);
      const reply = (nodes: MetadataNode[]) => ({
        nodes,
        truncated: false,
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
          ]);
        if (parentId === `d${unit}analytics`)
          return reply([
            {
              primaryKey: false,
              id: `n${unit}analytics${unit}public`,
              kind: "namespace" as const,
              name: "public",
              detail: "",
              expandable: true,
            },
          ]);
        if (parentId === `n${unit}analytics${unit}public`)
          return reply(
            Array.from({ length: tableCount }, (_, index) => ({
              primaryKey: false,
              id: `t${unit}analytics${unit}public${unit}table_${index}`,
              kind: "table" as const,
              name: `table_${index}`,
              detail: "",
              expandable: true,
            })),
          );
        const table = parentId?.startsWith(`t${unit}`)
          ? parentId.split(unit)[3]
          : "";
        if (table)
          return reply(
            Array.from({ length: columnCount }, (_, index) => ({
              primaryKey: false,
              id: `c${unit}analytics${unit}public${unit}${table}${unit}column_${index}`,
              kind: "column" as const,
              name: `column_${index}`,
              detail: "int4",
              expandable: false,
            })),
          );
        return reply([]);
      };
      Object.assign(window, { isTauri: true });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              query_safety: () => [],
              list_connections: () => [only],
              metadata_children: (args) => listing(args.parentId ?? null),
              metadata_search: () => ({
                failures: [],
                // The one column the tree could never draw by scrolling: the
                // last column of the last table.
                hits: [
                  {
                    database: "analytics",
                    namespace: "public",
                    object: `table_${tableCount - 1}`,
                    column: `column_${columnCount - 1}`,
                    detail: "",
                    kind: "column" as const,
                    path: [
                      `d${unit}analytics`,
                      `n${unit}analytics${unit}public`,
                      `t${unit}analytics${unit}public${unit}table_${tableCount - 1}`,
                      `c${unit}analytics${unit}public${unit}table_${tableCount - 1}${unit}column_${columnCount - 1}`,
                    ],
                  },
                ],
                truncated: false,
                scope: ["analytics"],
              }),
            },
            {
              plugins: { "plugin:event|listen": (args) => args.handler },
            },
          ),
        },
      });
    },
    [profile, tables, columns] as const,
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
}

/** Every element the tree puts in the document, the review's own measure. */
const drawn = (page: Page) =>
  page.evaluate(() => document.querySelectorAll(".explorer-tree *").length);

test("the tree draws only the rows in view, however much is expanded", async ({
  page,
}) => {
  await huge(page);
  const objects = tree(page);
  const rows = objects.getByRole("treeitem");

  await openDatabase(page);
  await objects.getByRole("treeitem", { name: "public" }).click();
  await objects
    .getByRole("treeitem", { name: "table_0" })
    .locator(".explorer-twisty")
    .click();
  await expect(
    objects.getByRole("treeitem", { name: "column_0" }).first(),
  ).toBeVisible();
  // table_1 sits below table_0's thousand columns: scrolled to, as by hand.
  await objects.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await objects
    .getByRole("treeitem", { name: "table_1" })
    .locator(".explorer-twisty")
    .click();
  await expect(
    objects.getByRole("treeitem", { name: "column_0" }).last(),
  ).toBeVisible();
  // The connection, the database, its schema, ten tables and two thousand
  // columns are open, and a few dozen of them are in the document.
  expect(await rows.count()).toBeLessThan(120);
  expect(await drawn(page)).toBeLessThan(600);

  // Nothing is left out: the end of the tree is a scroll away.
  await objects.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    objects.getByRole("treeitem", { name: "table_9" }),
  ).toBeVisible();
  await expect(
    objects.getByRole("treeitem", { name: "column_999" }).last(),
  ).toBeVisible();
  expect(await rows.count()).toBeLessThan(120);
  await expect(objects.getByText(/not drawn/)).toHaveCount(0);
});

test("a revealed search hit is drawn and scrolled to wherever it lies", async ({
  page,
}) => {
  await huge(page);
  const objects = tree(page);
  await openDatabase(page);
  await objects.getByRole("treeitem", { name: "public" }).click();
  await objects
    .getByRole("treeitem", { name: "table_0" })
    .locator(".explorer-twisty")
    .click();
  await expect(
    objects.getByRole("treeitem", { name: "column_0" }).first(),
  ).toBeVisible();
  // table_1 sits below table_0's thousand columns: scrolled to, as by hand.
  await objects.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await objects
    .getByRole("treeitem", { name: "table_1" })
    .locator(".explorer-twisty")
    .click();
  await expect(
    objects.getByRole("treeitem", { name: "column_0" }).last(),
  ).toBeVisible();
  await objects.evaluate((element) => {
    element.scrollTop = 0;
  });

  // The hit is the last column of the last table, three thousand rows down
  // and never drawn, so the tree has to scroll to it by its place.
  await page
    .getByRole("searchbox", { name: "Search objects" })
    .fill("column_999");
  await page
    .getByRole("button", { name: "analytics.public.table_9.column_999" })
    .click();
  const revealed = objects.getByRole("treeitem", { name: "column_999" }).last();
  await expect(revealed).toBeVisible();
  await expect(revealed).toHaveAttribute("aria-selected", "true");
  expect(await objects.getByRole("treeitem").count()).toBeLessThan(120);
  // A DOM-visible row can still be thousands of pixels outside the scroller.
  // A pixel of slack, because a scroller whose height is fractional aligns the
  // last row to within a fraction of one — what this guards against is a row
  // left thousands of pixels away, not a rounding difference.
  await expect
    .poll(async () => {
      const viewport = await objects.boundingBox();
      const row = await revealed.boundingBox();
      return (
        !!viewport &&
        !!row &&
        row.y >= viewport.y - 1 &&
        row.y + row.height <= viewport.y + viewport.height + 1
      );
    })
    .toBe(true);
});

test("browser preview explains that object browsing requires the desktop app", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByText("Object browsing is available in the desktop app.", {
      exact: true,
    }),
  ).toBeVisible();
});

test("expands one namespace without loading its sibling and reopens it without another load", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  // The server's databases come first, and neither is read until it is opened.
  await expect(
    objects.getByRole("treeitem", { name: "analytics" }),
  ).toBeVisible();
  await expect(
    objects.getByRole("treeitem", { name: "reporting" }),
  ).toBeVisible();
  await openDatabase(page);
  await expect(objects.getByRole("treeitem", { name: "public" })).toBeVisible();
  await expect(objects.getByRole("treeitem", { name: "sales" })).toBeVisible();
  await expect(objects.getByRole("treeitem", { name: "marts" })).toBeHidden();

  await objects.getByRole("treeitem", { name: "public" }).click();
  const orders = objects.getByRole("treeitem", { name: "orders" });
  await expect(orders).toBeVisible();
  // The connection is the tree's first level, so a table sits at the fourth.
  await expect(orders).toHaveAttribute("aria-level", "4");
  // Only the opened database and namespace were read; their siblings were
  // left alone.
  expect(await calls(page)).toEqual([
    { parentId: null, refresh: false },
    { parentId: ANALYTICS, refresh: false },
    { parentId: PUBLIC, refresh: false },
  ]);

  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(orders).toBeHidden();
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(orders).toBeVisible();
  // Collapsing keeps what was loaded, so reopening costs no IPC.
  expect(await calls(page)).toHaveLength(3);
});

test("search results beyond the tree cap can open data, show DDL and copy names", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    const state = (window as any).__metadataTest;
    state.truncated = true;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (name: string) => {
          state.copied = name;
        },
      },
    });
  });
  await openDatabase(page);
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(page.getByText(/Use search/)).toBeVisible();
  await page
    .getByRole("searchbox", { name: "Search objects" })
    .fill("shipments");
  const hit = page.getByRole("button", { name: "analytics.public.shipments" });
  const menu = page.getByRole("menu", { name: "table shipments" });
  const select = `|SELECT * FROM "public"."shipments" LIMIT 500`;

  await hit.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect(page.getByText("Favorites", { exact: true })).toBeVisible();
  expect(await executed(page)).toEqual([]);
  await hit.dblclick({ delay: 100 });
  await expect(
    page.getByRole("tab", { name: "public.shipments" }),
  ).toBeVisible();
  await expect.poll(() => executed(page)).toEqual([select]);
  await expect(
    page.getByText(/shipments cannot be shown in the tree/),
  ).toBeVisible();
  await hit.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "Copy name" }).click();
  expect(await page.evaluate(() => (window as any).__metadataTest.copied)).toBe(
    "shipments",
  );

  await hit.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Show DDL" }).click();
  await expect(
    page.getByRole("tab", { name: "shipments DDL" }),
  ).toHaveAttribute("aria-selected", "true");
  expect(
    await page.evaluate(() => (window as any).__metadataTest.definitions),
  ).toEqual([["t", "analytics", "public", "shipments"].join(UNIT)]);

  await hit.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "Open data" }).click();
  await expect.poll(() => executed(page)).toEqual([select, select]);
  await expect(
    tree(page).getByRole("treeitem", { name: "shipments" }),
  ).toHaveCount(0);
});

test("reveals a searched column by opening its ancestors", async ({ page }) => {
  await native(page);
  await page.getByRole("searchbox", { name: "Search objects" }).fill("orders");
  const hit = page.getByRole("button", { name: "analytics.public.orders.id" });
  await expect(hit).toBeVisible();
  // Search read one database's catalog; the tree shows more than that.
  await expect(page.getByText("Search covers analytics.")).toBeVisible();
  await hit.click();
  const column = tree(page).getByRole("treeitem", { name: "id" });
  await expect(column).toBeVisible();
  await expect(column).toHaveAttribute("aria-selected", "true");
  await expect(column).toHaveAttribute("aria-level", "5");
});

test("refresh discards the cached tree and loads it from the server again", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  await openDatabase(page);
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(objects.getByRole("treeitem", { name: "orders" })).toBeVisible();

  await page.evaluate(() => {
    (window as any).__metadataTest.extraTable = true;
  });
  await connectionAction(page, "Warehouse", "Refresh");
  await expect(
    objects.getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__metadataTest.refreshes),
  ).toBe(1);
  // Every reload after the discard bypasses the cache.
  expect((await calls(page)).slice(3)).toEqual([
    { parentId: null, refresh: true },
    { parentId: ANALYTICS, refresh: true },
    { parentId: PUBLIC, refresh: true },
  ]);
});

test("reports an unreachable server on the node and retries it", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  await openDatabase(page);
  await page.evaluate((id) => {
    (window as any).__metadataTest.failNode = id;
  }, PUBLIC);
  await objects.getByRole("treeitem", { name: "public" }).click();
  // Scoped to the tree: the workbench's own lifecycle banner is an alert too.
  await expect(objects.getByRole("alert")).toContainText(
    "Could not reach db.example.test.",
  );

  await page.evaluate(() => {
    (window as any).__metadataTest.failNode = "";
  });
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(objects.getByRole("treeitem", { name: "orders" })).toBeVisible();
  await expect(objects.getByRole("alert")).toBeHidden();
});

test("leaves the column level lazy until its table is opened", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  await openDatabase(page);
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(objects.getByRole("treeitem", { name: "orders" })).toBeVisible();
  expect(
    (await calls(page)).map((call: { parentId: string }) => call.parentId),
  ).not.toContain(ORDERS);

  await objects
    .getByRole("treeitem", { name: "orders" })
    .locator(".explorer-twisty")
    .click();
  await expect(objects.getByRole("treeitem", { name: "int4" })).toBeVisible();
  expect(
    (await calls(page)).map((call: { parentId: string }) => call.parentId),
  ).toContain(ORDERS);
});

test("a wide table keeps connection controls inside the tree they share", async ({
  page,
}) => {
  await huge(page);
  const objects = tree(page);
  await openDatabase(page);
  await objects.getByRole("treeitem", { name: "public", exact: true }).click();
  await objects
    .getByRole("treeitem", { name: "table_0", exact: true })
    .locator(".explorer-twisty")
    .click();
  await expect(
    objects.getByRole("treeitem", { name: "column_0" }),
  ).toBeVisible();
  // One scroller holds the connection and everything under it, so a thousand
  // columns can push its row out of view but can never overlap or squash it.
  const box = await objects.boundingBox();
  // The row itself stays inside the tree, and its menu opens from it.
  const row = page.locator(".connection-node").first();
  const drawn = await row.boundingBox();
  expect(drawn!.y).toBeGreaterThanOrEqual(box!.y);
  expect(drawn!.y + drawn!.height).toBeLessThanOrEqual(box!.y + box!.height);
  await row.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Connection Warehouse" });
  await menu.getByRole("menuitem", { name: "Edit…" }).click({ trial: true });
  await menu.getByRole("menuitem", { name: "Delete…" }).click({ trial: true });
});

test("disconnect pauses metadata until an explicit reconnect, even past its TTL", async ({
  page,
}) => {
  await page.clock.install();
  await native(page);
  await openDatabase(page);
  await expect(
    tree(page).getByRole("treeitem", { name: "public" }),
  ).toBeVisible();
  await page.locator(".cm-content").fill("SELECT 1");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page
    .getByRole("button", { name: "Disconnect session", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  const disconnectedCalls = await calls(page);
  await page.clock.fastForward(16 * 60 * 1000);
  expect(await calls(page)).toEqual(disconnectedCalls);
  await page.getByRole("button", { name: "Reconnect" }).click();
  await openDatabase(page);
  await expect(
    tree(page).getByRole("treeitem", { name: "public" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeHidden();
});

test("narrowing a profile's databases reloads the tree without asking for the password", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  await expect(
    objects.getByRole("treeitem", { name: "reporting" }),
  ).toBeVisible();

  await connectionAction(page, "Warehouse", "Edit…");
  const form = page.getByRole("dialog");
  // Unticking keeps the database queries run in, which is the whole choice
  // this test needs — the server is never asked for a list.
  await form.locator("summary").getByText("Databases", { exact: true }).click();
  await form.getByLabel("Show all databases in the explorer").uncheck();
  // The credential belongs to the route, and the route did not move.
  await expect(
    form.getByText("Enter the password again — the connection target changed."),
  ).toBeHidden();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();

  // No Refresh was pressed: the tree belongs to the choice, so it reloaded.
  await expect(
    objects.getByRole("treeitem", { name: "analytics" }),
  ).toBeVisible();
  await expect(
    objects.getByRole("treeitem", { name: "reporting" }),
  ).toBeHidden();
});

/** Two profiles, so the tree has to keep each server's objects to itself. */
async function pair(page: Page) {
  await installNativeMock(page, () => {
    const unit = String.fromCharCode(0x1f);
    const state = {
      calls: [] as { profileId: string; parentId: string | null }[],
      callbacks: {} as Record<number, (event: unknown) => void>,
      listeners: {} as Record<string, number>,
    };
    Object.assign(window, { __metadataTest: state });
    Object.assign(window, { isTauri: true });
    const base = {
      ...window.__nativeProfileDefaults,
      engine: "postgresql" as const,
      port: 5432,
      username: "analyst",
      tlsMode: "verify-full" as const,
      caCertificatePem: null,
      connectTimeoutSeconds: 10,
      queryTimeoutSeconds: 30,
      hasPassword: true,
      ssh: null,
      databases: [],
    };
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [
              {
                ...base,
                id: "primary",
                name: "Primary",
                host: "one.example.test",
                database: "analytics",
              },
              {
                ...base,
                id: "secondary",
                name: "Secondary",
                host: "two.example.test",
                database: "billing",
              },
            ],
            metadata_children: (args) => {
              const profileId = String(args.profileId);
              const parentId = args.parentId ?? null;
              state.calls.push({ profileId, parentId });
              // Each server answers with a database only it has.
              const database =
                profileId === "primary" ? "analytics" : "billing";
              return {
                nodes:
                  parentId === null
                    ? [
                        {
                          primaryKey: false,
                          id: `d${unit}${database}`,
                          kind: "database" as const,
                          name: database,
                          detail: "queries run here",
                          expandable: true,
                        },
                      ]
                    : [],
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              };
            },
          },
          {
            plugins: { "plugin:event|listen": (args) => args.handler },
          },
        ),
      },
    });
  });
  await page.goto("/");
}

test("each connection holds its own databases and is read only once opened", async ({
  page,
}) => {
  await pair(page);
  const objects = tree(page);
  const secondary = objects.getByRole("treeitem", { name: "Secondary" });
  // Both servers are rows of the same tree, and neither was read to draw them.
  await expect(
    objects.getByRole("treeitem", { name: "Primary" }),
  ).toBeVisible();
  await expect(secondary).toBeVisible();
  await expect(secondary).toHaveAttribute("aria-expanded", "false");
  expect(await calls(page)).toEqual([]);

  await secondary.click();
  await expect(
    objects.getByRole("treeitem", { name: "billing" }),
  ).toBeVisible();
  // The database sits under the connection that has it, one level in.
  await expect(
    objects.getByRole("treeitem", { name: "billing" }),
  ).toHaveAttribute("aria-level", "2");
  await expect(secondary).toHaveAttribute("aria-expanded", "true");
  // Opening one server never speaks to the other.
  expect(await calls(page)).toEqual([
    { profileId: "secondary", parentId: null },
  ]);
  await expect(
    objects.getByRole("treeitem", { name: "analytics" }),
  ).toBeHidden();

  // Collapsing keeps what was loaded: reopening costs no second read.
  await secondary.click();
  await expect(objects.getByRole("treeitem", { name: "billing" })).toBeHidden();
  await secondary.click();
  await expect(
    objects.getByRole("treeitem", { name: "billing" }),
  ).toBeVisible();
  expect(await calls(page)).toEqual([
    { profileId: "secondary", parentId: null },
  ]);
});

test("moving through the tree selects the focused row and updates search scope", async ({
  page,
}) => {
  await pair(page);
  const objects = tree(page);
  const primary = objects.getByRole("treeitem", { name: "Primary" });
  const secondary = objects.getByRole("treeitem", { name: "Secondary" });
  await primary.focus();
  await expect(primary).toHaveAttribute("aria-selected", "true");
  await primary.press("ArrowRight");
  const analytics = objects.getByRole("treeitem", { name: "analytics" });
  await expect(analytics).toBeVisible();
  await primary.press("ArrowRight");
  await expect(analytics).toBeFocused();
  await expect(analytics).toHaveAttribute("aria-selected", "true");
  await expect(analytics).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("ArrowDown");
  await expect(secondary).toBeFocused();
  await expect(secondary).toHaveAttribute("aria-selected", "true");
  await expect(analytics).toHaveAttribute("aria-selected", "false");
  await expect(secondary).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByText("Search in Secondary", { exact: true }),
  ).toBeVisible();
  expect(await calls(page)).toEqual([{ profileId: "primary", parentId: null }]);
});

test("search explains short and empty terms, navigates hits, and clears with Escape", async ({
  page,
}) => {
  await native(page);
  const search = page.getByRole("searchbox", { name: "Search objects" });
  await search.fill("o");
  await expect(page.getByText(/Type at least 2 characters/)).toBeVisible();
  await search.fill("nonexistent");
  await expect(page.getByText(/No objects match/)).toBeVisible();
  await search.fill("orders");
  const hit = page.getByRole("button", { name: "analytics.public.orders.id" });
  await expect(hit).toBeVisible();
  await search.press("ArrowDown");
  await expect(hit).toBeFocused();
  await hit.press("Enter");
  await expect(
    tree(page).getByRole("treeitem", { name: "id" }),
  ).toHaveAttribute("aria-selected", "true");
  await hit.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
});
test("tree navigation reaches virtual rows with a single tab stop", async ({
  page,
}) => {
  await huge(page);
  await openDatabase(page);
  const objects = tree(page);
  await objects
    .getByRole("treeitem", { name: "public", exact: true })
    .press("ArrowRight");
  const first = objects.getByRole("treeitem", { name: "table_0", exact: true });
  await first.press("ArrowRight");
  const column = objects.getByRole("treeitem", { name: /^column_0 / });
  await expect(column).toBeVisible();
  await first.press("ArrowRight");
  await expect(column).toBeFocused();
  await page.keyboard.press("End");
  await expect(objects.locator("[role=treeitem]:focus")).toHaveText(/table_9/);
  await page.keyboard.press("Home");
  await expect(objects.locator("[role=treeitem]:focus")).toHaveClass(
    /connection-node/,
  );
  await expect(objects.locator('[role=treeitem][tabindex="0"]')).toHaveCount(1);
});

test("virtual tree rows report their position among siblings outside the viewport", async ({
  page,
}) => {
  await huge(page);
  await openDatabase(page);
  const objects = tree(page);
  await objects.getByRole("treeitem", { name: "public", exact: true }).click();
  const table = objects.getByRole("treeitem", { name: "table_0", exact: true });
  await table.press("ArrowRight");
  const firstColumn = objects.getByRole("treeitem", { name: /^column_0 / });
  await expect(firstColumn).toHaveAttribute("aria-setsize", "1000");
  await expect(firstColumn).toHaveAttribute("aria-posinset", "1");
  await expect(
    objects.getByRole("treeitem", { name: /^column_999 / }),
  ).toHaveCount(0);

  await table.press("End");
  const lastTable = objects.getByRole("treeitem", {
    name: "table_9",
    exact: true,
  });
  await expect(lastTable).toHaveAttribute("aria-setsize", "10");
  await expect(lastTable).toHaveAttribute("aria-posinset", "10");
  await lastTable.press("ArrowRight");
  await expect(firstColumn).toHaveAttribute("aria-setsize", "1000");
  await expect(firstColumn).toHaveAttribute("aria-posinset", "1");
});

test("arrowing into the database menu focuses its current database when the list arrives", async ({
  page,
}) => {
  await native(page);
  const trigger = page.getByRole("button", {
    name: "Query database: analytics",
    exact: true,
  });
  await trigger.press("ArrowDown");
  const menu = page.getByRole("menu", { name: "Databases", exact: true });
  await expect(menu.getByRole("menuitem", { name: "analytics" })).toBeFocused();
  await expect(menu.getByRole("menuitem", { name: "reporting" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "reporting" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

async function diagramBuilder(page: Page) {
  await native(page);
  await openDatabase(page);
  await tree(page)
    .getByRole("treeitem", { name: "public" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "ER Diagram", exact: true }).click();
  const search = page.getByRole("combobox", { name: "Find table" });
  await search.fill("public.orders");
  await search.press("Enter");
  await page.getByRole("button", { name: "Generate JOIN" }).click();
  const dialog = page.getByRole("dialog", { name: "Generate JOIN" });
  await dialog.getByRole("checkbox", { name: /orders_customer_fk/ }).check();
  await expect(
    dialog.getByRole("textbox", { name: "SQL preview" }),
  ).toHaveValue(/o.tenant_id = c.tenant_id AND o.customer_id = c.id/);
  return dialog;
}
test("diagram generates the selected composite join", async ({ page }) => {
  const dialog = await diagramBuilder(page);
  await dialog.getByRole("button", { name: "Open in SQL console" }).click();
  await expect(page.getByLabel("SQL editor")).toContainText(
    '"sales"."customers"',
  );
  await expect(page.getByLabel("SQL editor")).toContainText("customer_id");
  await expect(page.getByLabel("SQL editor")).toContainText(" AND ");
  await expect(page.getByRole("region", { name: "ER Diagram" })).toBeHidden();
  expect(await executed(page)).toEqual([]);
  await page.getByRole("tab", { name: "public — ER Diagram" }).click();
  await expect(
    page.getByRole("button", { name: "public.orders", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("diagram checks constraints again before opening a draft", async ({
  page,
}) => {
  const dialog = await diagramBuilder(page);
  await page.evaluate(() => {
    (window as any).__metadataTest.dropFk = true;
  });
  await dialog.getByRole("button", { name: "Open in SQL console" }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "relationship changed",
  );
  await expect(
    dialog.getByRole("button", { name: "Open in SQL console" }),
  ).toBeDisabled();
  expect(await executed(page)).toEqual([]);
});
test("diagram closes a JOIN preview on metadata refresh", async ({ page }) => {
  const dialog = await diagramBuilder(page);
  await page.evaluate(() => {
    const state = (window as any).__metadataTest;
    state.callbacks[state.listeners["metadata-invalidated"]]?.({
      payload: "profile-1",
    });
  });
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel("SQL editor")).toBeHidden();
  expect(await executed(page)).toEqual([]);
});
