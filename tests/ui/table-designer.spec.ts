import type { TableStructure } from "../../src/ipc/generated/TableStructure";
import type { SessionSnapshot } from "../../src/ipc/generated/SessionSnapshot";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const orders: TableStructure = JSON.parse(
  readFileSync(
    new URL("../fixtures/designer/postgres-orders.json", import.meta.url),
    "utf8",
  ),
);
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
  database: "sonicdb",
  targetKey: "route-1",
  readOnly: false,
};
const guarded = {
  ...base,
  id: "profile-2",
  name: "Guarded",
  host: "guarded.example.test",
  database: "sonicdb",
  targetKey: "route-2",
  readOnly: true,
};

/** The native boundary: a schema holding orders, its structure, and a console that records what it runs. */
async function native(
  page: Page,
  options: {
    changedOnApply?: boolean;
    failStructure?: boolean;
    dropWarnings?: boolean;
    failFirst?: "server" | "transport";
    holdFirst?: boolean;
  } = {},
) {
  await installNativeMock(
    page,
    ({ profiles, orders, options }) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const state = {
        calls: [] as { command: string; [key: string]: unknown }[],
        structureReads: 0,
        release: null as (() => void) | null,
      };
      const caps = {
        createKinds: [],
        showDdl: true,
        editSql: true,
        dropSql: true,
        designTable: true,
      };
      const listing = (parent: string | null) => {
        if (parent === null)
          return [
            {
              primaryKey: false,
              id: id("d", "sonicdb"),
              kind: "database" as const,
              name: "sonicdb",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("d", "sonicdb"))
          return [
            {
              primaryKey: false,
              id: id("n", "sonicdb", "designer_fixture"),
              kind: "namespace" as const,
              name: "designer_fixture",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("n", "sonicdb", "designer_fixture"))
          return [
            {
              primaryKey: false,
              id: id("t", "sonicdb", "designer_fixture", "orders"),
              kind: "table" as const,
              name: "orders",
              detail: "",
              expandable: true,
              capabilities: caps,
            },
          ];
        if (parent === id("t", "sonicdb", "designer_fixture", "orders"))
          return orders.columns.map((column) => ({
            primaryKey: false,
            id: id("c", "sonicdb", "designer_fixture", "orders", column.name),
            kind: "column" as const,
            name: column.name,
            detail: column.dataType,
            expandable: false,
          }));
        return [];
      };
      const session = (profileId: string): SessionSnapshot => ({
        currentDatabase: null,
        searchPath: null,
        profileId,
        engine: "postgresql" as const,
        activity: "idle" as const,
        transaction: "none" as const,
        affinity: "clean" as const,
        connected: true,
        queryId: null,
        transactionStartedAt: null,
        capabilities: [],
      });
      const sessions: Record<string, SessionSnapshot> = {};
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => profiles,
              metadata_search_path: () => ["designer_fixture"],
              metadata_children: (args) => ({
                nodes: listing(args.parentId ?? null),
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              }),
              metadata_column_types: () => [
                "bigint",
                "integer",
                "text",
                "timestamp with time zone",
              ],
              metadata_table_structure: () => {
                state.structureReads++;
                if (options.failStructure && state.structureReads === 1)
                  throw new Error("Structure lookup failed.");
                return options.changedOnApply && state.structureReads > 1
                  ? { ...orders, comment: "Changed elsewhere" }
                  : orders;
              },
              query_safety: (args) =>
                options.dropWarnings && /DROP COLUMN/.test(String(args.sql))
                  ? ["alterDrop"]
                  : [],
              execute_query: async (args) => {
                sessions[args.tabId] = session(args.profileId);
                const firstFailure =
                  options.failFirst &&
                  state.calls.filter((call) => call.command === "execute_query")
                    .length === 1;
                if (firstFailure && options.holdFirst)
                  await new Promise<void>((resolve) => {
                    state.release = resolve;
                  });
                if (firstFailure && options.failFirst === "transport")
                  throw new Error("The connection was closed.");
                return {
                  analysisAvailable: false,
                  queryId: args.queryId,
                  status: firstFailure
                    ? ("failed" as const)
                    : ("completed" as const),
                  elapsedMs: 1,
                  rowsSeen: "0",
                  message: firstFailure
                    ? "Permission denied for table orders."
                    : "Done",
                  session: session(args.profileId),
                  result: {
                    tableNodeId: null,
                    resultId: String(args.queryId),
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
              session_snapshot: ({ tabId }) => sessions[tabId] ?? null,
            },
            {
              plugins: { "plugin:event|listen": (args) => args.handler },
              onInvoke: (command, args) => {
                state.calls.push({ command, ...args });
              },
            },
          ),
        },
      });
    },
    { profiles: [warehouse, guarded], orders, options },
  );
  await page.goto("/");
}

const tree = (page: Page) =>
  page.getByRole("tree", { name: "Connections and objects" });
const row = (page: Page, name: string) =>
  tree(page).getByRole("treeitem", { name, exact: true });
const calls = (page: Page, command: string) =>
  page.evaluate(
    (wanted) =>
      (window as any).__designer.calls.filter(
        (call: any) => call.command === wanted,
      ),
    command,
  );
const activeTab = (page: Page) =>
  page
    .getByRole("tablist", { name: "SQL tabs" })
    .locator('[aria-selected="true"]');

async function openSchema(page: Page, profile = "Warehouse") {
  await tree(page)
    .locator(".connection-node")
    .filter({
      has: page.locator("strong", { hasText: new RegExp(`^${profile}$`) }),
    })
    .click();
  await row(page, "sonicdb").click();
  await row(page, "designer_fixture").click();
}

test("a read-only connection offers no designer", async ({ page }) => {
  await native(page);
  await openSchema(page, "Guarded");
  await row(page, "designer_fixture").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "New table…" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await row(page, "orders").click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Modify table…" }),
  ).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Add column…" })).toHaveCount(
    0,
  );
});

async function modify(page: Page, options: Parameters<typeof native>[1] = {}) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify table…" }).click();
  return page.getByRole("dialog", { name: "Modify table orders" });
}

function designerErrorColor(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--error-text)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
}

test("declining dangerous SQL restores the edited draft without running it", async ({
  page,
}) => {
  const dialog = await modify(page, { dropWarnings: true });
  await dialog
    .getByRole("button", { name: "Remove column 5", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  const confirmation = page.getByRole("dialog", {
    name: 'Drop column "note"?',
  });
  await confirmation
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Warnings")).toContainText(
    'Dropping column "note"',
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Execute runs the displayed script once in a new console", async ({
  page,
}) => {
  const dialog = await modify(page);
  await dialog.getByLabel("Table comment").fill("Customer orders, 2026");
  const sql = await dialog.getByLabel("SQL preview").textContent();
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Modify table orders");
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  expect((await calls(page, "execute_query"))[0]).toMatchObject({
    profileId: "profile-1",
    sql,
  });
});

test("a table that changed since the dialog read it opens nothing", async ({
  page,
}) => {
  const dialog = await modify(page, { changedOnApply: true });
  await dialog.getByLabel("Table comment").fill("Mine");
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "The table changed after this dialog read it.",
  );
  await expect(dialog.getByRole("alert")).toHaveCSS(
    "color",
    await designerErrorColor(page),
  );
  await expect(dialog.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expect(
    page
      .getByRole("tablist", { name: "SQL tabs" })
      .getByRole("tab", { name: "Modify table orders" }),
  ).toHaveCount(0);
  expect(await calls(page, "execute_query")).toEqual([]);
  await dialog.getByRole("button", { name: "Reload" }).click();
  await expect(dialog.getByLabel("Table comment")).toHaveValue(
    "Changed elsewhere",
  );
});

const clickhouseEvents: TableStructure = JSON.parse(
  readFileSync(
    new URL("../fixtures/designer/clickhouse-events.json", import.meta.url),
    "utf8",
  ),
);
const clicks = {
  ...base,
  engine: "clickhouse" as const,
  port: 8123,
  id: "profile-3",
  name: "Clicks",
  host: "ch.example.test",
  database: "default",
  targetKey: "route-3",
  readOnly: false,
};

/** A ClickHouse server: databases hold tables directly, and one table is designable. */
async function nativeClickHouse(page: Page) {
  await installNativeMock(
    page,
    ({ profile, events }) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const state = {
        calls: [] as { command: string; [key: string]: unknown }[],
      };
      const caps = {
        createKinds: [],
        showDdl: true,
        editSql: true,
        dropSql: true,
        designTable: true,
      };
      const listing = (parent: string | null) => {
        if (parent === null)
          return [
            {
              primaryKey: false,
              id: id("d", "designer_fixture"),
              kind: "database" as const,
              name: "designer_fixture",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("d", "designer_fixture"))
          return [
            {
              primaryKey: false,
              id: id("t", "designer_fixture", "events"),
              kind: "table" as const,
              name: "events",
              detail: "MergeTree",
              expandable: true,
              capabilities: caps,
            },
          ];
        if (parent === id("t", "designer_fixture", "events"))
          return events.columns.map((column) => ({
            primaryKey: false,
            id: id("c", "designer_fixture", "events", column.name),
            kind: "column" as const,
            name: column.name,
            detail: column.dataType,
            expandable: false,
          }));
        return [];
      };
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => [profile],
              metadata_children: (args) => ({
                nodes: listing(args.parentId ?? null),
                truncated: false,
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              }),
              metadata_column_types: () => ["DateTime", "String", "UInt64"],
              metadata_table_structure: () => events,
            },
            {
              plugins: { "plugin:event|listen": (args) => args.handler },
              onInvoke: (command, args) => {
                state.calls.push({ command, ...args });
              },
            },
          ),
        },
      });
    },
    { profile: clicks, events: clickhouseEvents },
  );
  await page.goto("/");
}

test("ClickHouse locks key columns, places a new column and warns it is not atomic", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click();
  await row(page, "events MergeTree").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table events" });
  await expect(dialog.getByLabel("Column 2 name")).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 not null")).toHaveCount(0);
  await expect(dialog.getByLabel("Fixed clause")).toContainText(
    "ORDER BY (id, at)",
  );
  await expect(dialog.getByText(/Use Nullable\(T\).*Engine tab/)).toBeVisible();
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await expect(dialog.getByText(/choose New query console/)).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Open in Console" }),
  ).toBeDisabled();
  await dialog.getByRole("tab", { name: /Columns/ }).click();
  await dialog.getByLabel("Column 4 name").click();
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 5 name").fill("user_agent");
  await dialog.getByLabel("Column 5 type").fill("String");
  await dialog.getByLabel("Table comment").fill("Click stream v2");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    "ALTER TABLE `designer_fixture`.`events` ADD COLUMN `user_agent` String AFTER `payload`;\n" +
      "ALTER TABLE `designer_fixture`.`events` MODIFY COMMENT 'Click stream v2';\n",
  );
  await expect(dialog.getByLabel("Warnings")).toContainText(
    "ClickHouse applies each statement on its own.",
  );
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await expect(dialog.getByLabel("Engine clause")).toContainText("MergeTree");
  await dialog.getByRole("tab", { name: "Indexes" }).click();
  await expect(dialog.getByLabel("Index type").first()).toHaveValue(
    "tokenbf_v1(512, 3, 0)",
  );
});

test("Drop column previews dependencies and uses a targeted confirmation", async ({
  page,
}) => {
  await native(page, { dropWarnings: true });
  await openSchema(page);
  await row(page, "orders").locator(".explorer-twisty").click();
  await tree(page)
    .getByRole("treeitem", { name: /^note / })
    .click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Drop column…" }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "Drop column…" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Drop column note from orders",
  });
  await expect(dialog.getByRole("tablist")).toHaveCount(0);
  await expect(dialog.getByLabel("Objects to remove")).toContainText(
    "orders_note_unique",
  );
  await expect(dialog.getByLabel("Objects to remove")).toContainText(
    "orders_note_pattern_idx",
  );
  await dialog
    .getByRole("button", { name: "Drop column", exact: true })
    .click();
  const confirm = page.getByRole("dialog", { name: 'Drop column "note"?' });
  await expect(confirm).toContainText("designer_fixture.orders");
  await expect(confirm).toContainText("orders_note_unique");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
  await dialog
    .getByRole("button", { name: "Drop column", exact: true })
    .click();
  await confirm
    .getByRole("button", { name: "Drop column", exact: true })
    .click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
});
