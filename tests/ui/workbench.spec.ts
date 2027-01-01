import { test, expect } from "@playwright/test";
import { storedWorkspace } from "./workspaceStorage";
const modifier = process.platform === "darwin" ? "Meta" : "Control";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});
const editor = (page: import("@playwright/test").Page) =>
  page.getByRole("textbox", { name: "SQL editor" });

test("tab text and undo stay independent in a single editor", async ({
  page,
}) => {
  await editor(page).fill("select 42;");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await editor(page).fill("select 7;");
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(editor(page)).toHaveText("select 42;");
  await editor(page).press(`${modifier}+z`);
  await expect(editor(page).locator(".cm-placeholder")).toBeVisible();
  await page.getByRole("tab", { name: "Query 2", exact: true }).click();
  await expect(editor(page)).toHaveText("select 7;");
  await expect(page.locator(".cm-editor")).toHaveCount(1);
});

test("clearing local drafts keeps SQL in memory and removes recovery copies", async ({
  page,
}) => {
  await editor(page).fill("SELECT 99");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[0]?.doc)
    .toBe("SELECT 99");
  await page.evaluate(() =>
    localStorage.setItem("sonicdb.sql-workspace.v3.recovery", "fixture"),
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Clear local drafts…" }).click();
  await page.getByRole("button", { name: "Clear drafts", exact: true }).click();
  await expect(
    page.getByText("Drafts cleared.", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(editor(page)).toHaveText("SELECT 99");
  expect((await storedWorkspace(page))?.tabs[0]?.doc).toBe("");
  expect(
    await page.evaluate(() =>
      localStorage.getItem("sonicdb.sql-workspace.v3.recovery"),
    ),
  ).toBeNull();
});
