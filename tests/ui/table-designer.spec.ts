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

async function newTable(page: Page) {
  await native(page);
  await openSchema(page);
  await row(page, "designer_fixture").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New Table…" }).click();
  return page.getByRole("dialog", { name: "New table in designer_fixture" });
}

test("aligns the SQL preview title with its controls on wide and narrow screens", async ({
  page,
}) => {
  const dialog = await newTable(page);
  await dialog.getByLabel("Table name").fill("invoices");
  const title = dialog.getByRole("heading", { name: "SQL preview" });
  const copy = dialog.getByRole("button", { name: "Copy SQL" });
  const centerY = (element: typeof title) =>
    element.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return box.top + box.height / 2;
    });

  for (const width of [1200, 480]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of ["Collapse", "Expand"]) {
      const toggle = dialog.getByRole("button", { name, exact: true });
      await title.scrollIntoViewIfNeeded();
      const titleY = await centerY(title);
      expect(Math.abs(titleY - (await centerY(toggle)))).toBeLessThanOrEqual(1);
      expect(Math.abs(titleY - (await centerY(copy)))).toBeLessThanOrEqual(1);
      await toggle.click();
    }
  }
});

test("New Table starts at its name, edits the key in the grid and Open in Console runs nothing", async ({
  page,
}) => {
  const dialog = await newTable(page);
  const preview = dialog.getByLabel("SQL preview");
  await expect(dialog.getByLabel("Table name")).toBeFocused();
  await expect(dialog.getByLabel("Problems")).toHaveCount(0);
  await expect(preview).toHaveText("-- Enter a table name to see the SQL.");
  await expect(
    dialog.getByRole("button", { name: "Create table", exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 primary key")).toBeChecked();
  await expect(dialog.getByLabel("Column 1 not null")).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 default")).toHaveAttribute(
    "placeholder",
    "Identity (auto-increment)",
  );
  await expect(
    dialog.getByRole("tab", { name: "Keys 1", exact: true }),
  ).toBeVisible();
  await dialog.getByLabel("Table name").fill("invoices");
  await dialog.getByLabel("Column 1 name").press("Enter");
  await expect(dialog.getByLabel("Column 2 name")).toBeFocused();
  await dialog.getByLabel("Column 2 name").fill("total");
  await dialog.getByLabel("Column 2 type").fill("numeric(12,2)");
  await dialog.getByLabel("Column 2 not null").check();
  await expect(preview).toHaveText(
    'CREATE TABLE "designer_fixture"."invoices" (\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    "total" numeric(12,2) NOT NULL,\n    PRIMARY KEY ("id")\n);\n',
  );
  await dialog.getByLabel("Column 2 primary key").check();
  await dialog
    .getByRole("button", { name: "Move column 2 up", exact: true })
    .click();
  await expect(preview).toHaveText(
    'CREATE TABLE "designer_fixture"."invoices" (\n    "total" numeric(12,2) NOT NULL,\n    "id" bigint GENERATED ALWAYS AS IDENTITY,\n    PRIMARY KEY ("id", "total")\n);\n',
  );
  await dialog.getByLabel("Column 2 primary key").uncheck();
  await dialog.getByLabel("Column 1 primary key").uncheck();
  await expect(preview).not.toContainText("PRIMARY KEY");
  await expect(
    dialog.getByRole("tab", { name: "Keys", exact: true }),
  ).toBeVisible();
  await dialog
    .getByRole("button", { name: "Remove column 1", exact: true })
    .click();
  await expect(dialog.getByLabel("Column 2 name")).toHaveCount(0);
  await expect(dialog.getByLabel("Column 1 name")).toHaveValue("id");
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Create table invoices");
  await expect(page.locator(".cm-content")).toContainText(
    'CREATE TABLE "designer_fixture"."invoices"',
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("New Table flags a cleared name and Problems lead to their fields", async ({
  page,
}) => {
  const dialog = await newTable(page);
  const name = dialog.getByLabel("Table name");
  await name.fill("invoices");
  await name.fill("");
  await expect(dialog.getByLabel("Problems")).toContainText("Name the table.");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByLabel("SQL preview")).toContainText(
    'CREATE TABLE "designer_fixture"."invoices"',
  );
  await expect(dialog.getByText(/Showing the last valid SQL/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy SQL" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Collapse", exact: true }).click();
  await expect(dialog.getByLabel("SQL preview")).toBeHidden();
  await dialog.getByRole("button", { name: "Expand", exact: true }).click();
  await dialog.getByLabel("Column 1 name").fill("");
  await dialog
    .getByRole("button", { name: "Name the column.", exact: true })
    .click();
  await expect(dialog.getByLabel("Column 1 name")).toBeFocused();
  await dialog.getByLabel("Column 1 name").fill("id");
  await dialog.getByRole("tab", { name: "Keys 1", exact: true }).click();
  await dialog.getByRole("button", { name: "Add unique key" }).click();
  await dialog.getByRole("tab", { name: "Columns 1", exact: true }).click();
  await dialog
    .getByRole("button", { name: "Choose at least one column.", exact: true })
    .click();
  await expect(
    dialog.getByRole("tab", { name: "Keys 2", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await dialog
    .getByRole("button", { name: "Name the table.", exact: true })
    .click();
  await expect(name).toBeFocused();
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
  await expect(page.getByRole("menuitem", { name: "Add column…" })).toHaveCount(
    0,
  );
});

async function modify(page: Page, options: Parameters<typeof native>[1] = {}) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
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

test("Modify Table only marks a generated column or constraint drop as dangerous", async ({
  page,
}) => {
  const dialog = await modify(page);
  const execute = dialog.getByRole("button", { name: "Execute", exact: true });
  const sql = dialog.getByLabel("SQL preview");
  await dialog.getByLabel("Table comment").fill("Do not DROP CONSTRAINT here");
  await expect(execute).toHaveClass("primary-button");
  await dialog.getByRole("tab", { name: "Checks 1", exact: true }).click();
  await dialog
    .getByLabel("Check name", { exact: true })
    .fill("orders_total_renamed");
  await expect(sql).toContainText("RENAME CONSTRAINT");
  await expect(execute).toHaveClass("primary-button");
  const expression = dialog.getByLabel("Check expression", { exact: true });
  await expression.fill("total >= 1::numeric");
  await expect(sql).toContainText('DROP CONSTRAINT "orders_total_check"');
  await expect(execute).toHaveClass("danger-button");
  await expression.fill("total >= 0::numeric");
  await expect(execute).toHaveClass("primary-button");
  await dialog.getByRole("button", { name: "Drop", exact: true }).click();
  await expect(execute).toHaveClass("danger-button");
  await dialog.getByRole("button", { name: "Restore", exact: true }).click();
  await dialog.getByRole("tab", { name: /^Columns / }).click();
  await dialog
    .getByRole("button", { name: "Remove column 5", exact: true })
    .click();
  await expect(sql).toContainText('DROP COLUMN "note"');
  await expect(execute).toHaveClass("danger-button");
});

test("the designer shows a load error with the error text color and can retry", async ({
  page,
}) => {
  const dialog = await modify(page, { failStructure: true });
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("Structure lookup failed.");
  await expect(alert).toHaveCSS("color", await designerErrorColor(page));
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByLabel("Table name")).toHaveValue("orders");
});

async function quickColumn(
  page: Page,
  options: Parameters<typeof native>[1] = {},
) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Add column…" }).click();
  return page.getByRole("dialog", { name: "Add column to orders" });
}

test("Add column previews one addition and opens it in the target console without running", async ({
  page,
}) => {
  const dialog = await quickColumn(page);
  await expect(dialog.getByRole("tablist")).toHaveCount(0);
  await expect(dialog.getByLabel("Column name", { exact: true })).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel("Column name", { exact: true }).fill("priority");
  await dialog.getByLabel("Column type").fill("numeric(10, 2)");
  await dialog.getByLabel("Not null", { exact: true }).check();
  await dialog.getByLabel("Default expression").fill("NULL");
  await expect(dialog.getByLabel("Warnings")).toContainText(
    "without a non-NULL default",
  );
  await dialog.getByLabel("Default expression").fill("0");
  const sql =
    'ALTER TABLE "designer_fixture"."orders" ADD COLUMN "priority" numeric(10, 2) DEFAULT 0 NOT NULL;\n';
  await expect(dialog.getByLabel("SQL preview")).toHaveText(sql);
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(activeTab(page)).toHaveAccessibleName("Add column to orders");
  await expect(page.locator(".cm-content")).toContainText(sql.trim());
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Add column validates duplicate names and restores its draft after execution failure", async ({
  page,
}) => {
  const dialog = await quickColumn(page, { failFirst: "server" });
  const name = dialog.getByLabel("Column name", { exact: true });
  await name.fill("id");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel("Default expression").fill("(");
  await dialog
    .getByRole("button", { name: "Brackets are not balanced." })
    .click();
  await expect(dialog.getByLabel("Default expression")).toBeFocused();
  await name.fill("new_status");
  await dialog.getByLabel("Default expression").fill("'pending'");
  await dialog.getByLabel("Column comment").fill("Kept after failure");
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Permission denied");
  await expect(name).toHaveValue("new_status");
  await expect(dialog.getByLabel("Default expression")).toHaveValue(
    "'pending'",
  );
  await expect(dialog.getByLabel("Column comment")).toHaveValue(
    "Kept after failure",
  );
  await dialog.getByLabel("Default expression").fill("'ready'");
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(2);
  expect((await calls(page, "execute_query"))[1]).toMatchObject({
    profileId: "profile-1",
    database: "",
  });
  expect((await calls(page, "execute_query"))[1].sql).toContain(
    "DEFAULT 'ready'",
  );
});

test("Add column checks for a stale table and reloads a fresh empty column", async ({
  page,
}) => {
  const dialog = await quickColumn(page, { changedOnApply: true });
  await dialog.getByLabel("Column name", { exact: true }).fill("priority");
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("The table changed");
  expect(await calls(page, "execute_query")).toEqual([]);
  await dialog.getByRole("button", { name: "Reload" }).click();
  await expect(dialog.getByLabel("Column name", { exact: true })).toHaveValue(
    "",
  );
  await expect(dialog.getByLabel("Column name", { exact: true })).toBeFocused();
  await dialog.getByLabel("Column name", { exact: true }).fill("priority");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    'ALTER TABLE "designer_fixture"."orders" ADD COLUMN "priority" text;\n',
  );
});

test("Add column closes an untouched form and asks before discarding edits", async ({
  page,
}) => {
  const dialog = await quickColumn(page);
  await expect(dialog.getByLabel("Column name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add column…" }).click();
  await dialog.getByLabel("Column name", { exact: true }).fill("kept");
  await page.keyboard.press("Escape");
  const discard = page.getByRole("alertdialog", { name: "Discard changes?" });
  await expect(
    discard.getByRole("button", { name: "Keep editing" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(discard).toBeHidden();
  await expect(dialog.getByLabel("Column name", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Column name", { exact: true })).toHaveValue(
    "kept",
  );
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await discard.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(dialog).not.toBeVisible();
});

test("adding a column focuses its name and scrolls it into view", async ({
  page,
}) => {
  const dialog = await modify(page);
  await dialog.getByRole("button", { name: "Add column" }).click();
  const name = dialog.getByLabel("Column 9 name");
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport();
});

test("a PostgreSQL NOT NULL column with DEFAULT NULL warns about existing rows", async ({
  page,
}) => {
  const dialog = await modify(page);
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 9 name").fill("required_value");
  await dialog.getByLabel("Column 9 not null").check();
  await dialog.getByLabel("Column 9 default").fill("NULL");
  await expect(dialog.getByLabel("Warnings")).toContainText(
    "without a non-NULL default fails if the table has rows",
  );
  await dialog.getByLabel("Column 9 default").fill("'NULL'");
  await expect(dialog.getByLabel("Warnings")).toHaveCount(0);
});

for (const failFirst of ["server", "transport"] as const) {
  test(`a ${failFirst} failure restores the column draft for a corrected retry`, async ({
    page,
  }) => {
    const dialog = await modify(page, { failFirst });
    await dialog.getByRole("button", { name: "Add column" }).click();
    await dialog.getByLabel("Column 9 name").fill("new_status");
    await dialog.getByLabel("Column 9 default").fill("'pending'");
    await dialog.getByLabel("Column 9 comment").fill("Kept after failure");
    await dialog.getByRole("button", { name: "Execute", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("alert")).toContainText(
      failFirst === "server" ? "Permission denied" : "Query execution failed",
    );
    await expect(dialog.getByLabel("Column 9 name")).toHaveValue("new_status");
    await expect(dialog.getByLabel("Column 9 default")).toHaveValue(
      "'pending'",
    );
    await expect(dialog.getByLabel("Column 9 comment")).toHaveValue(
      "Kept after failure",
    );
    await dialog.getByLabel("Column 9 default").fill("'ready'");
    await dialog.getByRole("button", { name: "Execute", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect.poll(() => calls(page, "execute_query")).toHaveLength(2);
    expect((await calls(page, "execute_query"))[1].sql).toContain(
      "DEFAULT 'ready'",
    );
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

test("opening another designer while execution is pending ignores the old failure", async ({
  page,
}) => {
  const dialog = await modify(page, { failFirst: "server", holdFirst: true });
  await dialog.getByLabel("Table comment").fill("First draft");
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Table comment")).toHaveValue(
    "Customer orders",
  );
  await page.evaluate(() => (window as any).__designer.release());
  await expect(
    page
      .locator(".query-error")
      .filter({ hasText: "Permission denied for table orders." }),
  ).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByLabel("Table comment")).toHaveValue(
    "Customer orders",
  );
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

test("dropping a column asks before it runs", async ({ page }) => {
  const dialog = await modify(page, { dropWarnings: true });
  await dialog
    .getByRole("button", { name: "Remove column 5", exact: true })
    .click();
  await expect(dialog.getByLabel("Warnings")).toContainText(
    'Dropping column "note" deletes its data.',
  );
  await dialog.getByRole("button", { name: "Execute" }).click();
  const confirm = page.getByRole("dialog", { name: 'Drop column "note"?' });
  await expect(confirm).toContainText("ALTER TABLE … DROP");
  expect(await calls(page, "execute_query")).toEqual([]);
  await confirm
    .getByRole("button", { name: "Drop column", exact: true })
    .click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
  expect((await calls(page, "execute_query"))[0]).toMatchObject({
    dangerousConfirmed: true,
  });
});

test("dropping two columns lists each removed object once", async ({
  page,
}) => {
  const dialog = await modify(page, { dropWarnings: true });
  for (const label of ["Remove column 5", "Remove column 6"])
    await dialog.getByRole("button", { name: label, exact: true }).click();
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Drop 2 columns?" });
  await expect(
    confirm.getByLabel("Objects to remove").getByRole("listitem"),
  ).toHaveText([
    "Column note",
    "Column created_at",
    "index designer_fixture.orders_note_pattern_idx",
    "constraint orders_note_unique on table designer_fixture.orders",
    "index designer_fixture.orders_created_idx",
  ]);
  await confirm
    .getByRole("button", { name: "Drop columns", exact: true })
    .click();
  await expect.poll(() => calls(page, "execute_query")).toHaveLength(1);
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
  const discard = page.getByRole("alertdialog", { name: "Discard changes?" });
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog.getByLabel("Table comment")).toHaveValue("Mine");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await discard.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).not.toBeVisible();
  expect(await calls(page, "execute_query")).toEqual([]);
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
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table events" });
  await expect(dialog.getByLabel("Column 2 name")).toBeDisabled();
  await expect(dialog.getByLabel("Column 1 not null")).toHaveCount(0);
  await expect(dialog.getByLabel("Fixed clause")).toContainText(
    "ORDER BY (id, at)",
  );
  await expect(dialog.getByText(/Use Nullable\(T\).*Engine tab/)).toBeVisible();
  await dialog.getByRole("tab", { name: "Engine" }).click();
  await expect(dialog.getByText(/choose New Query Console/)).toBeVisible();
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
  const orderBy = dialog.getByLabel("ORDER BY");
  await expect(orderBy).toHaveAttribute("placeholder", /tuple/);
  expect(
    await orderBy.evaluate((input: HTMLInputElement) =>
      Array.from(input.list?.options ?? [], (o) => o.value),
    ),
  ).toContain("`id`");
  await orderBy.fill("");
  await expect(dialog.getByLabel("Problems")).toContainText(
    "A MergeTree table needs ORDER BY",
  );
  await dialog.getByRole("tab", { name: /Columns/ }).click();
  await dialog
    .getByRole("button", { name: /A MergeTree table needs ORDER BY/ })
    .click();
  await expect(orderBy).toBeFocused();
  await expect(orderBy).toHaveAttribute("aria-invalid", "true");
});

test("ClickHouse requires an expression before executing an ALIAS or MATERIALIZED column", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click();
  await row(page, "events MergeTree").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Modify Table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Modify table events" });
  await dialog.getByRole("button", { name: "Add column" }).click();
  await dialog.getByLabel("Column 6 name").fill("computed_value");
  for (const kind of ["ALIAS", "MATERIALIZED"]) {
    await dialog.getByLabel("Column 6 default").fill("");
    await dialog.getByLabel("Default kind").selectOption(kind);
    await expect(dialog.getByLabel("Problems")).toContainText(
      `${kind} needs an expression.`,
    );
    await expect(
      dialog.getByRole("button", { name: "Execute", exact: true }),
    ).toBeDisabled();
    await dialog.getByLabel("Column 6 default").fill("toString(id)");
    await expect(
      dialog.getByRole("button", { name: "Execute", exact: true }),
    ).toBeEnabled();
    await expect(dialog.getByLabel("SQL preview")).toContainText(
      `${kind} toString(id)`,
    );
  }
});

test("ClickHouse Add column previews its type, expression, comment and position", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await tree(page).locator(".connection-node").first().click();
  await row(page, "designer_fixture").click();
  await row(page, "events MergeTree").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add column…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add column to events" });
  await expect(dialog.getByLabel("Not null", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("Column name", { exact: true }).fill("source");
  await dialog.getByLabel("Column type").fill("Nullable(String)");
  await expect(dialog.getByLabel("SQL preview")).toHaveText(
    "ALTER TABLE `designer_fixture`.`events` ADD COLUMN `source` Nullable(String) AFTER `day`;\n",
  );
  await dialog.getByLabel("Position").selectOption({ label: "First" });
  await expect(dialog.getByLabel("SQL preview")).toContainText(" FIRST;");
  await dialog.getByLabel("Position").selectOption({ label: "After payload" });
  await dialog.getByLabel("Column comment").fill("Event source");
  for (const kind of ["ALIAS", "MATERIALIZED"]) {
    await dialog.getByLabel("Default expression").fill("");
    await dialog.getByLabel("Default kind").selectOption(kind);
    await expect(dialog.getByLabel("Default expression")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(
      dialog.getByRole("button", { name: "Execute", exact: true }),
    ).toBeDisabled();
    await dialog.getByLabel("Default expression").fill("toString(id)");
    await expect(dialog.getByLabel("SQL preview")).toHaveText(
      `ALTER TABLE \`designer_fixture\`.\`events\` ADD COLUMN \`source\` Nullable(String) ${kind} toString(id) COMMENT 'Event source' AFTER \`payload\`;\n`,
    );
  }
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(activeTab(page)).toHaveAccessibleName("Add column to events");
  expect(await calls(page, "execute_query")).toEqual([]);
});

async function editColumn(
  page: Page,
  name: string,
  options: Parameters<typeof native>[1] = {},
) {
  await native(page, options);
  await openSchema(page);
  await row(page, "orders").locator(".explorer-twisty").click();
  await tree(page)
    .getByRole("treeitem", { name: new RegExp(`^${name} `) })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit column…" }).click();
  return page.getByRole("dialog", { name: `Edit column ${name} in orders` });
}

test("Edit column shows current values, type conversion and per-field reset without executing", async ({
  page,
}) => {
  const dialog = await editColumn(page, "note");
  await expect(dialog.getByLabel("Column name", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Column type", { exact: true })).toHaveValue(
    "text",
  );
  await dialog.getByLabel("Column type", { exact: true }).fill("integer");
  const conversion = dialog.getByRole("region", { name: "Type conversion" });
  await expect(conversion).toContainText("text → New type: integer");
  await conversion.getByLabel("USING expression").fill('"note"::integer');
  await dialog.getByLabel("Collation", { exact: true }).fill("");
  await dialog.getByLabel("Column comment").fill("A number");
  await expect(
    dialog.getByRole("table", { name: "Column changes" }),
  ).toContainText("A number");
  await dialog
    .getByRole("button", { name: "Reset Comment", exact: true })
    .click();
  await expect(dialog.getByLabel("Column comment")).not.toHaveValue("A number");
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    'TYPE integer USING "note"::integer',
  );
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(activeTab(page)).toHaveAccessibleName(
    "Edit column note in orders",
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Edit column requires identity start and keeps primary key non-null", async ({
  page,
}) => {
  const dialog = await editColumn(page, "customer_id");
  await dialog
    .getByRole("combobox", { name: "Identity", exact: true })
    .selectOption("byDefault");
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeDisabled();
  await dialog
    .getByRole("button", { name: /Choose a positive identity start/ })
    .click();
  await expect(
    dialog.getByRole("textbox", { name: "Identity start", exact: true }),
  ).toBeFocused();
  await dialog
    .getByRole("textbox", { name: "Identity start", exact: true })
    .fill("1000");
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    "START WITH 1000",
  );
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByRole("alertdialog", { name: "Discard changes?" })
    .getByRole("button", { name: "Discard", exact: true })
    .click();
  await row(page, "id bigint").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit column…" }).click();
  const key = page.getByRole("dialog", { name: "Edit column id in orders" });
  await key
    .getByRole("combobox", { name: "Identity", exact: true })
    .selectOption("");
  await expect(
    key.getByRole("checkbox", { name: "Not null", exact: true }),
  ).toBeDisabled();
  await expect(key).toContainText("A primary key requires NOT NULL");
});

test("Edit column retains changes on execution failure and supports retry", async ({
  page,
}) => {
  const dialog = await editColumn(page, "note", { failFirst: "server" });
  await dialog.getByLabel("Column comment").fill("Retry comment");
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Your changes have been kept",
  );
  await expect(dialog.getByLabel("Column comment")).toHaveValue(
    "Retry comment",
  );
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(await calls(page, "execute_query")).toHaveLength(2);
});

test("Edit column checks the current structure before opening a console", async ({
  page,
}) => {
  const dialog = await editColumn(page, "note", { changedOnApply: true });
  await dialog.getByLabel("Column comment").fill("Stale comment");
  await dialog.getByRole("button", { name: "Open in Console" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The table changed");
  await expect(dialog.getByLabel("Column comment")).toHaveValue(
    "Stale comment",
  );
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("ClickHouse Edit column separates codec metadata from explicit materialization", async ({
  page,
}) => {
  await nativeClickHouse(page);
  await tree(page)
    .locator(".connection-node")
    .filter({ has: page.locator("strong", { hasText: /^Clicks$/ }) })
    .click();
  await row(page, "designer_fixture").click();
  await row(page, "events MergeTree").locator(".explorer-twisty").click();
  await row(page, "payload String").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit column…" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Edit column payload in events",
  });
  await dialog.getByRole("textbox", { name: "Codec", exact: true }).fill("LZ4");
  await expect(
    dialog.getByLabel("Warnings", { exact: true }),
  ).not.toContainText("may rewrite");
  await expect(
    dialog.getByRole("checkbox", {
      name: "Materialize existing values",
      exact: true,
    }),
  ).toBeDisabled();
  await dialog.getByLabel("Default expression", { exact: true }).fill("'new'");
  await expect(
    dialog.getByLabel("SQL preview", { exact: true }),
  ).not.toContainText("MATERIALIZE COLUMN");
  await dialog
    .getByRole("checkbox", { name: "Materialize existing values", exact: true })
    .check();
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    "MATERIALIZE COLUMN `payload`",
  );
  await dialog
    .getByRole("combobox", { name: "Default kind", exact: true })
    .selectOption("ALIAS");
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeDisabled();
  await dialog
    .getByRole("checkbox", { name: "Materialize existing values", exact: true })
    .uncheck();
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeEnabled();
});

test("Modify Table makes conversion options reachable from the changed type", async ({
  page,
}) => {
  const dialog = await modify(page);
  await dialog.getByLabel("Column 5 type", { exact: true }).fill("integer");
  await dialog
    .getByRole("button", { name: "Conversion options for note" })
    .click();
  await expect(
    dialog.getByLabel("USING expression", { exact: true }),
  ).toBeFocused();
  await expect(
    dialog.getByRole("region", { name: "Type conversion" }),
  ).toBeInViewport();
});

test("Edit column remains usable in a narrow window", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 640, height: 720 });
  const dialog = await editColumn(page, "note");
  await dialog.getByLabel("Column type", { exact: true }).fill("integer");
  await dialog.getByLabel("Collation", { exact: true }).fill("");
  await dialog
    .getByLabel("USING expression", { exact: true })
    .fill('"note"::integer');
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    'TYPE integer USING "note"::integer',
  );
  expect(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
  ).toBe(true);
  await dialog.getByLabel("Column name", { exact: true }).focus();
  await page.screenshot({
    path: testInfo.outputPath("edit-column-narrow.png"),
  });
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
test("Restore column removes automatically planned drops from the preview", async ({
  page,
}) => {
  const dialog = await modify(page);
  await dialog
    .getByRole("button", { name: "Remove column 5", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Restore column 5", exact: true })
    .click();
  await expect(dialog.getByLabel("SQL preview")).toHaveText("-- No changes.");
  await expect(
    dialog.getByRole("button", { name: "Execute", exact: true }),
  ).toBeDisabled();
});

test("Drop column blocks generated dependencies until explicitly selected", async ({
  page,
}) => {
  await native(page);
  await openSchema(page);
  await row(page, "orders").locator(".explorer-twisty").click();
  await tree(page)
    .getByRole("treeitem", { name: /^total numeric/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Drop column…" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Drop column total from orders",
  });
  await expect(dialog.getByLabel("Blocking dependencies")).toContainText(
    "total_cents",
  );
  await expect(
    dialog.getByRole("button", { name: "Drop column", exact: true }),
  ).toBeDisabled();
  await dialog
    .getByRole("button", { name: "Drop dependent column total_cents" })
    .click();
  const sql = await dialog.getByLabel("SQL preview").textContent();
  expect(sql!.indexOf('DROP COLUMN "total_cents"')).toBeLessThan(
    sql!.indexOf('DROP COLUMN "total"'),
  );
  await expect(dialog.getByLabel("Objects to remove")).toContainText(
    "orders_total_check",
  );
  await expect(dialog.getByLabel("Objects to remove")).toContainText(
    "orders_status_lower_idx",
  );
  await expect(
    dialog.getByRole("button", { name: "Drop column", exact: true }),
  ).toBeEnabled();
  expect(await calls(page, "execute_query")).toEqual([]);
});

test("Add index focuses a proposed name and previews advanced concurrent PostgreSQL SQL", async ({
  page,
}) => {
  await native(page);
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add index…", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add index to orders",
    exact: true,
  });
  const name = dialog.getByRole("textbox", { name: "Index name", exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("orders_idx");
  await dialog
    .getByLabel("Add column to index", { exact: true })
    .selectOption({ label: "Status" });
  await dialog.getByLabel("Key order 1", { exact: true }).selectOption("DESC");
  await dialog.getByLabel("Key nulls 1", { exact: true }).selectOption("LAST");
  await dialog
    .getByLabel("Operator class 1", { exact: true })
    .fill("text_pattern_ops");
  await dialog
    .getByLabel("Add INCLUDE column", { exact: true })
    .selectOption({ label: "note" });
  await dialog.getByLabel("Concurrently", { exact: true }).check();
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    'CREATE INDEX CONCURRENTLY "orders_idx" ON "designer_fixture"."orders" USING btree ("Status" text_pattern_ops DESC NULLS LAST) INCLUDE ("note");',
  );
  await dialog
    .getByRole("button", { name: "Open in Console", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  expect(await calls(page, "execute_query")).toHaveLength(0);
});

test("Add index prevents unsupported method combinations and retains a failed build", async ({
  page,
}) => {
  await native(page, { failFirst: "server" });
  await openSchema(page);
  await row(page, "orders").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add index…", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Add index to orders",
    exact: true,
  });
  await dialog.getByLabel("Method", { exact: true }).selectOption("hash");
  await expect(dialog.getByLabel("Unique", { exact: true })).toBeDisabled();
  await dialog
    .getByLabel("Add column to index", { exact: true })
    .selectOption({ label: "id" });
  await expect(
    dialog.getByLabel("Add column to index", { exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "Add expression part", exact: true }),
  ).toBeDisabled();
  await dialog.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText(
    "Your changes have been kept",
  );
  await expect(dialog.getByLabel("SQL preview", { exact: true })).toContainText(
    'USING hash ("id")',
  );
});

test("Designer problem links focus the exact index and column option across tabs", async ({
  page,
}) => {
  const dialog = await newTable(page);
  await dialog.getByLabel("Table name").fill("audit_items");
  await dialog.getByRole("tab", { name: "Indexes" }).click();
  await dialog.getByRole("button", { name: "Add index" }).click();
  await dialog.getByRole("button", { name: "Add expression part" }).click();
  await dialog.getByRole("button", { name: "Add expression part" }).click();
  await dialog.getByLabel("Index expression 1").fill("id");
  await dialog.getByRole("tab", { name: /Columns/ }).click();
  await dialog
    .getByLabel("Problems")
    .getByRole("button", { name: "This cannot be empty." })
    .click();
  await expect(dialog.getByLabel("Index expression 2")).toBeFocused();
  await expect(dialog.getByLabel("Index expression 2")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await dialog.getByLabel("Index expression 2").fill("id + 1");
  await dialog
    .getByRole("button", { name: "Move index part down" })
    .first()
    .click();
  await expect(dialog.getByLabel("Index expression 1")).toHaveValue("id + 1");
  await expect(
    dialog.getByRole("button", { name: "Move index part down" }).last(),
  ).toBeDisabled();
  await dialog.getByRole("tab", { name: /Columns/ }).click();
  await dialog
    .getByRole("button", { name: "More options for column 1, configured" })
    .click();
  await expect(
    dialog.getByRole("combobox", { name: "Identity", exact: true }),
  ).toBeFocused();
  await dialog.getByLabel("Collation", { exact: true }).fill("(");
  await dialog.getByRole("tab", { name: /Keys/ }).first().click();
  await dialog
    .getByLabel("Problems")
    .getByRole("button", { name: "Brackets are not balanced." })
    .click();
  await expect(dialog.getByLabel("Collation", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Collation", { exact: true })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
});

test("Reordering both sides of a composite foreign key changes the SQL pairing", async ({
  page,
}) => {
  const dialog = await newTable(page);
  await dialog.getByLabel("Table name").fill("items");
  await dialog.getByRole("button", { name: "Add column", exact: true }).click();
  await dialog.getByLabel("Column 2 name").fill("account_id");
  await dialog.getByRole("tab", { name: "Foreign Keys" }).click();
  await dialog.getByRole("button", { name: "Add foreign key" }).click();
  await dialog.getByRole("tab", { name: "Checks" }).click();
  await dialog
    .getByRole("button", { name: "Name the referenced table." })
    .click();
  await expect(
    dialog.getByLabel("Referenced table", { exact: true }),
  ).toBeFocused();
  await expect(
    dialog.getByLabel("Referenced table", { exact: true }),
  ).toHaveAttribute("aria-invalid", "true");
  const local = dialog.getByLabel("Add column to Foreign key columns");
  await local.selectOption({ label: "id" });
  await local.selectOption({ label: "account_id" });
  await dialog.getByLabel("Referenced table", { exact: true }).fill("accounts");
  const target = dialog.getByLabel("Referenced column", { exact: true });
  for (const value of ["key_id", "key_account"]) {
    await target.fill(value);
    await target.press("Tab");
  }
  await dialog
    .getByRole("button", { name: "Move id down", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Move referenced column key_id down" })
    .click();
  await expect(dialog.getByLabel("SQL preview")).toContainText(
    'FOREIGN KEY ("account_id", "id") REFERENCES "designer_fixture"."accounts" ("key_account", "key_id")',
  );
});

test("Long designer forms keep the title and actions visible around one scrolling body", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dialog = await newTable(page);
  for (let i = 0; i < 18; i++)
    await dialog
      .getByRole("button", { name: "Add column", exact: true })
      .click();
  const geometry = await dialog.evaluate((node) => {
    const body = node.querySelector(".designer-body");
    if (!body) return null;
    const title = node.querySelector("header")!,
      actions = node.querySelector(".dialog-actions")!;
    const before = [
      title.getBoundingClientRect().top,
      actions.getBoundingClientRect().bottom,
    ];
    body.scrollTop = body.scrollHeight;
    return {
      before,
      after: [
        title.getBoundingClientRect().top,
        actions.getBoundingClientRect().bottom,
      ],
      scrolled: body.scrollTop > 0,
      dividers: [
        getComputedStyle(title).borderBottomStyle,
        getComputedStyle(actions).borderTopStyle,
      ],
      inner: [...body.querySelectorAll("*")].filter(
        (el) =>
          el.scrollHeight > el.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(el).overflowY),
      ).length,
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.after).toEqual(geometry!.before);
  expect(geometry!.scrolled).toBe(true);
  expect(geometry!.dividers).toEqual(["solid", "solid"]);
  expect(geometry!.inner).toBe(0);
});
