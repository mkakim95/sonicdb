import type { Page } from "@playwright/test";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Right-click a connection row and choose from its menu, which is where
 * everything a connection can do now lives. `name` null is the first row.
 */
export async function connectionAction(
  page: Page,
  name: string | null,
  item: string,
) {
  const rows = page.locator(".explorer-tree .connection-node");
  const row =
    name === null
      ? rows.first()
      : rows.filter({
          has: page.locator("strong", {
            hasText: new RegExp(`^${escape(name)}$`),
          }),
        });
  await row.click({ button: "right" });
  await page
    .getByRole("menu", { name: /^Connection / })
    .getByRole("menuitem", { name: item, exact: true })
    .click();
}
