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
  await installNativeMock(
    page,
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
        primaryKey: false,
        id: id("o", ...scope, name),
        kind: "group" as const,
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
      const listing = (parent: string | null) => {
        if (parent === null)
          return [
            {
              primaryKey: false,
              id: id("d", "analytics"),
              kind: "database" as const,
              name: "analytics",
              detail: "queries run here",
              expandable: true,
            },
          ];
        if (parent === id("d", "analytics"))
          return [
            {
              primaryKey: false,
              id: id("n", "analytics", "public"),
              kind: "namespace" as const,
              name: "public",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("n", "analytics", "public"))
          return [
            group("functions", ["analytics", "public", ""], ["function"]),
            group("sequences", ["analytics", "public", ""], ["sequence"]),
          ];
        if (parent === id("o", "analytics", "public", "", "functions"))
          return [
            {
              primaryKey: false,
              id: functionId(INT),
              kind: "function" as const,
              name: "lookup",
              detail: "(value integer) → integer",
              expandable: false,
              capabilities: caps(),
            },
            {
              primaryKey: false,
              id: functionId(TEXT),
              kind: "function" as const,
              name: "lookup",
              detail: "(value text) → text",
              expandable: false,
              capabilities: caps(),
            },
          ];
        return [];
      };
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
        },
      });
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => profiles,
            metadata_search_path: () => ["public"],
            metadata_refresh: () => {},
            metadata_children: (args) => ({
              nodes: listing(args.parentId ?? null),
              truncated: false,
              source: "server" as const,
              loadedAtMs: Date.now(),
              warning: null,
            }),
            metadata_object_definition: ({ nodeId }) => ({
              sql: "-- definition " + nodeId,
              title: "definition script",
              database: "analytics",
            }),
          },
          { plugins: { "plugin:event|listen": () => 1 } },
        ),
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
const row = (page: Page, name: string | RegExp, exact = true) =>
  tree(page).getByRole("treeitem", { name, exact });
const activeTab = (page: Page) =>
  page
    .getByRole("tablist", { name: "SQL tabs" })
    .locator('[aria-selected="true"]');

async function openPublic(page: Page, profile = "Warehouse") {
  await connection(page, profile).click();
  await tree(page).getByRole("treeitem", { name: "analytics" }).click();
  await row(page, "public").click();
}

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
  ).toHaveText([/Show DDL/, /Copy name/]);
  await page.keyboard.press("Escape");
  // A group has nothing left to offer, so it has no menu at all.
  await row(page, "sequences").click({ button: "right" });
  await expect(page.getByRole("menu")).toBeHidden();
  // Reading a definition is still allowed.
  await first.dblclick();
  await expect(activeTab(page)).toHaveAccessibleName("definition script");
});
