import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";
import type { ConnectionProfile } from "../../src/connections/types";

const profile: ConnectionProfile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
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
  await page.addInitScript(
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
        saves: [] as Record<string, any>[],
        pendingSql: false,
        releaseSql: null as (() => void) | null,
        lists: [] as Record<string, any>[],
        executed: [] as Record<string, any>[],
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
          invoke: async (command: string, args: Record<string, any> = {}) => {
            if (
              (command === "saved_query_sql" ||
                command === "query_history_sql") &&
              state.pendingSql
            ) {
              await new Promise<void>((resolve) => {
                state.releaseSql = resolve;
              });
            }
            if (command === "list_connections") return [only];
            if (command === "save_connection") {
              Object.assign(only, args.draft, { targetKey: "changed-target" });
              return { profile: { ...only }, warning: null };
            }
            if (command === "metadata_children")
              return {
                nodes: args.parentId
                  ? []
                  : ["analytics", "reporting"].map((name) => ({
                      id: `d\x1f${name}`,
                      kind: "database",
                      name,
                      detail: "",
                      expandable: true,
                    })),
                truncated: false,
                source: "server",
                loadedAtMs: Date.now(),
                warning: null,
              };
            if (command === "metadata_search_path") return ["public"];
            if (command === "query_safety") return [];
            if (command === "execute_query") {
              state.executed.push(args);
              if (options.sessionDatabase === undefined)
                throw "This test must never execute SQL.";
              return {
                queryId: args.queryId,
                status: "completed",
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Done",
                session: {
                  profileId: only.id,
                  engine: "clickhouse",
                  activity: "idle",
                  transaction: "none",
                  affinity: "clean",
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: [],
                  currentDatabase: options.sessionDatabase,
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
            }
            if (command === "saved_query_list") {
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
            }
            if (command === "saved_query_sql") {
              const row = state.rows.find((row) => row.id === args.id);
              if (!row) throw "This saved query no longer exists.";
              return row.sql;
            }
            if (command === "saved_query_save") {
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
                sqlPreview: draft.sql,
                sqlTruncated: false,
              });
              return { ...existing };
            }
            if (command === "saved_query_delete") {
              state.rows = state.rows.filter((row) => row.id !== args.id);
              return null;
            }
            if (command === "query_history_page")
              return { entries: state.history, nextCursor: null };
            if (command === "query_history_sql")
              return "SELECT full_historic_statement;";
            return null;
          },
        },
      });
    },
    [
      {
        ...profile,
        engine:
          options.sessionDatabase !== undefined ? "clickhouse" : profile.engine,
      },
      options,
    ] as const,
  );
  await page.goto("/");
  if (options.bound)
    await page.getByLabel("Query connection").selectOption(profile.id);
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
    .getByRole("button", { name: "Open", exact: true })
    .click();
}

test("saves the current document for any connection without running it", async ({
  page,
}) => {
  await native(page, { seed: false });
  await page.locator(".cm-content").fill("SELECT 1;");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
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
  await expect(page.getByLabel("Query connection")).toHaveValue("profile-1");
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
  await row(page, "Order count")
    .getByRole("button", { name: "Confirm delete" })
    .click();
  await expect(row(page, "Order count")).toHaveCount(0);
  await expect(row(page, "Recent users")).toBeVisible();
});

test("search sends its filter and narrows saved queries", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Saved", exact: true }).click();
  await dialog(page).getByLabel("Search saved queries").fill("users");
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
  await expect(page.getByLabel("Query connection")).toHaveValue("");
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
      .getByRole("button", { name: "Open", exact: true })
      .click();
    await expect(page.getByLabel("Query connection")).toHaveValue("");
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
  await expect(page.getByLabel("Query connection")).toHaveValue("profile-1");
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
  await expect(page.getByLabel("Query connection")).toHaveValue("");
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
  await expect(page.getByLabel("Query connection")).toHaveValue("profile-1");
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
    .getByLabel("Name", { exact: true })
    .fill("Original source");
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  expect(
    await page.evaluate(() => (window as any).__savedTest.saves[0].targetKey),
  ).toBe("original-target");
  await row(page, "Original source")
    .getByRole("button", { name: "Open", exact: true })
    .click();
  await expect(page.getByLabel("Query connection")).toHaveValue("");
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
  await page.getByRole("button", { name: "Saved", exact: true }).click();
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
  await expect(page.getByLabel("Query connection")).toHaveValue("");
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
    .getByRole("button", { name: "Open", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => !!(window as any).__savedTest.releaseSql))
    .toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Saved", exact: true }).click();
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
