import type { Page } from "@playwright/test";
export async function chooseConnection(page: Page, id: string) {
  await page
    .getByRole("button", { name: "Query connection", exact: true })
    .click();
  await page
    .getByRole("menu", { name: "Query connections" })
    .locator(`[data-profile-id=${JSON.stringify(id)}]`)
    .click();
}
