import { expect, test } from "@playwright/test";
const modifier = process.platform === "darwin" ? "Meta" : "Control";
test.use({ viewport: { width: 900, height: 600 } });

for (const scale of [90, 150]) {
  test(`recent tabs stay open when clicking inside at ${scale}% interface scale`, async ({
    page,
  }) => {
    await page.addInitScript((interfaceScale) => {
      localStorage.setItem(
        "sonicdb.preferences",
        JSON.stringify({ interfaceScale }),
      );
    }, scale);
    await page.goto("/");
    await page
      .getByRole("textbox", { name: "SQL editor" })
      .press(`${modifier}+e`);
    const dialog = page.getByRole("dialog", { name: "Recent tabs" });
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeCloseTo(72, 0);
    await page.mouse.click(box.x + 4, box.y + 4);
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toBeHidden();
  });
}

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
    await menu.getByRole("menuitem", { name: "Duplicate tab" }).click();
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

test("temporarily narrowing the window preserves both panel sizes across a reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/");
  const sidebar = page.getByRole("separator", { name: "Resize sidebar" });
  const results = page.getByRole("separator", { name: "Resize results" });
  await sidebar.press("ArrowRight");
  await results.press("ArrowUp");

  await page.setViewportSize({ width: 800, height: 560 });
  await expect(sidebar).toHaveAttribute("aria-valuenow", "220");
  await expect(results).toHaveAttribute("aria-valuenow", "230");
  await sidebar.press("ArrowRight");
  await results.press("ArrowUp");
  await page.getByRole("button", { name: "Hide connections" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Show connections" }).click();
  await expect(sidebar).toHaveAttribute("aria-valuenow", "220");
  await expect(results).toHaveAttribute("aria-valuenow", "230");

  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(sidebar).toHaveAttribute("aria-valuenow", "296");
  await expect(results).toHaveAttribute("aria-valuenow", "336");

  await page.setViewportSize({ width: 800, height: 560 });
  await expect(sidebar).toHaveAttribute("aria-valuenow", "220");
  await sidebar.press("ArrowLeft");
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(sidebar).toHaveAttribute("aria-valuenow", "204");
  await expect(results).toHaveAttribute("aria-valuenow", "336");

  await page.setViewportSize({ width: 800, height: 560 });
  await expect(results).toHaveAttribute("aria-valuenow", "230");
  await sidebar.dblclick();
  await results.dblclick();
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(sidebar).toHaveAttribute("aria-valuenow", "280");
  await expect(results).toHaveAttribute("aria-valuenow", "320");
});

test("temporarily increasing interface scale preserves both panel sizes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/");
  const sidebar = page.getByRole("separator", { name: "Resize sidebar" });
  const results = page.getByRole("separator", { name: "Resize results" });
  await sidebar.press("ArrowRight");
  await results.press("ArrowUp");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const scale = settings.getByLabel("Interface scale");
  await scale.selectOption("150");
  await expect(sidebar).toHaveAttribute("aria-valuenow", "220");
  await expect(results).toHaveAttribute("aria-valuenow", "203");
  await scale.selectOption("100");
  await settings.getByRole("button", { name: "Done" }).click();
  await expect(sidebar).toHaveAttribute("aria-valuenow", "296");
  await expect(results).toHaveAttribute("aria-valuenow", "336");
});

for (const scale of [125, 150]) {
  test(`sidebar reserves editor space after resizing at ${scale}% scale`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.addInitScript((scale) => {
      localStorage.setItem(
        "sonicdb.preferences",
        JSON.stringify({ interfaceScale: scale }),
      );
      localStorage.setItem(
        "sonicdb:workbench-layout:v1",
        JSON.stringify({ sidebarWidth: 440 }),
      );
    }, scale);
    await page.goto("/");
    const handle = page.getByRole("separator", { name: "Resize sidebar" });
    await page.setViewportSize({ width: 1000, height: 800 });
    const max = Math.max(180, 1000 / (scale / 100) - 580);
    await expect(handle).toHaveAttribute("aria-valuemax", String(max));
    await expect(handle).toHaveAttribute(
      "aria-valuenow",
      String(Math.round(max)),
    );
  });
}
