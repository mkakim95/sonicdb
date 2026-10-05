import { expect, test, type Page } from "@playwright/test";

/**
 * Database objects at the native boundary: groups load only when opened,
 * every object's menu offers the scripts its capabilities allow, a script only
 * opens in a console on the database the backend names, and a reply that
 * arrives after the tree moved opens nothing.
 */
const base = {
  engine: "postgresql",
  port: 5432,
  username: "analyst",
  tlsMode: "disable",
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
  readOnly: false,
};
const guarded = {
  ...base,
  id: "profile-2",
  name: "Guarded",
  host: "guarded.example.test",
  database: "analytics",
  targetKey: "route-2",
  readOnly: true,
};

async function native(page: Page) {
  await page.addInitScript(
    (profiles) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const caps = (over: Record<string, unknown> = {}) => ({
        createKinds: [],
        showDdl: true,
        editSql: true,
        dropSql: true,
        designTable: false,
        ...over,
      });
      const group = (name: string, scope: string[], createKinds: string[]) => ({
        id: id("o", ...scope, name),
        kind: "group",
        name,
        detail: "",
        expandable: true,
        capabilities: caps({
          createKinds,
          showDdl: false,
          editSql: false,
          dropSql: false,
          designTable: false,
        }),
      });
      const functionId = (signature: string) =>
        id(
          "x",
          "analytics",
          "public",
          "",
          "function",
          "lookup",
          `=${signature}`,
        );
      const INT = '"pg_catalog"."int4"';
      const TEXT = '"pg_catalog"."text"';
      const state = {
        calls: [] as { command: string; [key: string]: unknown }[],
        held: null as (() => void) | null,
        hold: false,
        failScripts: "",
        listeners: {} as Record<string, number>,
        callbacks: {} as Record<number, (event: unknown) => void>,
      };
      const listing = (parent: string | null) => {
        if (parent === null)
          return [
            group("roles", [id("", "", "")].slice(0, 0), ["role"]),
            {
              id: id("d", "analytics"),
              kind: "database",
              name: "analytics",
              detail: "queries run here",
              expandable: true,
            },
          ].map((node) =>
            node.kind === "group"
              ? { ...node, id: id("o", "", "", "", "roles") }
              : node,
          );
        if (parent === id("d", "analytics"))
          return [
            {
              id: id("n", "analytics", "public"),
              kind: "namespace",
              name: "public",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("n", "analytics", "public"))
          return [
            ...[
              ["functions", ["function"]],
              ["sequences", ["sequence"]],
              ["types", ["compositeType", "rangeType"]],
            ].map(([name, kinds]) => ({
              ...group(
                name as string,
                ["analytics", "public", ""],
                kinds as string[],
              ),
            })),
            {
              id: id("t", "analytics", "public", "orders"),
              kind: "table",
              name: "orders",
              detail: "",
              expandable: true,
              capabilities: caps({ createKinds: ["trigger"] }),
            },
          ];
        if (parent === id("o", "analytics", "public", "", "functions"))
          return [
            {
              id: functionId(INT),
              kind: "function",
              name: "lookup",
              detail: "(value integer) → integer",
              expandable: false,
              capabilities: caps(),
            },
            {
              id: functionId(TEXT),
              kind: "function",
              name: "lookup",
              detail: "(value text) → text",
              expandable: false,
              capabilities: caps(),
            },
          ];
        if (parent === id("o", "", "", "", "roles"))
          return [
            {
              id: id("x", "", "", "", "role", "reader", ""),
              kind: "role",
              name: "reader",
              detail: "can log in",
              expandable: false,
              capabilities: caps(),
            },
            {
              id: id("x", "", "", "", "role", "pg_monitor", ""),
              kind: "role",
              name: "pg_monitor",
              detail: "",
              expandable: false,
              capabilities: caps({ editSql: false, dropSql: false }),
            },
          ];
        return [];
      };
      Object.assign(window, {
        __objects: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
        },
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__ as object, {
        transformCallback: (callback: (event: unknown) => void) => {
          const next = ++handler;
          state.callbacks[next] = callback;
          return next;
        },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === "query_safety") return [];
          state.calls.push({ command, ...args });
          if (command === "plugin:event|listen") {
            state.listeners[String(args.event)] = Number(args.handler);
            return args.handler;
          }
          if (command === "plugin:event|unlisten") return null;
          if (command === "list_connections") return profiles;
          if (command === "metadata_search_path") return ["public"];
          if (command === "metadata_refresh") return null;
          if (command === "metadata_children")
            return {
              nodes: listing(args.parentId ?? null),
              truncated: false,
              source: "server",
              loadedAtMs: Date.now(),
              warning: null,
            };
          if (command === "metadata_search")
            return {
              hits: [
                {
                  database: "analytics",
                  namespace: "public",
                  object: "lookup",
                  column: null,
                  kind: "function",
                  detail: "(value text) → text",
                  path: [
                    id("d", "analytics"),
                    id("n", "analytics", "public"),
                    id("o", "analytics", "public", "", "functions"),
                    functionId(TEXT),
                  ],
                },
              ],
              truncated: false,
              scope: ["analytics"],
              failures: [
                { database: null, group: "roles", message: "Not allowed." },
              ],
            };
          if (
            command === "metadata_object_sql" ||
            command === "metadata_object_definition"
          ) {
            if (state.failScripts) throw state.failScripts;
            if (state.hold)
              await new Promise<void>((resolve) => {
                state.held = resolve;
              });
            const server = String(args.nodeId).startsWith(id("x", "", "", ""));
            const verb =
              command === "metadata_object_definition"
                ? "definition"
                : args.action;
            return {
              sql: `-- ${verb} ${String(args.nodeId).split(unit).slice(-2).join(" ")}\n`,
              title: `${verb} script`,
              // A server role has no database of its own, so the backend names
              // the profile's own database for its console.
              database: server ? "analytics" : "analytics",
            };
          }
          if (command === "execute_query")
            return {
              queryId: args.queryId,
              status: "completed",
              elapsedMs: 1,
              rowsSeen: "0",
              message: "Done",
              session: {
                profileId: args.profileId,
                engine: "postgresql",
                activity: "idle",
                transaction: "none",
                affinity: "clean",
                connected: true,
                queryId: null,
                transactionStartedAt: null,
                capabilities: [],
              },
              result: {
                resultId: String(args.queryId),
                status: "completed",
                sets: [],
                rowsRetained: 0,
                retainedBytes: 0,
                limitReason: null,
              },
              messages: [],
              messagesTruncated: false,
            };
          return null;
        },
      });
    },
    [warehouse, guarded],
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
      (window as any).__objects.calls.filter(
        (call: { command: string }) => call.command === wanted,
      ),
    command,
  );
const row = (page: Page, name: string | RegExp, exact = true) =>
  tree(page).getByRole("treeitem", { name, exact });
const activeTab = (page: Page) =>
  page
    .getByRole("tablist", { name: "SQL tabs" })
    .locator('[aria-selected="true"]');
const editor = (page: Page) => page.locator(".cm-content");

async function openPublic(page: Page, profile = "Warehouse") {
  await connection(page, profile).click();
  await tree(page).getByRole("treeitem", { name: "analytics" }).click();
  await row(page, "public").click();
}

test("groups load only when opened and keep overloads apart", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  // The groups are rows already; their contents are not read until opened.
  await expect(row(page, "functions")).toBeVisible();
  await expect(row(page, "sequences")).toBeVisible();
  const read = async () =>
    (await calls(page, "metadata_children")).map((call: any) => call.parentId);
  const unit = String.fromCharCode(0x1f);
  expect(await read()).not.toContain(
    ["o", "analytics", "public", "", "functions"].join(unit),
  );
  await row(page, "functions").click();
  const overloads = tree(page).getByRole("treeitem", { name: /^lookup/ });
  await expect(overloads).toHaveCount(2);
  await expect(overloads.nth(0)).toContainText("(value integer) → integer");
  await expect(overloads.nth(1)).toContainText("(value text) → text");
  // Only the opened group was read.
  expect(await read()).not.toContain(
    ["o", "analytics", "public", "", "sequences"].join(unit),
  );
});

test("a routine's menu prepares SQL for the overload it was opened on, and runs nothing", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click();
  const second = tree(page).getByRole("treeitem", { name: /\(value text\)/ });
  const menu = page.getByRole("menu", { name: "function lookup" });
  await second.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Show DDL/,
    /Edit SQL/,
    /Drop SQL/,
    /Copy Name/,
  ]);
  await menu.getByRole("menuitem", { name: "Drop SQL" }).click();
  const [request] = await calls(page, "metadata_object_sql");
  expect(request).toMatchObject({
    profileId: "profile-1",
    action: "drop",
    createKind: null,
  });
  expect(String(request.nodeId)).toContain(`=${'"pg_catalog"."text"'}`);
  await expect(activeTab(page)).toHaveAccessibleName("drop script");
  await expect(editor(page)).toContainText("-- drop");
  // Nothing was executed: scripts only open in a console.
  expect(await calls(page, "execute_query")).toEqual([]);
  await expect(page.getByLabel("Query database")).toHaveText(/analytics/);
});

test("the keyboard menu key offers the same menu as the pointer", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click();
  const first = tree(page).getByRole("treeitem", { name: /\(value integer\)/ });
  await first.focus();
  await first.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "function lookup" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Show DDL/,
    /Edit SQL/,
    /Drop SQL/,
    /Copy Name/,
  ]);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("a group offers Create, as a submenu when it holds two kinds", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click({ button: "right" });
  const single = page.getByRole("menu", { name: "group functions" });
  await expect(single.getByRole("menuitem")).toHaveText([
    /Create Function SQL/,
  ]);
  await single.getByRole("menuitem", { name: "Create Function SQL" }).click();
  const [create] = await calls(page, "metadata_object_sql");
  expect(create).toMatchObject({ action: "create", createKind: "function" });

  await row(page, "types").click({ button: "right" });
  const types = page.getByRole("menu", { name: "group types" });
  await types.getByRole("menuitem", { name: "Create SQL" }).click();
  const kinds = page.getByRole("menu", { name: "Create SQL" });
  await expect(kinds.getByRole("menuitem")).toHaveText([
    /Composite Type/,
    /Range Type/,
  ]);
  await kinds.getByRole("menuitem", { name: "Range Type" }).click();
  expect(await calls(page, "metadata_object_sql")).toHaveLength(2);
  expect((await calls(page, "metadata_object_sql"))[1]).toMatchObject({
    action: "create",
    createKind: "rangeType",
  });
});

test("double-clicking an object opens its definition, and a table still opens its rows", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click();
  await tree(page)
    .getByRole("treeitem", { name: /\(value integer\)/ })
    .dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("definition script");
  expect(await calls(page, "metadata_object_definition")).toHaveLength(1);
  expect(await calls(page, "execute_query")).toEqual([]);

  await row(page, "orders").dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("public.orders");
  await expect
    .poll(async () => (await calls(page, "execute_query")).length)
    .toBe(1);
});

test("a server role is routed by the backend and has no table actions", async ({
  page,
}) => {
  await native(page);
  await connection(page, "Warehouse").click();
  await row(page, "roles").click();
  await row(page, /^reader/, false).dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("definition script");
  await expect(page.getByLabel("Query database")).toHaveText(/analytics/);
  await row(page, /^reader/, false).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "role reader" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Show DDL/,
    /Edit SQL/,
    /Drop SQL/,
    /Copy Name/,
  ]);
  await page.keyboard.press("Escape");
  // A predefined role is shown, but offers neither edit nor drop.
  await row(page, /^pg_monitor/, false).click({ button: "right" });
  await expect(
    page.getByRole("menu", { name: "role pg_monitor" }).getByRole("menuitem"),
  ).toHaveText([/Show DDL/, /Copy Name/]);
});

test("a read-only profile hides every script that changes an object", async ({
  page,
}) => {
  await native(page);
  await openPublic(page, "Guarded");
  await row(page, "functions").click();
  const first = tree(page).getByRole("treeitem", { name: /\(value integer\)/ });
  await first.click({ button: "right" });
  await expect(
    page.getByRole("menu", { name: "function lookup" }).getByRole("menuitem"),
  ).toHaveText([/Show DDL/, /Copy Name/]);
  await page.keyboard.press("Escape");
  // A group has nothing left to offer, so it has no menu at all.
  await row(page, "sequences").click({ button: "right" });
  await expect(page.getByRole("menu")).toBeHidden();
  // Reading a definition is still allowed.
  await first.dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("definition script");
});

test("a reply that arrives after a refresh opens nothing", async ({ page }) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click();
  const first = tree(page).getByRole("treeitem", { name: /\(value integer\)/ });
  const tabsBefore = await page
    .getByRole("tablist", { name: "SQL tabs" })
    .getByRole("tab")
    .count();
  await page.evaluate(() => ((window as any).__objects.hold = true));
  await first.click({ button: "right" });
  await page
    .getByRole("menu", { name: "function lookup" })
    .getByRole("menuitem", { name: "Drop SQL" })
    .click();
  await expect
    .poll(async () => (await calls(page, "metadata_object_sql")).length)
    .toBe(1);
  // The tree is refreshed while the script is still being prepared.
  await connection(page, "Warehouse").click({ button: "right" });
  await page
    .getByRole("menu", { name: /^Connection / })
    .getByRole("menuitem", { name: "Refresh", exact: true })
    .click();
  await page.evaluate(() => (window as any).__objects.held?.());
  await page.waitForTimeout(150);
  await expect(
    page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab"),
  ).toHaveCount(tabsBefore);
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("a failed script request is reported without opening a tab", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await row(page, "functions").click();
  const first = tree(page).getByRole("treeitem", { name: /\(value integer\)/ });
  await page.evaluate(
    () =>
      ((window as any).__objects.failScripts =
        "The object no longer exists or cannot be read."),
  );
  await first.dblclick();
  await expect(page.getByRole("alert")).toContainText("no longer exists");
  await expect(
    page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab"),
  ).toHaveCount(1);
});

test("search shows object hits with their signature and reports a group it could not read", async ({
  page,
}) => {
  await native(page);
  await openPublic(page);
  await page.getByLabel("Search objects").fill("lookup");
  await expect(
    page.getByRole("button", {
      name: /analytics\.public\.lookup \(value text\) → text/,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("Could not search roles: Not allowed."),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /analytics\.public\.lookup \(value text\)/ })
    .click();
  await expect(
    tree(page).getByRole("treeitem", { name: /\(value text\)/ }),
  ).toHaveAttribute("aria-selected", "true");
});
