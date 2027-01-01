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
test("open SQL tabs survive a reload without a discard warning", async ({
  page,
}) => {
  await editor(page).fill("SELECT 1;");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await editor(page).fill("DELETE FROM draft;");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs.map((tab) => tab.doc))
    .toEqual(["SELECT 1;", "DELETE FROM draft;"]);
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(false);
  await page.reload();
  await expect(editor(page)).toHaveText("DELETE FROM draft;");
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(editor(page)).toHaveText("SELECT 1;");
  await expect(
    page.getByText("SQL text not saved between sessions"),
  ).toHaveCount(0);
});
test("a saved SQL tab closes without prompting and reopens with its text", async ({
  page,
}) => {
  await editor(page).fill("delete from important;");
  await page.getByRole("button", { name: "Close important" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("tab", { name: "Query 2", exact: true }),
  ).toBeVisible();
  await editor(page).press(`${modifier}+Shift+t`);
  await expect(
    page.getByRole("tab", { name: "important", exact: true }),
  ).toBeVisible();
  await expect(editor(page)).toHaveText("delete from important;");
});
test("tab menu closes neighbors and drag changes their order", async ({
  page,
}) => {
  await editor(page).press(`${modifier}+t`);
  await editor(page).press(`${modifier}+t`);
  await page
    .locator(".tab-item")
    .first()
    .dragTo(page.locator(".tab-item").nth(2), {
      targetPosition: { x: 110, y: 20 },
    });
  await expect(page.locator(".sql-tabs [role=tab]")).toHaveText([
    "SQLQuery 2No connection",
    "SQLQuery 3No connection",
    "SQLQuery 1No connection",
  ]);
  await page.getByRole("tab", { name: "Query 2" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close to the right" }).click();
  await expect(page.locator(".sql-tabs [role=tab]")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Query 2" })).toBeVisible();
});
test("the tab context menu stays beside the clicked tab", async ({ page }) => {
  const tab = page.getByRole("tab", { name: "Query 1", exact: true });
  const menu = page.locator(".tab-context-menu");
  for (const hideTree of [false, true]) {
    if (hideTree)
      await page.getByRole("button", { name: "Hide connections" }).click();
    const tabBox = await tab.boundingBox();
    if (!tabBox) throw new Error("SQL tab is not visible");
    await page.mouse.click(tabBox.x + 40, tabBox.y + tabBox.height / 2, {
      button: "right",
    });
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    if (!menuBox) throw new Error("SQL tab menu is not visible");
    expect(Math.abs(menuBox.x - tabBox.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(menuBox.y - tabBox.y - tabBox.height)).toBeLessThanOrEqual(
      2,
    );
    await page.keyboard.press("Escape");
  }

  for (let index = 0; index < 8; index++)
    await page.getByRole("button", { name: "New SQL tab" }).click();
  const scrolledTab = page.getByRole("tab", {
    name: "Query 5",
    exact: true,
  });
  await scrolledTab.scrollIntoViewIfNeeded();
  const tabBox = await scrolledTab.boundingBox();
  if (!tabBox) throw new Error("Scrolled SQL tab is not visible");
  await page.mouse.click(tabBox.x + 40, tabBox.y + tabBox.height / 2, {
    button: "right",
  });
  await expect(menu).toBeVisible();
  const menuBox = await menu.boundingBox();
  if (!menuBox) throw new Error("SQL tab menu is not visible");
  expect(Math.abs(menuBox.x - tabBox.x)).toBeLessThanOrEqual(2);
});
test("middle click closes a tab, and the menu closes others or all", async ({
  page,
}) => {
  await editor(page).press(`${modifier}+t`);
  await editor(page).press(`${modifier}+t`);
  await page.getByRole("tab", { name: "Query 2" }).click({ button: "middle" });
  await expect(page.getByRole("tab", { name: "Query 2" })).toHaveCount(0);
  await editor(page).press(`${modifier}+Shift+t`);
  await expect(page.getByRole("tab", { name: "Query 2" })).toBeVisible();
  await page.getByRole("tab", { name: "Query 2" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close others" }).click();
  await expect(page.locator(".sql-tabs [role=tab]")).toHaveCount(1);
  await page.getByRole("tab", { name: "Query 2" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close all" }).click();
  await expect(page.getByRole("tab", { name: "Query 2" })).toHaveCount(0);
  await expect(page.locator(".sql-tabs [role=tab]")).toHaveCount(1);
});
test("shortcuts create and close tabs and search is available", async ({
  page,
}) => {
  await editor(page).press(`${modifier}+t`);
  await expect(
    page.getByRole("tab", { name: "Query 2", exact: true }),
  ).toBeVisible();
  await editor(page).press(`${modifier}+w`);
  await expect(
    page.getByRole("tab", { name: "Query 1", exact: true }),
  ).toBeVisible();
  await editor(page).press(`${modifier}+f`);
  await expect(page.locator(".cm-search")).toBeVisible();
});
test("the active tab stays visible once the strip overflows", async ({
  page,
}) => {
  // toBeVisible() passes for a tab scrolled out of its own container, so the
  // assertion has to compare the tab's box with the strip's.
  const withinStrip = (name: string) =>
    page.getByRole("tab", { name, exact: true }).evaluate((tab: Element) => {
      const strip = tab.closest(".sql-tabs");
      if (!strip) throw new Error("tab is not inside the strip");
      const stripBox = strip.getBoundingClientRect();
      const tabBox = tab.getBoundingClientRect();
      return (
        tabBox.left >= stripBox.left - 1 && tabBox.right <= stripBox.right + 1
      );
    });

  for (let index = 0; index < 9; index++)
    await editor(page).press(`${modifier}+t`);
  const strip = page.locator(".sql-tabs");
  expect(
    await strip.evaluate((node) => node.scrollWidth > node.clientWidth),
  ).toBe(true);
  await expect(
    page.getByRole("tab", { name: "Query 10", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  expect(await withinStrip("Query 10")).toBe(true);

  // Switching back has to scroll the other way.
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  expect(await withinStrip("Query 1")).toBe(true);
});

test("workspace tabs shrink to fit and scroll only after reaching their minimum", async ({
  page,
}) => {
  await page.setViewportSize({ width: 850, height: 800 });
  const add = page.getByRole("button", { name: "New SQL tab" });
  const strip = page.getByRole("tablist", { name: "SQL tabs", exact: true });
  for (let i = 0; i < 3; i++) await add.click();
  const overflow = () =>
    strip.evaluate((element) => element.scrollWidth - element.clientWidth);
  await expect.poll(overflow).toBeLessThanOrEqual(1);
  const width = (await strip.locator(".tab-item").last().boundingBox())!.width;
  expect(width).toBeGreaterThanOrEqual(120);
  expect(width).toBeLessThan(200);
  await add.click();
  await expect.poll(overflow).toBeGreaterThan(1);
});

test("crossing descendants of a tab preserves its drag insertion marker", async ({
  page,
}) => {
  await page.getByRole("button", { name: "New SQL tab" }).click();
  const items = page
    .getByRole("tablist", { name: "SQL tabs", exact: true })
    .locator(".tab-item");
  await items.first().dispatchEvent("dragstart");
  const target = items.nth(1);
  await target.dispatchEvent("dragover");
  await expect(target).toHaveClass(/insert-(before|after)/);
  await target.evaluate((tab) => {
    tab.querySelector(".tab-title")!.dispatchEvent(
      new DragEvent("dragleave", {
        bubbles: true,
        relatedTarget: tab.querySelector(".tab-close"),
      }),
    );
  });
  await expect(target).toHaveClass(/insert-(before|after)/);
  await target.evaluate((tab) => {
    tab.dispatchEvent(
      new DragEvent("dragleave", {
        bubbles: true,
        relatedTarget: tab.parentElement,
      }),
    );
  });
  await expect(target).not.toHaveClass(/insert-(before|after)/);
});
test("empty panels and disabled execution do not pretend to connect", async ({
  page,
}) => {
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
  await expect(page.getByText("No connections yet")).toBeVisible();
  await page.getByRole("tab", { name: "Messages", exact: true }).click();
  await expect(page.getByText("No messages yet")).toBeVisible();
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  await expect(page.getByText("Your results will appear here")).toBeVisible();
});
test("scroll and selection survive tab switches", async ({ page }) => {
  await editor(page).fill(
    Array.from({ length: 400 }, (_, i) => `select ${i};`).join("\n"),
  );
  await editor(page).press(`${modifier}+Home`);
  await editor(page).press("Shift+ArrowRight");
  await page.locator(".cm-scroller").evaluate((el) => {
    el.scrollTop = 1800;
  });
  await page.waitForTimeout(150);
  const before = await page
    .locator(".cm-scroller")
    .evaluate((el) => el.scrollTop);
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect
    .poll(() => page.locator(".cm-scroller").evaluate((el) => el.scrollTop))
    .toBeGreaterThan(before - 60);
  // The selection may be outside the visible viewport; replacing it proves it survived.
  await editor(page).press("x");
  await editor(page).press(`${modifier}+Home`);
  await expect(page.locator(".cm-line").first()).toHaveText("xelect 0;");
});
test("panels resize by keyboard without overflowing the window", async ({
  page,
}) => {
  const sidebar = page.getByRole("separator", { name: "Resize sidebar" });
  const before = Number(await sidebar.getAttribute("aria-valuenow"));
  await sidebar.press("ArrowRight");
  expect(Number(await sidebar.getAttribute("aria-valuenow"))).toBeGreaterThan(
    before,
  );
  const results = page.getByRole("separator", { name: "Resize results" });
  const height = Number(await results.getAttribute("aria-valuenow"));
  await results.press("ArrowUp");
  expect(Number(await results.getAttribute("aria-valuenow"))).toBeGreaterThan(
    height,
  );
  await page.setViewportSize({ width: 900, height: 600 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
test("hiding the tree restores its width and survives a reload", async ({
  page,
}) => {
  const sidebar = page.getByRole("complementary", {
    name: "Connections",
  });
  const handle = page.getByRole("separator", { name: "Resize sidebar" });
  await handle.press("ArrowRight");
  const width = await sidebar.evaluate(
    (element) => element.getBoundingClientRect().width,
  );

  await page.getByRole("button", { name: "Hide connections" }).click();
  await expect(sidebar).toBeHidden();
  await expect(handle).toBeHidden();
  await page.reload();
  await expect(sidebar).toBeHidden();

  await page.getByRole("button", { name: "Show connections" }).click();
  await expect(sidebar).toBeVisible();
  expect(
    await sidebar.evaluate((element) => element.getBoundingClientRect().width),
  ).toBe(width);
});
test("expanded results and editor restore the prior split after reload", async ({
  page,
}) => {
  const results = page.getByRole("region", { name: "Query output" });
  const queryEditor = page.getByRole("region", { name: "Query editor" });
  const handle = page.getByRole("separator", { name: "Resize results" });
  await editor(page).fill("SELECT 42;");
  await handle.press("ArrowUp");
  const height = await results.evaluate(
    (element) => element.getBoundingClientRect().height,
  );

  await results.getByRole("button", { name: "Expand results" }).click();
  await expect(queryEditor).toBeHidden();
  await expect(handle).toBeHidden();
  expect(
    await results.evaluate((element) => element.getBoundingClientRect().height),
  ).toBeGreaterThan(height);
  await page.reload();
  await expect(queryEditor).toBeHidden();
  await page.getByRole("button", { name: "Restore results" }).click();
  await expect(queryEditor).toBeVisible();
  expect(
    await results.evaluate((element) => element.getBoundingClientRect().height),
  ).toBe(height);
  await expect(editor(page)).toHaveText("SELECT 42;");

  await page
    .locator(".query-controls")
    .getByRole("button", { name: "Expand editor" })
    .click();
  await expect(results).toBeHidden();
  await expect(handle).toBeHidden();
  await page.reload();
  await expect(results).toBeHidden();
  await page.getByRole("button", { name: "Restore editor" }).click();
  await expect(results).toBeVisible();
  expect(
    await results.evaluate((element) => element.getBoundingClientRect().height),
  ).toBe(height);
  await expect(editor(page)).toHaveText("SELECT 42;");
});
for (const colorScheme of ["light", "dark"] as const) {
  test(`system ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator(".workbench")).toBeVisible();
    // Dark is the default; the OS preference only matters once System is chosen.
    await expect(page.locator(".workbench")).toHaveCSS(
      "background-color",
      "rgb(22, 27, 29)",
    );
    await page.screenshot({ path: `artifacts/workbench-${colorScheme}.png` });
  });
}
for (const bytes of [1024, 102400, 1048576]) {
  test(`editor remains interactive with ${bytes} bytes SQL`, async ({
    page,
  }) => {
    const line = "select account_id, created_at from events where id = 42;\n";
    const text = line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
    const lines = text.split("\n");
    const expectedCursor = `Ln ${lines.length}, Col ${lines.at(-1)!.length + 1}`;
    await editor(page).evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, text);
    await expect(page.locator(".status-bar")).toContainText(expectedCursor);
    await page.getByRole("button", { name: "New SQL tab" }).click();
    await editor(page).fill("select 1;");
    await expect(editor(page)).toHaveText("select 1;");
    await page.getByRole("tab", { name: "events", exact: true }).click();
    await expect(page.locator(".cm-editor")).toHaveCount(1);
    await expect(page.locator(".status-bar")).toContainText(expectedCursor);
    await expect(page.locator(".cm-line").last()).toHaveText(lines.at(-1)!);
    await editor(page).press("x");
    await expect(page.locator(".cm-line").last()).toHaveText(
      lines.at(-1)! + "x",
    );
    expect(await page.locator(".cm-line").count()).toBeLessThan(250);
  });
}

test("tab actions duplicate SQL independently and support keyboard navigation", async ({
  page,
}) => {
  const first = page.getByRole("tab", { name: "Query 1", exact: true });
  await editor(page).fill("select 42;");
  await first.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "Close others" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("menuitem", { name: "Close to the right" }),
  ).toBeDisabled();
  await page.getByRole("menuitem", { name: "Duplicate tab" }).click();
  const copy = page.getByRole("tab", { name: "Query 1 (copy)", exact: true });
  await expect(copy).toHaveAttribute("aria-selected", "true");
  await expect(editor(page)).toHaveText("select 42;");
  await editor(page).fill("select 99;");
  await copy.press("Home");
  await expect(first).toBeFocused();
  await expect(editor(page)).toHaveText("select 42;");
  await first.press("End");
  await expect(copy).toBeFocused();
  await copy.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Rename tab" }).click();
  await page.getByLabel("Tab name").fill("Report");
  await page.getByLabel("Tab name").press("Enter");
  await expect(page).toHaveTitle("Report — No connection — SonicDB");
  await page.getByRole("button", { name: "List workspace tabs" }).click();
  const tabs = page.getByRole("menu", { name: "Workspace tabs" });
  const firstChoice = tabs.getByRole("menuitemradio", { name: /Query 1/ });
  const activeChoice = tabs.getByRole("menuitemradio", { name: /Report/ });
  await expect(activeChoice).toHaveAttribute("aria-checked", "true");
  const firstTitle = await firstChoice
    .getByText("Query 1", { exact: true })
    .boundingBox();
  const activeTitle = await activeChoice
    .getByText("Report", { exact: true })
    .boundingBox();
  expect(activeTitle!.x).toBeCloseTo(firstTitle!.x);
  await expect(activeChoice.getByText("✓", { exact: true })).toBeVisible();
  await firstChoice.click();
  await expect(first).toHaveAttribute("aria-selected", "true");
});

test("new tab shows editor after expanding results", async ({ page }) => {
  await page.getByRole("button", { name: "Expand results" }).click();
  await page.keyboard.press(modifier + "+t");
  await expect(editor(page)).toBeFocused();
  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(editor(page)).toBeHidden();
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
