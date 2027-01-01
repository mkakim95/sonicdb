import { chooseConnection } from "./chooseConnection";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { connectionAction } from "./rowMenu";

import { QUERY_HISTORY_VISIBLE } from "../../src/features";

test.skip(
  !QUERY_HISTORY_VISIBLE,
  "Query history UI is hidden until a future release.",
);

const profile = {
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
  await installNativeMock(
    page,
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
        saves: [] as Record<string, unknown>[],
      };
      Object.assign(window, { __historyTest: state, isTauri: true });
      Object.assign(window, {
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
            saved_query_list: () => [],
            saved_query_save: (args) => {
              state.saves.push(args.draft);
              return {
                ...args.draft,
                id: "saved-history",
                sqlPreview: args.draft.sql,
                sqlTruncated: false,
                createdAtMs: 1000,
                updatedAtMs: 1000,
              };
            },
            query_history_page: (args) => {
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
                return {
                  entries: [entry(28, "SELECT 28")],
                  nextCursor: null,
                };
              if (args.before == null)
                return { entries: state.entries, nextCursor: 29 };
              return { entries: [], nextCursor: null };
            },
            query_history_sql: (args) =>
              `SELECT * FROM the whole statement ${args.id}`,
            query_history_clear: (args) => {
              state.cleared.push(args.profileId ?? null);
              state.entries = [];
              return 2;
            },
          }),
        },
      });
    },
    [
      { ...profile, database: options.profileDatabase ?? profile.database },
      Boolean(options.failing),
    ] as const,
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
}

const dialog = (page: Page) => page.getByRole("dialog");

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

  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await expect(
    dialog(page).getByRole("button", { name: "Keep history" }),
  ).toBeHidden();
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
    await expect(page.getByLabel("Query connection")).toHaveAttribute(
      "value",
      "",
    );
    await expect(
      page.getByRole("button", { name: "Run query" }),
    ).toBeDisabled();
    await expect(page.locator(".query-notice")).toBeVisible();
  });
}

test("changing retention requires confirmation across all connections", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "History" }).click();
  const period = page.getByLabel("History retention for all connections");
  await expect(period).toHaveValue("90");
  await period.selectOption("7");
  await dialog(page)
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(period).toHaveValue("90");
  await period.selectOption("30");
  await dialog(page).getByRole("button", { name: "Apply retention" }).click();
  await expect(
    dialog(page).getByRole("button", { name: "Apply retention" }),
  ).toHaveCount(0);
  await expect(period).toHaveValue("30");
});
