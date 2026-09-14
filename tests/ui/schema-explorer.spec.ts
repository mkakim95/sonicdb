import { expect, test, type Page } from "@playwright/test";

/** U+001F, the node-id separator the backend encodes. */
const UNIT = String.fromCharCode(0x1f);
const PUBLIC = `n${UNIT}public`;
const ORDERS = `t${UNIT}public${UNIT}orders`;

const profile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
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
  await page.addInitScript((only) => {
    const unit = String.fromCharCode(0x1f);
    const state = {
      calls: [] as { parentId: string | null; refresh: boolean }[],
      refreshes: 0,
      failNode: "",
      truncated: false,
      extraTable: false,
    };
    Object.assign(window, { __metadataTest: state });
    Object.assign(window, { isTauri: true });
    const reply = (nodes: unknown[], truncated = false) => ({
      nodes,
      truncated,
      source: "server",
      loadedAtMs: 1_757_000_000_000,
      warning: null,
    });
    const listing = (parentId: string | null) => {
      if (parentId === null)
        return reply([
          {
            id: `n${unit}public`,
            kind: "namespace",
            name: "public",
            detail: "",
            expandable: true,
          },
          {
            id: `n${unit}sales`,
            kind: "namespace",
            name: "sales",
            detail: "",
            expandable: true,
          },
        ]);
      if (parentId === `n${unit}public`)
        return reply(
          [
            {
              id: `t${unit}public${unit}orders`,
              kind: "table",
              name: "orders",
              detail: "",
              expandable: true,
            },
            ...(state.extraTable
              ? [
                  {
                    id: `t${unit}public${unit}shipments`,
                    kind: "table",
                    name: "shipments",
                    detail: "",
                    expandable: true,
                  },
                ]
              : []),
          ],
          state.truncated,
        );
      if (parentId === `t${unit}public${unit}orders`)
        return reply([
          {
            id: `c${unit}public${unit}orders${unit}id`,
            kind: "column",
            name: "id",
            detail: "int4",
            expandable: false,
          },
        ]);
      return reply([]);
    };
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "list_connections") return [only];
          if (command === "metadata_children") {
            const parentId = (args.parentId as string | null) ?? null;
            state.calls.push({ parentId, refresh: !!args.refresh });
            if (state.failNode && parentId === state.failNode)
              throw "Could not reach db.example.test.";
            return listing(parentId);
          }
          if (command === "metadata_search") {
            const term = String(args.term ?? "");
            return {
              hits: "orders".includes(term)
                ? [
                    {
                      namespace: "public",
                      object: "orders",
                      column: "id",
                      kind: "column",
                    },
                  ]
                : [],
              truncated: false,
            };
          }
          if (command === "metadata_refresh") {
            state.refreshes++;
            return null;
          }
          return null;
        },
      },
    });
  }, profile);
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption(profile.id);
}

const tree = (page: Page) => page.getByRole("tree", { name: "Schema objects" });
const calls = (page: Page) =>
  page.evaluate(() => (window as any).__metadataTest.calls);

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
  await expect(objects.getByRole("treeitem", { name: "public" })).toBeVisible();
  await expect(objects.getByRole("treeitem", { name: "sales" })).toBeVisible();

  await objects.getByRole("treeitem", { name: "public" }).click();
  const orders = objects.getByRole("treeitem", { name: "orders" });
  await expect(orders).toBeVisible();
  await expect(orders).toHaveAttribute("aria-level", "2");
  // Only the opened namespace was read; its sibling was left alone.
  expect(await calls(page)).toEqual([
    { parentId: null, refresh: false },
    { parentId: PUBLIC, refresh: false },
  ]);

  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(orders).toBeHidden();
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(orders).toBeVisible();
  // Collapsing keeps what was loaded, so reopening costs no IPC.
  expect(await calls(page)).toHaveLength(2);
});

test("shows the per-node cap and points at search", async ({ page }) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__metadataTest.truncated = true;
  });
  await tree(page).getByRole("treeitem", { name: "public" }).click();
  await expect(page.getByText(/Use search/)).toBeVisible();
});

test("reveals a searched column by opening its ancestors", async ({ page }) => {
  await native(page);
  await page.getByRole("searchbox", { name: "Search objects" }).fill("orders");
  const hit = page.getByRole("button", { name: "public.orders.id" });
  await expect(hit).toBeVisible();
  await hit.click();
  const column = tree(page).getByRole("treeitem", { name: "id" });
  await expect(column).toBeVisible();
  await expect(column).toHaveAttribute("aria-selected", "true");
  await expect(column).toHaveAttribute("aria-level", "3");
});

test("refresh discards the cached tree and loads it from the server again", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(objects.getByRole("treeitem", { name: "orders" })).toBeVisible();

  await page.evaluate(() => {
    (window as any).__metadataTest.extraTable = true;
  });
  await page.getByRole("button", { name: "Refresh objects" }).click();
  await expect(
    objects.getByRole("treeitem", { name: "shipments" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__metadataTest.refreshes),
  ).toBe(1);
  // Every reload after the discard bypasses the cache.
  expect((await calls(page)).slice(2)).toEqual([
    { parentId: null, refresh: true },
    { parentId: PUBLIC, refresh: true },
  ]);
});

test("reports an unreachable server on the node and retries it", async ({
  page,
}) => {
  await native(page);
  const objects = tree(page);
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
  await objects.getByRole("treeitem", { name: "public" }).click();
  await expect(objects.getByRole("treeitem", { name: "orders" })).toBeVisible();
  expect(
    (await calls(page)).map((call: { parentId: string }) => call.parentId),
  ).not.toContain(ORDERS);

  await objects.getByRole("treeitem", { name: "orders" }).click();
  await expect(objects.getByRole("treeitem", { name: "int4" })).toBeVisible();
  expect(
    (await calls(page)).map((call: { parentId: string }) => call.parentId),
  ).toContain(ORDERS);
});
