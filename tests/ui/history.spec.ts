import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";

import { QUERY_HISTORY_VISIBLE } from "../../src/features";

test.skip(
  !QUERY_HISTORY_VISIBLE,
  "Query history UI is hidden until a future release.",
);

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
  ssh: null,
  historyEnabled: true,
  hasPassword: true,
  targetKey: "original-target",
};

/**
 * Mock query history at the native boundary. The store's rules — order, paging
 * and the case-insensitive filter — belong to Rust and are tested there; what
 * this asserts is the dialog: what it asks for, what it shows, and what it
 * does to the workbench around it.
 */
async function native(
  page: Page,
  options: { failing?: boolean; profileDatabase?: string } = {},
) {
  await page.addInitScript(
    ([only, failing]) => {
      const entry = (id: number, sql: string, extra: object = {}) => ({
        id,
        profileId: "profile-1",
        database: "analytics",
        targetKey: "original-target",
        sqlPreview: sql,
        sqlTruncated: false,
        startedAtMs: 1757000000000 + id,
        durationMs: 12,
        status: "completed",
        rowsSeen: "3",
        errorSummary: null,
        ...extra,
      });
      const newest = [
        entry(30, "SELECT * FROM ÄPFEL", {
          status: "failed",
          errorSummary: 'relation "äpfel" does not exist',
          rowsSeen: "0",
        }),
        entry(29, "SELECT * FROM orders"),
      ];
      const state = {
        calls: [] as Record<string, unknown>[],
        cleared: [] as (string | null)[],
        entries: newest,
      };
      Object.assign(window, { __historyTest: state, isTauri: true });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string, args: Record<string, any> = {}) => {
            if (command === "list_connections") return [only];
            if (command === "save_connection") {
              Object.assign(only, args.draft, { targetKey: "changed-target" });
              return { profile: { ...only }, warning: null };
            }
            if (command === "query_history_page") {
              state.calls.push({ ...args });
              if (failing) throw "Query history is unavailable.";
              const filter = String(args.filter ?? "");
              if (filter)
                return {
                  entries: state.entries.filter((row) =>
                    row.sqlPreview.toLowerCase().includes(filter.toLowerCase()),
                  ),
                  nextCursor: null,
                };
              if (args.before === 29)
                return { entries: [entry(28, "SELECT 28")], nextCursor: null };
              if (args.before == null)
                return { entries: state.entries, nextCursor: 29 };
              return { entries: [], nextCursor: null };
            }
            if (command === "query_history_sql")
              return `SELECT * FROM the whole statement ${args.id}`;
            if (command === "query_history_clear") {
              state.cleared.push((args.profileId as string | null) ?? null);
              state.entries = [];
              return 2;
            }
            return null;
          },
        },
      });
    },
    [
      { ...profile, database: options.profileDatabase ?? profile.database },
      Boolean(options.failing),
    ] as const,
  );
  await page.goto("/");
  await page.getByLabel("Query connection").selectOption(profile.id);
}

const dialog = (page: Page) => page.getByRole("dialog");
const calls = (page: Page) =>
  page.evaluate(() => (window as any).__historyTest.calls);

test("lists what was recorded for the active connection and pages older entries", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "History" }).click();

  // The tab's own connection, not everything, and no cursor on the first page.
  expect(await calls(page)).toEqual([
    { profileId: "profile-1", filter: "", before: null },
  ]);
  await expect(dialog(page).getByText("SELECT * FROM ÄPFEL")).toBeVisible();
  await expect(dialog(page).getByText("failed")).toBeVisible();
  await expect(
    dialog(page).getByText('relation "äpfel" does not exist'),
  ).toBeVisible();

  await dialog(page).getByRole("button", { name: "Load older" }).click();
  await expect(dialog(page).getByText("SELECT 28")).toBeVisible();
  // Continued from the cursor, with the earlier entries still on screen.
  expect((await calls(page))[1]).toEqual({
    profileId: "profile-1",
    filter: "",
    before: 29,
  });
  await expect(dialog(page).getByText("SELECT * FROM orders")).toBeVisible();
  await expect(
    dialog(page).getByRole("button", { name: "Load older" }),
  ).toHaveCount(0);
});

test("searches the server rather than the loaded page, and widens to every connection", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "History" }).click();
  await dialog(page).getByLabel("Search query history").fill("orders");
  await expect(dialog(page).getByText("SELECT * FROM ÄPFEL")).toHaveCount(0);
  await expect(dialog(page).getByText("SELECT * FROM orders")).toBeVisible();

  await dialog(page)
    .getByLabel("History connection")
    .selectOption({ label: "All connections" });
  await expect
    .poll(async () => (await calls(page)).at(-1))
    .toEqual({ profileId: null, filter: "orders", before: null });
});

test("recalls a statement into a new tab without touching the open document", async ({
  page,
}) => {
  await native(page);
  await page.locator(".cm-content").fill("half-written query");
  await page.getByRole("button", { name: "History" }).click();
  await dialog(page)
    .getByRole("button", { name: "Open in new tab" })
    .first()
    .click();

  // The full statement, read back by id: the list only carries a preview.
  await expect(page.locator(".cm-content")).toHaveText(
    "SELECT * FROM the whole statement 30",
  );
  // Bound to the same connection as the tab it came from, so it is that
  // connection's second console.
  const sqlTabs = page.getByRole("tablist", { name: "SQL tabs" });
  await expect(sqlTabs.getByRole("tab").nth(1)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(sqlTabs.getByRole("tab").nth(1)).toHaveText(
    /Warehouse — console/,
  );
  // The statement's own connection comes with it, so running it again does
  // not need the user to remember which database it belongs to.
  await expect(page.getByLabel("Query connection")).toHaveValue("profile-1");
  await sqlTabs.getByRole("tab").first().click();
  await expect(page.locator(".cm-content")).toHaveText("half-written query");
});

// The entry names the database the statement ran on; the saved profile has
// been pointed somewhere else since. Carrying the connection across anyway
// would leave Run armed and aimed at another database.
test("refuses to carry a connection that no longer reaches the recorded database", async ({
  page,
}) => {
  await native(page, { profileDatabase: "other_database" });
  await page.getByRole("button", { name: "History" }).click();
  await dialog(page)
    .getByRole("button", { name: "Open in new tab" })
    .first()
    .click();

  await expect(page.locator(".cm-content")).toHaveText(
    "SELECT * FROM the whole statement 30",
  );
  await expect(page.getByLabel("Query connection")).toHaveValue("");
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
  await expect(
    page.getByText(
      "This statement ran on analytics, and Warehouse connects to other_database. Running it here would reach a different database, so choose a connection to analytics first.",
      { exact: false },
    ),
  ).toBeVisible();

  // Choosing one is the user's decision to make, and it answers the notice.
  await page.getByLabel("Query connection").selectOption("profile-1");
  await expect(page.getByRole("button", { name: "Run query" })).toBeEnabled();
  await expect(
    page.getByText("connects to other_database", { exact: false }),
  ).toHaveCount(0);
});

test("clears only after a confirmation, and for the scope on screen", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "History" }).click();
  await dialog(page).getByRole("button", { name: "Clear…" }).click();
  expect(
    await page.evaluate(() => (window as any).__historyTest.cleared),
  ).toEqual([]);
  await expect(
    dialog(page).getByText("Delete every statement recorded for Warehouse?"),
  ).toBeVisible();

  await dialog(page).getByRole("button", { name: "Keep history" }).click();
  await dialog(page).getByRole("button", { name: "Clear…" }).click();
  await dialog(page).getByRole("button", { name: "Delete" }).click();
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__historyTest.cleared),
    )
    .toEqual(["profile-1"]);
  await expect(
    dialog(page).getByText("Nothing has been recorded"),
  ).toBeVisible();
});

test("reports an unusable store instead of an empty history", async ({
  page,
}) => {
  await native(page, { failing: true });
  await page.getByRole("button", { name: "History" }).click();
  await expect(
    dialog(page).getByText("Query history is unavailable."),
  ).toBeVisible();
  await expect(dialog(page).getByText("Nothing has been recorded")).toHaveCount(
    0,
  );
});

test("stays inside the narrowest window the workbench supports", async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 720 });
  await native(page);
  await page.getByRole("button", { name: "History" }).click();
  const overflow = await dialog(page).evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
});

// The built application drew this dialog with no entries in it while its Clear
// button was live — so the entries were loaded and not rendered. The cause was
// the scroll area's flex basis; this asserts both the height the entries need
// and the basis they needed it from, at the window size the defect was found
// in rather than the config's 1200x800.
test("the entries are drawn, not collapsed, in a window the size of the app's own", async ({
  page,
}) => {
  await page.setViewportSize({ width: 940, height: 630 });
  await native(page);
  await page.getByRole("button", { name: "History" }).click();
  await expect(dialog(page).getByText("SELECT * FROM orders")).toBeVisible();
  const scroll = dialog(page).locator(".history-scroll");
  const box = await scroll.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    basis: getComputedStyle(element).flexBasis,
  }));
  expect(box.height).toBeGreaterThan(40);
  // The defect was a percentage flex basis resolved against a dialog with no
  // definite height: this engine calls that the content size, an older one
  // called it zero and drew an empty dialog over a full store. A basis that
  // does not depend on that resolution is the fix, and this is what regresses.
  expect(box.basis).not.toMatch(/%/);
});

for (const legacy of [false, true]) {
  test(`history refuses automatic binding for ${legacy ? "legacy entries without a target" : "a different server with the same database"}`, async ({
    page,
  }) => {
    await native(page);
    if (legacy) {
      await page.evaluate(() => {
        for (const entry of (window as any).__historyTest.entries)
          delete entry.targetKey;
      });
    } else {
      await connectionAction(page, "Warehouse", "Edit…");
      await dialog(page)
        .getByLabel("Host", { exact: true })
        .fill("production.example.test");
      await dialog(page).getByRole("button", { name: "Forget it" }).click();
      await dialog(page)
        .getByRole("button", { name: "Save connection" })
        .click();
      await expect(dialog(page)).toBeHidden();
    }
    await page.getByRole("button", { name: "History" }).click();
    await dialog(page)
      .getByRole("button", { name: "Open in new tab" })
      .first()
      .click();
    await expect(page.getByLabel("Query connection")).toHaveValue("");
    await expect(
      page.getByRole("button", { name: "Run query" }),
    ).toBeDisabled();
    await expect(page.locator(".query-notice")).toBeVisible();
  });
}
