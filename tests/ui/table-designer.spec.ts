import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const orders = JSON.parse(
  readFileSync(
    new URL("../fixtures/designer/postgres-orders.json", import.meta.url),
    "utf8",
  ),
);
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
  options: { changedOnApply?: boolean; dropWarnings?: boolean } = {},
) {
  await page.addInitScript(
    ({ profiles, orders, options }) => {
      const unit = String.fromCharCode(0x1f);
      const id = (...parts: string[]) => parts.join(unit);
      const state = {
        calls: [] as { command: string; [key: string]: unknown }[],
        structureReads: 0,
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
              id: id("d", "sonicdb"),
              kind: "database",
              name: "sonicdb",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("d", "sonicdb"))
          return [
            {
              id: id("n", "sonicdb", "designer_fixture"),
              kind: "namespace",
              name: "designer_fixture",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("n", "sonicdb", "designer_fixture"))
          return [
            {
              id: id("t", "sonicdb", "designer_fixture", "orders"),
              kind: "table",
              name: "orders",
              detail: "",
              expandable: true,
              capabilities: caps,
            },
          ];
        return [];
      };
      const session = (profileId: unknown) => ({
        profileId,
        engine: "postgresql",
        activity: "idle",
        transaction: "none",
        affinity: "clean",
        connected: true,
        queryId: null,
        transactionStartedAt: null,
        capabilities: [],
      });
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            state.calls.push({ command, ...args });
            if (command === "plugin:event|listen") return args.handler;
            if (command === "list_connections") return profiles;
            if (command === "metadata_search_path") return ["designer_fixture"];
            if (command === "metadata_children")
              return {
                nodes: listing(args.parentId ?? null),
                truncated: false,
                source: "server",
                loadedAtMs: Date.now(),
                warning: null,
              };
            if (command === "metadata_column_types")
              return ["bigint", "integer", "text", "timestamp with time zone"];
            if (command === "metadata_table_structure") {
              state.structureReads++;
              return options.changedOnApply && state.structureReads > 1
                ? { ...orders, comment: "Changed elsewhere" }
                : orders;
            }
            if (command === "query_safety")
              return options.dropWarnings &&
                /DROP COLUMN/.test(String(args.sql))
                ? ["alterDrop"]
                : [];
            if (command === "execute_query")
              return {
                queryId: args.queryId,
                status: "completed",
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Done",
                session: session(args.profileId),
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
            if (command === "session_snapshot") return session(args.profileId);
            return null;
          },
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

test("New Table previews CREATE TABLE and Open in Console runs nothing", async ({
  page,
}) => {
  await native(page);
  await openSchema(page);
  await row(page, "designer_fixture").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Table…" }).click();
  const dialog = page.getByRole("dialog", {
    name: "New table in designer_fixture",
  });
  await expect(dialog.getByLabel("Problems")).toContainText("Name the table.");
  await dialog.getByLabel("Table name").fill("invoices");
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 2 name").fill("total");
  await dialog.getByLabel("Column 2 type").fill("numeric(12,2)");
  await dialog.getByLabel("Column 2 not null").check();
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    'CREATE TABLE "designer_fixture"."invoices" (\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    "total" numeric(12,2) NOT NULL,\n    PRIMARY KEY ("id")\n);\n',
  );
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Create table invoices");
  await expect(page.locator(".cm-content")).toContainText(
    'CREATE TABLE "designer_fixture"."invoices"',
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Modify Table shows only the changes, keeping a rename a rename", async ({
  page,
}) => {
  await native(page);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table orders" });
  await expect(dialog.getByLabel("SQL preview")).toHaveText("-- No changes.");
  await expect(dialog.getByRole("button", { name: "Execute" })).toBeDisabled();
  await dialog.getByLabel("Column 3 name").fill("state");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    'ALTER TABLE "designer_fixture"."orders" RENAME COLUMN "Status" TO "state";\n',
  );
  const [read] = await calls(page, "metadata_table_structure");
  expect(read).toMatchObject({ profileId: "profile-1" });
});

test("a read-only connection offers no designer", async ({ page }) => {
  await native(page);
  await openSchema(page, "Guarded");
  await row(page, "designer_fixture").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "New Table…" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await row(page, "orders").click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Modify Table…" }),
  ).toHaveCount(0);
});

async function modify(page: Page, options: Parameters<typeof native>[1] = {}) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  return page.getByRole("dialog", { name: "Modify table orders" });
}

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

test("dropping a column asks before it runs", async ({ page }) => {
  const dialog = await modify(page, { dropWarnings: true });
  await dialog.getByLabel("Column 5 name").click();
  await dialog.getByRole("button", { name: "Remove column" }).click();
  await expect(dialog.getByLabel("Warnings")).toContainText(
    'Dropping column "note" deletes its data.',
  );
  await dialog.getByRole("button", { name: "Execute" }).click();
  const confirm = page.getByRole("dialog", { name: "Run dangerous SQL?" });
  await expect(confirm).toContainText("ALTER TABLE … DROP");
  expect(await calls(page, "execute_query")).toEqual([]);
  await confirm.getByRole("button", { name: "Run anyway" }).click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  expect((await calls(page, "execute_query"))[0]).toMatchObject({
    dangerousConfirmed: true,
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

test("closing with changes asks first; Escape without changes just closes", async ({
  page,
}) => {
  const dialog = await modify(page);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await row(page, "orders").focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Modify Table…" }).press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Table comment").fill("Mine");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const discard = dialog.getByRole("alertdialog", { name: "Discard changes?" });
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog.getByLabel("Table comment")).toHaveValue("Mine");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await discard.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).not.toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
});

const clickhouseEvents = JSON.parse(
  readFileSync(
    new URL("../fixtures/designer/clickhouse-events.json", import.meta.url),
    "utf8",
  ),
);
const clicks = {
  ...base,
  engine: "clickhouse",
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
  await page.addInitScript(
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
              id: id("d", "designer_fixture"),
              kind: "database",
              name: "designer_fixture",
              detail: "",
              expandable: true,
            },
          ];
        if (parent === id("d", "designer_fixture"))
          return [
            {
              id: id("t", "designer_fixture", "events"),
              kind: "table",
              name: "events",
              detail: "MergeTree",
              expandable: true,
              capabilities: caps,
            },
          ];
        return [];
      };
      Object.assign(window, {
        __designer: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            state.calls.push({ command, ...args });
            if (command === "plugin:event|listen") return args.handler;
            if (command === "list_connections") return [profile];
            if (command === "metadata_children")
              return {
                nodes: listing(args.parentId ?? null),
                truncated: false,
                source: "server",
                loadedAtMs: Date.now(),
                warning: null,
              };
            if (command === "metadata_column_types")
              return ["DateTime", "String", "UInt64"];
            if (command === "metadata_table_structure") return events;
            return null;
          },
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
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table events" });
  await expect(dialog.getByLabel("Column 2 name")).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 not null")).toHaveCount(0);
  await expect(dialog.getByLabel("Fixed clause")).toContainText(
    "ORDER BY (id, at)",
  );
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

test("New Table on a ClickHouse database previews CREATE TABLE with its engine", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Table…" }).click();
  const dialog = page.getByRole("dialog", {
    name: "New table in designer_fixture",
  });
  await dialog.getByLabel("Table name").fill("sessions");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    "CREATE TABLE `designer_fixture`.`sessions`\n(\n    `id` UInt64\n)\nENGINE = MergeTree\nORDER BY id;\n",
  );
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await dialog.getByLabel("ORDER BY").fill("");
  await expect(dialog.getByLabel("Problems")).toContainText(
    "A MergeTree table needs ORDER BY",
  );
});
