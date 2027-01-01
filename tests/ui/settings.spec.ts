import { installNativeMock } from "./nativeMock";
import { test, expect, type Page } from "@playwright/test";

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const openFromFooter = (page: Page) =>
  page.getByRole("button", { name: "Settings", exact: true }).click();

test("result limits are applied to the native store and restored after reload", async ({
  page,
}) => {
  await installNativeMock(page, () => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          set_result_limits: (args) => {
            Object.assign(window, { __appliedResultLimits: args });
          },
          list_connections: () => [],
        }),
      },
    });
  });
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page);
  await dialog.getByLabel("Maximum rows per query").fill("25000");
  await expect(dialog.getByLabel("Memory per query")).toHaveValue("64");
  await dialog.getByLabel("Memory per query").fill("4");
  await dialog.getByLabel("Total result memory").fill("8");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const limits = { maxRows: 25000, queryBytes: 4194304, globalBytes: 8388608 };
  const applied = () =>
    page.evaluate(
      () =>
        (window as unknown as { __appliedResultLimits: unknown })
          .__appliedResultLimits,
    );
  await expect.poll(applied).toEqual({ limits });
  await page.reload();
  await openFromFooter(page);
  await expect(dialog.getByLabel("Maximum rows per query")).toHaveValue(
    "25000",
  );
  await expect.poll(applied).toEqual({ limits });
});

for (const denied of [false, true]) {
  test(`support link remains public and usable with clipboard denied=${denied}`, async ({
    page,
  }) => {
    await page.addInitScript((blocked) => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) => {
            if (blocked) throw new Error("Denied");
            document.body.dataset.copied = text;
          },
        },
      });
    }, denied);
    await page.goto("/");
    await page.setViewportSize({ width: 900, height: 600 });
    await page
      .getByRole("button", { name: "New private SQL tab", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "SQL editor" })
      .fill("SELECT 'private-fixture'");
    await openFromFooter(page);
    const dialog = settings(page);
    const address = "https://github.com/mkakim95/sonicdb/issues/new/choose";
    await dialog.getByRole("button", { name: "Copy issue link" }).click();
    await expect(dialog.getByText(address, { exact: true })).toBeVisible();
    if (denied) {
      await expect(
        dialog.getByText("Select and copy the link above."),
      ).toBeVisible();
    } else {
      await expect(page.locator("body")).toHaveAttribute(
        "data-copied",
        address,
      );
    }
  });
}
