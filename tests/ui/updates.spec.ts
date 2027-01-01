import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

async function native(page: Page, available = true, supported = true) {
  await installNativeMock(
    page,
    ({ hasUpdate, support }) => {
      const state = {
        available: hasUpdate,
        checks: 0,
        installs: 0,
        restarts: 0,
        failDownload: false,
        failCheck: false,
        downloadTimeout: 0 as number | undefined,
      };
      Object.assign(window, {
        isTauri: true,
        __updatesMock: state,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            {
              list_connections: () => [],
              app_updates_enabled: () => support,
              confirm_app_restart: () => {
                state.restarts++;
              },
              open_sql_file: () => {
                return {
                  status: "opened",
                  text: "SELECT 1;",
                  normalizationNotice: false,
                  file: {
                    path: "/tmp/update-test.sql",
                    diskRevision: "a".repeat(64),
                    savedTextHash:
                      "17db4fd369edb9244b9f91d9aeed145c3d04ad8ba6e95d06247f07a63527d11a",
                    lineEnding: "lf",
                    bom: false,
                  },
                };
              },
            },
            {
              plugins: {
                "plugin:updater|check": () => {
                  state.checks++;
                  if (state.failCheck) throw new Error("Network unavailable");
                  return state.available
                    ? {
                        rid: 11,
                        version: "0.1.1",
                        currentVersion: "0.1.0",
                        body: "Improved SQL completion.",
                        rawJson: {},
                      }
                    : null;
                },
                "plugin:updater|download": (args) => {
                  state.downloadTimeout = args.timeout;
                  if (state.failDownload)
                    throw new Error("Invalid update signature");
                  args.onEvent.onmessage({
                    event: "Started",
                    data: { contentLength: 100 },
                  });
                  args.onEvent.onmessage({
                    event: "Progress",
                    data: { chunkLength: 100 },
                  });
                  return 12;
                },
                "plugin:updater|install": () => {
                  state.installs++;
                },
              },
            },
          ),
        },
      });
    },
    { hasUpdate: available, support: supported },
  );
  await page.goto("/");
}

test("checks at startup, shows an indicator, and installs only on request", async ({
  page,
}) => {
  await native(page);
  const button = page.getByRole("button", {
    name: "SonicDB 0.1.1 is available",
  });
  await expect(button).toBeVisible();
  await expect(
    page
      .locator(".tab-bar")
      .getByRole("button", { name: "SonicDB 0.1.1 is available" }),
  ).toHaveText("Update available");
  await expect(
    page
      .locator(".status-bar")
      .getByRole("button", { name: "Check for updates" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("dialog", { name: "SonicDB updates" }),
  ).toBeHidden();
  expect(
    await page.evaluate(() => (window as any).__updatesMock.installs),
  ).toBe(0);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "SonicDB updates" });
  await expect(dialog.getByText("Improved SQL completion.")).toBeVisible();
  await dialog.getByRole("button", { name: "Update and restart" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__updatesMock.restarts))
    .toBe(1);
  expect(
    await page.evaluate(() => (window as any).__updatesMock.installs),
  ).toBe(1);
  expect(
    await page.evaluate(() => (window as any).__updatesMock.downloadTimeout),
  ).toBe(600000);
});

test("development and unbundled builds cannot check or install updates", async ({
  page,
}) => {
  await native(page, true, false);
  await page
    .getByRole("button", { name: "Check for updates", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "SonicDB updates" });
  await expect(
    dialog.getByText(
      "Updates are available in installed macOS release builds.",
    ),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Update and restart" }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__updatesMock.checks)).toBe(
    0,
  );
});

test("an installed update still protects unsaved SQL files before restarting", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT unsaved;");
  await page
    .getByRole("button", { name: "SonicDB 0.1.1 is available" })
    .click();
  await page.getByRole("button", { name: "Update and restart" }).click();
  await expect(page.getByRole("button", { name: "Keep Drafts" })).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__updatesMock.restarts),
  ).toBe(0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT unsaved;",
  );
  await page
    .getByRole("button", { name: "Restart to finish updating SonicDB" })
    .click();
  await page
    .getByRole("button", { name: "Restart SonicDB", exact: true })
    .click();
  await page.getByRole("button", { name: "Keep Drafts" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__updatesMock.restarts))
    .toBe(1);
});

test("failed verification leaves the app running and offers a retry", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(
    () => ((window as any).__updatesMock.failDownload = true),
  );
  await page
    .getByRole("button", { name: "SonicDB 0.1.1 is available" })
    .click();
  await page.getByRole("button", { name: "Update and restart" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Invalid update signature",
  );
  expect(
    await page.evaluate(() => (window as any).__updatesMock.installs),
  ).toBe(0);
  expect(
    await page.evaluate(() => (window as any).__updatesMock.restarts),
  ).toBe(0);
  await page.evaluate(
    () => ((window as any).__updatesMock.failDownload = false),
  );
  await page.getByRole("button", { name: "Update and restart" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__updatesMock.restarts))
    .toBe(1);
});

test("manual checks report the current version and recover from network errors", async ({
  page,
}) => {
  await native(page, false);
  await expect(
    page.locator(".tab-bar").getByRole("button", { name: "Check for updates" }),
  ).toHaveCount(0);
  await page
    .locator(".status-bar")
    .getByRole("button", { name: "Check for updates", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "SonicDB updates" });
  await expect(dialog.getByText("You're up to date.")).toBeVisible();
  await page.evaluate(() => ((window as any).__updatesMock.failCheck = true));
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Network unavailable");
  await page.evaluate(() => ((window as any).__updatesMock.failCheck = false));
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  await expect(dialog.getByText("You're up to date.")).toBeVisible();
  await page.evaluate(() => ((window as any).__updatesMock.available = true));
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  await dialog.getByRole("button", { name: "Later", exact: true }).click();
  const ready = page
    .locator(".tab-bar")
    .getByRole("button", { name: "SonicDB 0.1.1 is available" });
  await expect(ready).toBeFocused();
});

test("canceling an update restart keeps private SQL in memory only", async ({
  page,
}) => {
  await native(page);
  const editor = page.getByRole("textbox", { name: "SQL editor" });
  const ordinary = "SELECT 42";
  await editor.fill(ordinary);
  await page.getByRole("button", { name: "New private SQL tab" }).click();
  const sql = "SELECT 'private-update-fixture'";
  await editor.fill(sql);
  await page
    .getByRole("button", { name: "SonicDB 0.1.1 is available" })
    .click();
  await page.getByRole("button", { name: "Update and restart" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Private SQL drafts will be discarded",
  );
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(editor).toHaveText(sql);
  expect(
    await page.evaluate(() => (window as any).__updatesMock.restarts),
  ).toBe(0);
  await page.reload();
  await expect(editor).toHaveText(ordinary);
  await expect(page.locator(".private-badge")).toHaveCount(0);
});
