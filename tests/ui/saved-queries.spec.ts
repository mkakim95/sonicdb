import { chooseConnection } from "./chooseConnection";
import type { CommandArgs } from "../../src/ipc/commands";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";

const profile: ConnectionProfile & { id: string } = {
  ...nativeProfileDefaults,
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql" as const,
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full" as const,
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  hasPassword: true,
  targetKey: "original-target",
  readOnly: false,
  databases: [],
  folder: "",
};
async function native(
  page: Page,
  options: {
    bound?: boolean;
    any?: boolean;
    legacyHistory?: boolean;
    seed?: boolean;
    sessionDatabase?: string | null;
  } = {},
) {
  await installNativeMock(
    page,
    ([only, options]) => {
      const row = (id: string, name: string, sql: string) => ({
        id,
        name,
        sql,
        profileId: options.any ? null : only.id,
        targetKey: options.any ? null : "original-target",
        database: options.any ? "" : "analytics",
        sqlPreview: sql,
        sqlTruncated: false,
        createdAtMs: 1000,
        updatedAtMs: 1000,
      });
      const state = {
        rows:
          options.seed === false
            ? []
            : [
                row("saved-1", "Daily count", "SELECT count(*) FROM orders;"),
                row("saved-2", "Recent users", "SELECT * FROM users;"),
              ],
        saves: [] as CommandArgs<"saved_query_save">["draft"][],
        pendingSql: false,
        releaseSql: null as (() => void) | null,
        lists: [] as CommandArgs<"saved_query_list">[],
        executed: [] as CommandArgs<"execute_query">[],
        history: [
          {
            id: 10,
            profileId: only.id,
            targetKey: options.legacyHistory ? null : "original-target",
            database: "historic_database",
            sqlPreview: "SELECT historic_preview",
            sqlTruncated: true,
            startedAtMs: 1000,
            durationMs: 1,
            status: "completed",
            rowsSeen: "1",
            errorSummary: null,
          },
        ],
      };
      Object.assign(window, {
        __savedTest: state,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke({
            list_connections: () => [only],
            save_connection: (args) => {
              Object.assign(only, args.draft, {
                targetKey: "changed-target",
              });
              return { profile: { ...only }, warning: null };
            },
            metadata_children: (args) => ({
              nodes: args.parentId
                ? []
                : ["analytics", "reporting"].map((name) => ({
                    primaryKey: false,
                    id: `d\x1f${name}`,
                    kind: "database" as const,
                    name,
                    detail: "",
                    expandable: true,
                  })),
              truncated: false,
              source: "server" as const,
              loadedAtMs: Date.now(),
              warning: null,
            }),
            metadata_search_path: () => ["public"],
            query_safety: () => [],
            execute_query: (args) => {
              state.executed.push(args);
              if (options.sessionDatabase === undefined)
                throw "This test must never execute SQL.";
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: "completed" as const,
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Done",
                session: {
                  searchPath: null,
                  profileId: only.id,
                  engine: "clickhouse" as const,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: [],
                  currentDatabase: options.sessionDatabase,
                },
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
            saved_query_list: (args) => {
              state.lists.push(args);
              const needle = String(args.filter ?? "").toLowerCase();
              return state.rows.filter(
                (row) =>
                  (!args.profileId ||
                    !row.profileId ||
                    row.profileId === args.profileId) &&
                  (row.name.toLowerCase().includes(needle) ||
                    row.sql.toLowerCase().includes(needle)),
              );
            },
            saved_query_sql: async (args) => {
              if (state.pendingSql) {
                await new Promise<void>((resolve) => {
                  state.releaseSql = resolve;
                });
              }
              const row = state.rows.find((row) => row.id === args.id);
              if (!row) throw "This saved query no longer exists.";
              return row.sql;
            },
            saved_query_save: (args) => {
              state.saves.push({ ...args.draft });
              const draft = args.draft;
              let existing = state.rows.find((row) => row.id === draft.id);
              if (!existing) {
                existing = row(
                  `new-${state.rows.length}`,
                  draft.name,
                  draft.sql,
                );
                state.rows.push(existing);
              }
              Object.assign(existing, draft, {
                id: existing.id,
                sqlPreview: draft.sql.slice(0, 4096),
                sqlTruncated: draft.sql.length > 4096,
                updatedAtMs: existing.updatedAtMs + 1,
              });
              return { ...existing };
            },
            saved_query_delete: (args) => {
              state.rows = state.rows.filter((row) => row.id !== args.id);
            },
            query_history_page: () => ({
              entries: state.history,
              nextCursor: null,
            }),
            query_history_sql: async () => {
              if (state.pendingSql) {
                await new Promise<void>((resolve) => {
                  state.releaseSql = resolve;
                });
              }
              return "SELECT full_historic_statement;";
            },
          }),
        },
      });
    },
    [
      {
        ...profile,
        engine:
          options.sessionDatabase !== undefined
            ? ("clickhouse" as const)
            : profile.engine,
      },
      options,
    ] as const,
  );
  await page.goto("/");
  if (options.bound) await chooseConnection(page, profile.id);
}
const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "Saved queries" });
const row = (page: Page, name: string) =>
  dialog(page)
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
async function editHost(page: Page) {
  await connectionAction(page, "Warehouse", "Edit…");
  const form = page.getByRole("dialog");
  await form
    .getByLabel("Host", { exact: true })
    .fill("production.example.test");
  await form.getByRole("button", { name: "Forget it" }).click();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
}
async function openFirst(page: Page) {
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await row(page, "Daily count")
    .getByRole("button", { name: "Open in new tab", exact: true })
    .click();
}

test("saves the current document for any connection without running it", async ({
  page,
}) => {
  await native(page, { seed: false });
  await page.locator(".cm-content").fill("SELECT 1;");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Daily count");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(row(page, "Daily count")).toContainText("SELECT 1;");
  expect(await page.evaluate(() => (window as any).__savedTest.saves)).toEqual([
    {
      id: null,
      name: "Daily count",
      sql: "SELECT 1;",
      profileId: null,
      targetKey: null,
      database: "",
    },
  ]);
  expect(
    await page.evaluate(() => (window as any).__savedTest.executed),
  ).toEqual([]);
});

test("opens full SQL in a named tab on its original connection without executing", async ({
  page,
}) => {
  await native(page);
  await openFirst(page);
  await expect(
    page.getByRole("tab", { name: "Daily count", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".cm-content")).toHaveText(
    "SELECT count(*) FROM orders;",
  );
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "profile-1",
  );
  expect(
    await page.evaluate(() => (window as any).__savedTest.executed),
  ).toEqual([]);
});

test("renames and deletes only after row confirmation", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await row(page, "Daily count")
    .getByRole("button", { name: "Rename", exact: true })
    .click();
  await dialog(page).getByLabel("New name").fill("Abandoned name");
  await page.keyboard.press("Escape");
  await expect(dialog(page).getByLabel("New name")).toBeHidden();
  await row(page, "Daily count")
    .getByRole("button", { name: "Rename", exact: true })
    .click();
  await dialog(page).getByLabel("New name").fill("Order count");
  await dialog(page).getByRole("button", { name: "Save name" }).click();
  await expect(row(page, "Order count")).toBeVisible();
  await row(page, "Order count")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect(
    row(page, "Order count").getByText("Delete this saved query?"),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__savedTest.rows.length),
  ).toBe(2);
  await page.keyboard.press("Escape");
  await expect(row(page, "Order count")).toBeVisible();
  await expect(
    row(page, "Order count").getByRole("button", { name: "Confirm delete" }),
  ).toBeHidden();
  await row(page, "Order count")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await row(page, "Order count")
    .getByRole("button", { name: "Confirm delete" })
    .click();
  await expect(row(page, "Order count")).toHaveCount(0);
  await expect(row(page, "Recent users")).toBeVisible();
});

test("search sends its filter and narrows saved queries", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  const search = dialog(page).getByLabel("Search saved queries");
  await expect(search).toBeFocused();
  await search.fill("users");
  await expect(row(page, "Daily count")).toHaveCount(0);
  await expect(row(page, "Recent users")).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__savedTest.lists.at(-1)),
  ).toEqual({ profileId: null, filter: "users" });
});

test("changed profile targets leave saved queries unbound", async ({
  page,
}) => {
  await native(page, { bound: true });
  await editHost(page);
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
  await expect(
    page.getByRole("button", { name: "Run query", exact: true }),
  ).toBeDisabled();
  await expect(page.locator(".query-notice")).toContainText(
    "original server and connection route",
  );
});

for (const legacy of [false, true]) {
  test(`saving ${legacy ? "legacy" : "old-route"} history preserves its original target through rename and open`, async ({
    page,
  }) => {
    await native(page, { bound: true, legacyHistory: legacy, seed: false });
    await editHost(page);
    await page.getByRole("button", { name: "History", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Save…", exact: true })
      .click();
    await expect(
      dialog(page).getByLabel("Name", { exact: true }),
    ).toBeFocused();
    await dialog(page)
      .getByLabel("Name", { exact: true })
      .fill("Historic query");
    await dialog(page)
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await row(page, "Historic query")
      .getByRole("button", { name: "Rename", exact: true })
      .click();
    await dialog(page).getByLabel("New name").fill("Historic renamed");
    await dialog(page).getByRole("button", { name: "Save name" }).click();
    const saves = await page.evaluate(() => (window as any).__savedTest.saves);
    expect(saves.map((draft: any) => draft.targetKey)).toEqual([
      legacy ? null : "original-target",
      legacy ? null : "original-target",
    ]);
    expect(saves[0].sql).toBe("SELECT full_historic_statement;");
    await row(page, "Historic renamed")
      .getByRole("button", { name: "Open in new tab", exact: true })
      .click();
    await expect(page.getByLabel("Query connection")).toHaveAttribute(
      "value",
      "",
    );
    await expect(page.locator(".cm-content")).toHaveText(
      "SELECT full_historic_statement;",
    );
  });
}

test("any-connection queries inherit the active profile and non-default database", async ({
  page,
}) => {
  await native(page, { bound: true, any: true });
  await page.getByRole("button", { name: "Query database" }).click();
  await page
    .getByRole("menu", { name: "Databases" })
    .getByRole("menuitem", { name: "reporting", exact: true })
    .click();
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "profile-1",
  );
  await expect(
    page.getByRole("button", { name: "Query database" }),
  ).toContainText("reporting");
  expect(
    await page.evaluate(() => (window as any).__savedTest.executed),
  ).toEqual([]);
});

test("any-connection queries do not inherit a stale active route", async ({
  page,
}) => {
  await native(page, { bound: true, any: true });
  await editHost(page);
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
  await expect(page.locator(".query-notice")).toBeVisible();
});

test("any-connection queries inherit the database confirmed after USE", async ({
  page,
}) => {
  await native(page, { bound: true, any: true, sessionDatabase: "after_use" });
  await page.locator(".cm-content").fill("USE after_use;");
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Query database" }),
  ).toContainText("after_use");
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "profile-1",
  );
  await expect(
    page.getByRole("button", { name: "Query database" }),
  ).toContainText("after_use");
  expect(
    await page.evaluate(() => (window as any).__savedTest.executed.length),
  ).toBe(1);
});

test("saving from an editor with a stale route keeps its confirmed binding", async ({
  page,
}) => {
  await native(page, { bound: true, seed: false });
  await page.locator(".cm-content").fill("SELECT original_server;");
  await editHost(page);
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page.getByRole("tab").first().click();
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page)
    .getByLabel("Name", { exact: true })
    .fill("Original source");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  expect(
    await page.evaluate(() => (window as any).__savedTest.saves[0].targetKey),
  ).toBe("original-target");
  await row(page, "Original source")
    .getByRole("button", { name: "Open in new tab", exact: true })
    .click();
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
});

test("saving an editor selection keeps only the selected SQL", async ({
  page,
}) => {
  await native(page, { seed: false });
  await page.locator(".cm-content").fill("SELECT 1; SELECT 2;");
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+Home");
  for (let index = 0; index < 9; index++)
    await page.keyboard.press("Shift+ArrowRight");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Selection");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  expect(
    await page.evaluate(() => (window as any).__savedTest.saves[0].sql),
  ).toBe("SELECT 1;");
});

test("an unknown ClickHouse database never falls back to a saved default", async ({
  page,
}) => {
  await native(page, { bound: true, any: true, sessionDatabase: null });
  await page.locator(".cm-content").fill("USE unconfirmed;");
  await page.getByRole("button", { name: "Run query", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__savedTest.executed.length),
    )
    .toBe(1);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Execute query and export all rows…" })
    .click();
  const exportDialog = page.getByRole("dialog", {
    name: "Execute query and export all rows",
  });
  await expect(exportDialog.getByRole("status")).toContainText(
    "The current database is unknown",
  );
  await expect(
    exportDialog.getByRole("button", { name: "Choose file…" }),
  ).toBeDisabled();
  await exportDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Unknown source");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__savedTest.saves.length))
    .toBe(1);
  const saved = await page.evaluate(() => (window as any).__savedTest.saves[0]);
  expect(saved.targetKey).toBeNull();
  expect(saved.database).toBe("");
  await page.keyboard.press("Escape");
  await openFirst(page);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    "",
  );
});
test("a cancelled saved-query read cannot open a tab or close a newer dialog", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__savedTest.pendingSql = true;
  });
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await row(page, "Daily count")
    .getByRole("button", { name: "Open in new tab", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => !!(window as any).__savedTest.releaseSql))
    .toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("New draft");
  await page.evaluate(() => (window as any).__savedTest.releaseSql());
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByLabel("Name", { exact: true })).toHaveValue(
    "New draft",
  );
  await expect(
    page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab"),
  ).toHaveCount(1);
});
test("a cancelled history save cannot replace a newer editor save source", async ({
  page,
}) => {
  await native(page, { bound: true, seed: false });
  await page.locator(".cm-content").fill("SELECT editor_source;");
  await page.evaluate(() => {
    (window as any).__savedTest.pendingSql = true;
  });
  await page.getByRole("button", { name: "History", exact: true }).click();
  await page
    .locator("dialog.history-dialog[open]")
    .getByRole("button", { name: "Save…", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => !!(window as any).__savedTest.releaseSql))
    .toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page)
    .getByRole("button", { name: "Save current query…" })
    .click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Editor draft");
  await page.evaluate(() => (window as any).__savedTest.releaseSql());
  await expect(dialog(page).getByLabel("Name", { exact: true })).toHaveValue(
    "Editor draft",
  );
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__savedTest.saves.length))
    .toBe(1);
  expect(
    await page.evaluate(() => (window as any).__savedTest.saves[0].sql),
  ).toBe("SELECT editor_source;");
});

test("the library starts collapsed and updating saved SQL preserves its original destination", async ({
  page,
}) => {
  await native(page, { bound: true });
  await page.locator(".cm-content").fill("SELECT revised;");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  const d = dialog(page),
    item = row(page, "Daily count");
  await expect(d.getByLabel("Name", { exact: true })).toBeHidden();
  await item.getByRole("button", { name: "Update SQL" }).click();
  await item.getByRole("button", { name: "Replace SQL" }).click();
  await expect(item.locator(".sql-preview")).toContainText("SELECT revised;");
  expect(
    await page.evaluate(() => (window as any).__savedTest.saves[0]),
  ).toMatchObject({
    sql: "SELECT revised;",
    id: "saved-1",
    name: "Daily count",
    profileId: "profile-1",
    targetKey: "original-target",
    database: "analytics",
  });
});

test("rename and delete replace the update SQL panel", async ({ page }) => {
  await native(page);
  await page.locator(".cm-content").fill("SELECT revised;");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  const item = row(page, "Daily count");
  const update = item.getByRole("button", { name: "Update SQL" });
  const replace = item.getByRole("button", { name: "Replace SQL" });

  await update.click();
  await expect(replace).toBeVisible();
  await item.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(item.getByLabel("New name")).toBeVisible();
  await expect.soft(replace).toBeHidden();

  await update.click();
  await expect(item.getByLabel("New name")).toBeHidden();
  await expect(replace).toBeVisible();
  await item.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(
    item.getByRole("button", { name: "Confirm delete" }),
  ).toBeVisible();
  await expect(replace).toBeHidden();
});

test("updating only the tail of a saved query refreshes its expanded SQL", async ({
  page,
}) => {
  await native(page);
  const prefix = "-- " + "x".repeat(4093);
  await page.evaluate((prefix) => {
    Object.assign((window as any).__savedTest.rows[0], {
      sql: prefix + "\nSELECT old_tail;",
      sqlPreview: prefix,
      sqlTruncated: true,
    });
  }, prefix);
  await page.locator(".cm-content").fill(prefix + "\nSELECT new_tail;");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  const item = row(page, "Daily count");
  await item.getByRole("button", { name: "Expand full SQL" }).click();
  await expect(item.locator(".sql-preview")).toContainText("old_tail");
  await item.getByRole("button", { name: "Collapse SQL" }).click();
  await item.getByRole("button", { name: "Update SQL" }).click();
  await item.getByRole("button", { name: "Replace SQL" }).click();
  await expect(dialog(page).getByText("SQL updated.")).toBeVisible();
  await item.getByRole("button", { name: "Expand full SQL" }).click();
  await expect(item.locator(".sql-preview")).toContainText("new_tail");
});
