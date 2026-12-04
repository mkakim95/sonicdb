import { expect, test } from "@playwright/test";
const modifier = process.platform === "darwin" ? "Meta" : "Control";
test.use({ viewport: { width: 900, height: 600 } });
for (const scale of [125, 150]) {
  test(`tab menu and navigation stay reachable at ${scale}% interface scale`, async ({
    page,
  }) => {
    await page.addInitScript((scale) => {
      localStorage.setItem(
        "sonicdb.preferences",
        JSON.stringify({ interfaceScale: scale }),
      );
      localStorage.setItem(
        "sonicdb.sql-workspace.v3",
        JSON.stringify({
          version: 3,
          nextId: 9,
          activeId: "sql-8",
          tabs: Array.from({ length: 8 }, (_, i) => ({
            id: `sql-${i + 1}`,
            title: `Query ${i + 1}`,
            doc: "",
          })),
        }),
      );
    }, scale);
    await page.goto("/");
    const active = page.getByRole("tab", { name: "Query 8", exact: true });
    await active.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "SQL tab actions" });
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(901);
    expect(box.y + box.height).toBeLessThanOrEqual(601);
    await menu.getByRole("menuitem", { name: "Duplicate Tab" }).click();
    await expect(
      page.getByRole("tab", { name: "Query 8 (copy)" }),
    ).toHaveAttribute("aria-selected", "true");
    await page
      .getByRole("textbox", { name: "SQL editor" })
      .press(`${modifier}+1`);
    await expect(
      page.getByRole("tab", { name: "Query 1", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page
      .getByRole("textbox", { name: "SQL editor" })
      .press("Control+Tab");
    await expect(
      page.getByRole("tab", { name: "Query 2", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  });
}
