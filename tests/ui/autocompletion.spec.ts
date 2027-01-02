import { chooseConnection } from "./chooseConnection";
import type { MetadataNode } from "../../src/ipc/generated/MetadataNode";
import type { MetadataKind } from "../../src/ipc/generated/MetadataKind";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

const clickhouse = {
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

  id: "ch",
  name: "Events",
  engine: "clickhouse" as const,
  port: 8123,
  database: "default",
  targetKey: "route-ch",
};

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });
const hints = (page: Page) => page.getByRole("listbox");

async function useConnection(page: Page, id: string) {
  await chooseConnection(page, id);
  await expect(page.getByLabel("Query connection")).toHaveAttribute(
    "value",
    id,
  );
}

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

test("an uppercase prefix offers the common keyword before rarer words", async ({
  page,
}) => {
  await page.goto("/");
  await editor(page).click();
  const first = hints(page).getByRole("option").first();
  await page.keyboard.type("SEL");
  await expect(
    hints(page).getByRole("option", { name: "self", exact: true }),
  ).toBeVisible();
  await expect(first).toHaveText("select");
  await first.click();
  await expect(editor(page)).toHaveText("select");
  await page.keyboard.type(" 1 FR");
  await expect(
    hints(page).getByRole("option", { name: "free", exact: true }),
  ).toBeVisible();
  await expect(first).toHaveText("from");
});
