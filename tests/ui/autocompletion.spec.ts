import { chooseConnection } from "./chooseConnection";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

/**
 * The editor's dialect follows the tab's connection: ClickHouse words for a
 * ClickHouse tab, PostgreSQL's for any other, offered from local lists that
 * never wait on the catalog.
 */
const base = {
  ...nativeProfileDefaults,
  host: "db.example.test",
  username: "analyst",
  tlsMode: "disable" as const,
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: false,
  databases: [],
  hasPassword: true,
};
const postgres = {
  ...base,
  id: "pg",
  name: "Warehouse",
  engine: "postgresql" as const,
  port: 5432,
  database: "analytics",
  targetKey: "route-pg",
};
const clickhouse = {
  ...base,
  id: "ch",
  name: "Events",
  engine: "clickhouse" as const,
  port: 8123,
  database: "default",
  targetKey: "route-ch",
};

/** A desktop whose catalog never answers, so only local words can appear. */
async function native(page: Page) {
  await installNativeMock(
    page,
    (profiles) => {
      const state = { catalogReads: [] as string[] };
      Object.assign(window, {
        __completionTest: state,
        isTauri: true,
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => profiles,
            metadata_children: (args) => {
              state.catalogReads.push(
                `metadata_children ${JSON.stringify(args)}`,
              );
              return new Promise<never>(() => {});
            },
            metadata_search_path: (args) => {
              state.catalogReads.push(
                `metadata_search_path ${JSON.stringify(args)}`,
              );
              return new Promise<never>(() => {});
            },
            metadata_search: (args) => {
              state.catalogReads.push(
                `metadata_search ${JSON.stringify(args)}`,
              );
              return new Promise<never>(() => {});
            },
          },
          {
            plugins: {
              "plugin:event|listen": (args) => args.handler,
              "plugin:event|unlisten": () => {},
            },
          },
        ),
      });
    },
    [
      postgres,
      clickhouse,
      { ...postgres, id: "readonly", name: "Replica", readOnly: true },
      { ...postgres, id: "rs", name: "Redshift", engine: "redshift" as const },
    ],
  );
  await page.goto("/");
}

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });
const hints = (page: Page) => page.getByRole("listbox");
const catalogReads = (page: Page) =>
  page.evaluate(
    () => (window as any).__completionTest.catalogReads as string[],
  );

async function useConnection(page: Page, id: string) {
  await chooseConnection(page, id);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    id,
  );
}

test("a ClickHouse tab completes ClickHouse words while the catalog is silent", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, clickhouse.id);
  // Choosing the connection lists its root for the explorer, as it always
  // has; completion itself reads nothing before the editor asks.
  for (const read of await catalogReads(page))
    expect(read).toContain('"parentId":null');

  await editor(page).click();
  await page.keyboard.type("SELECT uniqE");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toBeVisible();
  // CodeMirror ignores Enter for 75 ms after the list changes, so a key
  // pressed faster than any person could would type a newline instead.
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveText("SELECT uniqExact");
  // One accepted hint is one undo step.
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(editor(page)).toHaveText("SELECT uniqE");
});

test("a PostgreSQL tab offers no ClickHouse words", async ({ page }) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  await page.keyboard.type("SELECT jsonb_b");
  await expect(
    hints(page).getByRole("option", { name: /^jsonb_build_object/ }),
  ).toBeVisible();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT uniqE");
  await page.keyboard.press("Control+Space");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toHaveCount(0);
});

test("switching the connection's engine keeps text, scroll and undo", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  const lines = Array.from({ length: 120 }, (_, i) => `SELECT ${i};`);
  await page.keyboard.insertText(lines.join("\n"));
  await page.keyboard.press("Escape");
  const scroller = page.locator(".cm-scroller");
  await scroller.evaluate((node) => (node.scrollTop = 900));
  const before = await scroller.evaluate((node) => node.scrollTop);
  expect(before).toBeGreaterThan(0);

  await useConnection(page, clickhouse.id);
  await expect(editor(page)).toContainText("SELECT 119;");
  expect(await scroller.evaluate((node) => node.scrollTop)).toBe(before);

  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(editor(page)).not.toContainText("SELECT");
  // The document now speaks ClickHouse.
  await page.keyboard.type("SELECT uniqE");
  await expect(
    hints(page).getByRole("option", { name: "uniqExact", exact: true }),
  ).toBeVisible();
});

test("a silent catalog leaves keywords in place and says completion is partial", async ({
  page,
}) => {
  await native(page);
  await useConnection(page, postgres.id);
  await editor(page).click();
  await page.keyboard.type("SELECT * FROM orders WHERE tr");
  await expect(
    hints(page).getByRole("option", { name: "true", exact: true }),
  ).toBeVisible();
  // The catalog source gives up after two seconds and says why.
  await expect(page.locator(".status-bar")).toContainText(
    "Completion is partial",
    { timeout: 5000 },
  );
  await expect(
    page.locator(".status-bar [role=status]", {
      hasText: "Completion is partial",
    }),
  ).toHaveAttribute("title", /2 seconds/);
});

/**
 * A ClickHouse desktop whose catalog answers, and whose sessions move with
 * `USE` exactly as far as the server confirms: `USE broken` moves it where
 * the read-back cannot say.
 */
async function clickhouseDesktop(page: Page) {
  await installNativeMock(
    page,
    (profile) => {
      const unit = String.fromCharCode(0x1f);
      const node = (kind: MetadataKind, name: string) => ({
        primaryKey: false,
        id: name,
        kind,
        name,
        detail: "",
        expandable: kind !== "column",
      });
      const listings: Record<string, MetadataNode[]> = {
        [`t${unit}default${unit}hits`]: [
          node("column", "id"),
          node("column", "Unit Price"),
        ],
        "": [node("database", "default"), node("database", "analytics")],
        [`d${unit}default`]: [node("table", "hits")],
        [`d${unit}analytics`]: [node("table", "Events")],
      };
      let current: string | null = null;
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" } } },
      });
      let handler = 0;
      Object.assign(window.__TAURI_INTERNALS__, {
        transformCallback: () => ++handler,
        invoke: window.__createNativeInvoke(
          {
            query_safety: () => [],
            list_connections: () => [profile],
            metadata_children: async (args) => {
              const mode = args.parentId?.startsWith("t")
                ? (window as any).__listingMode
                : null;
              if (mode === "failed") throw new Error("Denied");
              if (mode === "delayed")
                await new Promise<void>((resolve) => {
                  (window as any).__release = resolve;
                });
              return {
                nodes: listings[args.parentId ?? ""] ?? [],
                truncated: mode === "truncated",
                source: "server" as const,
                loadedAtMs: Date.now(),
                warning: null,
              };
            },
            close_session: () => {
              current = null;
            },
            close_session_keep_results: () => {
              current = null;
            },
            execute_query: (args) => {
              const sql = String(args.sql).trim();
              current ??= "default";
              const moved = /^USE\s+(\w+)/i.exec(sql)?.[1];
              if (moved === "broken") current = null;
              else if (moved) current = moved;
              return {
                analysisAvailable: false,
                queryId: args.queryId,
                status: "completed" as const,
                elapsedMs: 1,
                rowsSeen: "0",
                message: "Done",
                session: {
                  profileId: profile.id,
                  engine: "clickhouse" as const,
                  activity: "idle" as const,
                  transaction: "none" as const,
                  affinity: "clean" as const,
                  connected: true,
                  queryId: null,
                  transactionStartedAt: null,
                  capabilities: ["sessionState", "cancellation"],
                  searchPath: null,
                  currentDatabase: current,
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
          },
          {
            plugins: {
              "plugin:event|listen": (args) => args.handler,
              "plugin:event|unlisten": () => {},
            },
          },
        ),
      });
    },
    clickhouse,
  );
  await page.goto("/");
}

async function runStatement(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(sql);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".status-bar")).not.toContainText("Running");
}

async function tablesOffered(page: Page, sql: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(sql);
  await page.keyboard.press("Control+Space");
  await expect(hints(page)).toBeVisible();
  const labels = await hints(page)
    .getByRole("option")
    .evaluateAll((items) =>
      items.map(
        (item) => item.querySelector(".cm-completionLabel")?.textContent,
      ),
    );
  await page.keyboard.press("Escape");
  return labels;
}

test("ClickHouse completes where a confirmed USE left the session, and nowhere a guess would", async ({
  page,
}) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  const database = page.getByRole("button", { name: "Query database" });

  // Written but not run, USE moves nothing.
  expect(await tablesOffered(page, "USE analytics;\nSELECT * FROM ")).toContain(
    "hits",
  );

  await runStatement(page, "USE analytics");
  await expect(database).toHaveText(/analytics/);
  await expect(database).toHaveAttribute("title", /moved to analytics/);
  const moved = await tablesOffered(page, "SELECT * FROM ");
  expect(moved).toContain("Events");
  expect(moved).not.toContain("hits");

  // Where the session went could not be read back: no unqualified guess.
  await runStatement(page, "USE broken");
  await expect(database).toHaveText(/default \?/);
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("SELECT * FROM analytics.");
  await expect(
    hints(page).getByRole("option", { name: /^Events/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  const unknown = await tablesOffered(page, "SELECT * FROM ");
  expect(unknown).not.toContain("hits");
  expect(unknown).not.toContain("Events");
  await expect(page.locator(".status-bar")).toContainText(
    "Completion is partial",
  );
});

test("the database menu returns a ClickHouse session to its original database after USE", async ({
  page,
}) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  await runStatement(page, "USE analytics");
  const database = page.getByRole("button", { name: "Query database" });
  await expect(database).toHaveText(/analytics/);

  await database.click();
  await page.getByRole("menuitem", { name: "default" }).click();
  await runStatement(page, "SELECT 1");
  await expect(database).toHaveText(/default/);
  const offered = await tablesOffered(page, "SELECT * FROM ");
  expect(offered).toContain("hits");
  expect(offered).not.toContain("Events");
});

for (const [profile, fn, type] of [
  ["pg", "now", "integer"],
  ["ch", "uniqExact", "UInt64"],
  ["rs", "json_parse", "super"],
]) {
  test(`the editor colors ${profile} built-in calls and types`, async ({
    page,
  }) => {
    await native(page);
    await useConnection(page, profile);
    const sql = editor(page);
    await sql.fill(`SELECT ${fn}(x), CAST(x AS ${type})`);
    const colors = await sql.evaluate(
      (el, [fn, type]) => {
        const root = el.querySelector(".cm-line")!;
        const node = (name: string) =>
          [...root.querySelectorAll("span")].find(
            (s) => s.textContent === name && !s.childElementCount,
          );
        const probe = document.createElement("span");
        el.append(probe);
        const expected = (token: string) => {
          probe.style.color = `var(--${token})`;
          return getComputedStyle(probe).color;
        };
        const get = (name: string) => {
          const span = node(name);
          return span ? getComputedStyle(span).color : "";
        };
        const result = [
          get(fn),
          expected("accent"),
          get(type),
          expected("syntax-number"),
        ];
        probe.remove();
        return result;
      },
      [fn, type],
    );
    expect(colors[0]).toBe(colors[1]);
    expect(colors[2]).toBe(colors[3]);
  });
}

test("independent console follows confirmed ClickHouse USE and refuses an unknown destination", async ({
  page,
}) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  await runStatement(page, "USE analytics");
  const menu = page.getByRole("button", { name: /^Query connection:/ });
  const action = page.getByRole("menuitem", {
    name: "New console on current connection",
  });
  await menu.click();
  await action.click();
  await expect(editor(page)).toBeFocused();
  await expect(page.getByLabel("Query database")).toHaveText(/analytics/);
  await page
    .getByRole("tablist", { name: "SQL tabs" })
    .getByRole("tab")
    .first()
    .click();
  await runStatement(page, "USE broken");
  await expect(page.getByLabel("Query database")).toHaveText(/default \?/);
  await menu.click();
  await expect(action).toHaveCount(0);
});

test("live templates expand offline", async ({ page }) => {
  await page.goto("/");
  const input = editor(page);
  async function expand(text: string) {
    await input.fill(text);
    await input.press("End");
    await input.press("Tab");
  }
  await expand("sel");
  await expect(input).toContainText("SELECT * FROM table_name");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText("sel");
  await expand("SELECT 1; sel");
  await page.keyboard.insertText("id");
  await input.press("Tab");
  await input.press("Shift+Tab");
  await page.keyboard.insertText("price");
  await input.press("Tab");
  await page.keyboard.insertText("orders");
  await input.press("Escape");
  await expect(input).toContainText("SELECT 1; SELECT price FROM orders");
  await expand("cte");
  await page.keyboard.type("recent");
  await expect(input).toContainText("WITH recent AS");
  await expect(input).toContainText("FROM recent");
});

test("live templates respect a changed read-only profile", async ({ page }) => {
  await native(page);
  const input = editor(page);
  for (const id of ["pg", "readonly"]) {
    await chooseConnection(page, id);
    await input.fill("ins");
    await input.press("End");
    await input.press("Tab");
    if (id === "pg") await expect(input).toContainText("INSERT INTO");
    else await expect(input).toHaveText("ins");
  }
});

async function wildcard(page: Page, mode = "ok") {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  await page.evaluate((value) => {
    (window as any).__listingMode = value;
  }, mode);
  const input = editor(page);
  await input.fill("SELECT h.* FROM default.hits h -- keep");
  await input.press("Home");
  for (let i = 0; i < 10; i++) await input.press("ArrowRight");
  return input;
}
test("Expand wildcard previews a qualified projection and undoes one edit", async ({
  page,
}) => {
  const input = await wildcard(page);
  await input.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Expand wildcard" }).click();
  const dialog = page.getByRole("dialog", { name: "Expand wildcard" });
  await expect(dialog).toContainText("h.id, h.`Unit Price`");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(input).toHaveText(
    "SELECT h.id, h.`Unit Price` FROM default.hits h -- keep",
  );
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText("SELECT h.* FROM default.hits h -- keep");
});
for (const mode of ["failed", "truncated", "delayed"])
  test("Expand wildcard rejects " + mode + " metadata", async ({ page }) => {
    const input = await wildcard(page, mode);
    await input.press("Meta+k");
    await page.keyboard.type("Expand wildcard");
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Expand wildcard" });
    if (mode === "delayed") {
      await page.waitForFunction(() => !!(window as any).__release);
      await page.keyboard.press("Meta+t");
      await page.evaluate(() => (window as any).__release());
      await expect(dialog).toBeHidden();
      await expect(input).toContainText("Write SQL");
    } else {
      await expect(dialog).toContainText("complete");
      await expect(dialog.getByRole("button", { name: "Apply" })).toHaveCount(
        0,
      );
      await expect(input).toContainText("h.*");
    }
  });
test("explicit completion inserts a table with its alias", async ({ page }) => {
  await clickhouseDesktop(page);
  await useConnection(page, clickhouse.id);
  const input = editor(page);
  await input.fill("SELECT * FROM default.hit");
  await input.press("End");
  await input.press("Control+Space");
  await hints(page)
    .getByRole("option")
    .filter({ hasText: "hits AS h" })
    .click();
  await expect(input).toHaveText("SELECT * FROM default.hits AS h");
});

test("Expand wildcard separates adjacent SQL tokens and preserves other statements", async ({
  page,
}) => {
  const input = await wildcard(page);
  await input.fill("SELECT*FROM default.hits; SELECT 2");
  await input.press("Home");
  for (let i = 0; i < 7; i++) await input.press("ArrowRight");
  await input.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Expand wildcard" }).click();
  await page
    .getByRole("dialog", { name: "Expand wildcard" })
    .getByRole("button", { name: "Apply" })
    .click();
  await expect(input).toHaveText(
    "SELECT id, `Unit Price` FROM default.hits; SELECT 2",
  );
});

async function postgresDesktop(page: Page) {
  await installNativeMock(
    page,
    (profile) => {
      let callback = 0;
      Object.assign(window, {
        __executions: 0,
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => ++callback,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => [profile],
              query_safety: () => [],
              metadata_search_path: () => ["public"],
              metadata_children: ({ parentId }) => {
                const parts = parentId?.split("\u001f");
                const node = (kind: MetadataKind, name: string) => ({
                  id: name,
                  name,
                  kind,
                  primaryKey: false,
                  detail: "",
                  expandable: kind !== "column",
                });
                return {
                  source: "server" as const,
                  loadedAtMs: Date.now(),
                  truncated: false,
                  warning: null,
                  nodes: !parts
                    ? [node("database", "analytics")]
                    : parts[0] === "d"
                      ? [node("namespace", "public")]
                      : parts[0] === "n"
                        ? [node("table", "users"), node("table", "orders")]
                        : [
                            node("column", "status"),
                            node(
                              "column",
                              parts.at(-1) === "orders" ? "user_id" : "id",
                            ),
                          ],
                };
              },
              metadata_enum_labels: async ({ column }) => {
                if (column !== "status") return [];
                if ((window as any).__holdEnum)
                  await new Promise<void>((resolve) => {
                    (window as any).__releaseEnum = resolve;
                  });
                return ["O'Brien", "ongoing", "Accepted", "", "(empty)"];
              },
              metadata_relation: () => ({
                view: false,
                columns: [],
                rowKey: null,
                keys: [],
                foreignKeys: [],
                indexes: [],
                referencedBy: [
                  {
                    name: "orders_user_fk",
                    sourceNamespace: "public",
                    sourceRelation: "orders",
                    columns: ["user_id"],
                    targetColumns: ["id"],
                  },
                ],
              }),
            },
            {
              onInvoke(command) {
                if (command === "execute_query") (window as any).__executions++;
              },
              plugins: {
                "plugin:event|listen": (args) => args.handler,
                "plugin:event|unlisten": () => {},
              },
            },
          ),
        },
      });
    },
    postgres,
  );
  await page.goto("/");
  await useConnection(page, postgres.id);
}
test("Ctrl+Space completes a verified JOIN without running SQL", async ({
  page,
}) => {
  await postgresDesktop(page);
  const input = editor(page);
  const sql = "SELECT * FROM orders o JOIN users u ON ";
  await input.fill(sql);
  await input.press("End");
  await input.press("Control+Space");
  await hints(page)
    .getByRole("option")
    .filter({ hasText: "orders_user_fk" })
    .click();
  await expect(input).toHaveText(sql + "o.user_id = u.id");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText(sql);
});

test("Enter accepts the first declared enum as text and Undo restores the prefix", async ({
  page,
}) => {
  await postgresDesktop(page);
  const input = editor(page);
  const sql = "SELECT * FROM orders o WHERE o.status = ";
  await input.fill(sql);
  await input.press("End");
  await input.press("Control+Space");
  await expect(hints(page).getByRole("option").first()).toContainText(
    "O'Brien",
  );
  const empty = hints(page).getByRole("option").filter({ hasText: "(empty)" });
  await expect(empty.nth(0)).toContainText("E''");
  await expect(empty.nth(1)).toContainText("E'(empty)'");
  await input.press("Escape");
  await input.press("o");
  await expect(hints(page).getByRole("option").first()).toContainText(
    "O'Brien",
  );
  // CodeMirror briefly guards Enter after opening completion.
  await page.waitForTimeout(150);
  await input.press("Enter");
  await expect(input).toHaveText(sql + "E'O''Brien'");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText(sql + "o");
  expect(await page.evaluate(() => (window as any).__executions)).toBe(0);
});
test("switching tabs discards delayed enum suggestions", async ({ page }) => {
  await postgresDesktop(page);
  await page.evaluate(() => {
    (window as any).__holdEnum = true;
  });
  const input = editor(page);
  await input.fill("SELECT * FROM orders WHERE status = ");
  await input.press("End");
  await input.press("Control+Space");
  await page.waitForFunction(() => !!(window as any).__releaseEnum);
  await page.keyboard.press("Meta+t");
  await expect(input).toContainText("Write SQL");
  await page.evaluate(() => (window as any).__releaseEnum());
  await expect(hints(page)).toBeHidden();
  await expect(input).toContainText("Write SQL");
});
