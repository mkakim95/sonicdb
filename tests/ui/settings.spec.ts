import { chooseConnection } from "./chooseConnection";
import { installNativeMock } from "./nativeMock";
import { test, expect, type Page } from "@playwright/test";

const KEY = "sonicdb.preferences";
const DEFAULTS = {
  theme: "dark",
  interfaceScale: 100,
  editorFontSize: 13,
  editorLineWrapping: false,
  defaultPageSize: 500,
  transactionWarningSeconds: 60,
  autoReconnect: true,
};

/** A desktop shell with one connection: enough for the Tx menu to open. */
async function desktop(page: Page) {
  await installNativeMock(page, () => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          {
            list_connections: () => [
              {
                ...window.__nativeProfileDefaults,
                id: "p1",
                name: "Warehouse",
                engine: "postgresql" as const,
                host: "localhost",
                port: 5432,
                database: "test",
                username: "me",
                tlsMode: "disable" as const,
                connectTimeoutSeconds: 10,
                queryTimeoutSeconds: 30,
                hasPassword: false,
              },
            ],
          },
          { plugins: { "plugin:event|listen": () => 1 } },
        ),
      },
    });
  });
}

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const stored = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), KEY);
const openFromFooter = (page: Page) =>
  page.getByRole("button", { name: "Settings", exact: true }).click();

test("the footer opens one small dialog with the settings at their defaults", async ({
  page,
}) => {
  await page.goto("/");
  // WebKit does not focus a button it clicks, so the opener is reached by
  // keyboard here: that is the path on which focus has somewhere to return.
  await page.getByRole("button", { name: "Settings", exact: true }).focus();
  await page.keyboard.press("Enter");
  const dialog = settings(page);
  await expect(dialog).toBeVisible();
  for (const group of ["Appearance", "Editor", "Data", "Transactions"])
    await expect(dialog.getByRole("group", { name: group })).toBeVisible();
  await expect(dialog.getByLabel("Theme")).toHaveValue("dark");
  await expect(dialog.getByLabel("Interface scale")).toHaveValue("100");
  await expect(dialog.getByLabel("SQL font size")).toHaveValue("13");
  await expect(dialog.getByLabel("Wrap long lines")).not.toBeChecked();
  await expect(dialog.getByLabel("Default page size")).toHaveValue("500");
  await expect(dialog.getByLabel("Transaction warning seconds")).toHaveValue(
    "60",
  );
  await expect(
    dialog.getByText("Applies to new Open data tabs."),
  ).toBeVisible();
  await expect(
    dialog.getByText("Resets only the settings shown here."),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  // Nothing is written until something changes.
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(
    null,
  );
  await dialog.getByRole("button", { name: "Done" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toBeFocused();
});

test("interface scale enlarges controls without changing the chosen SQL font size", async ({
  page,
}) => {
  await page.goto("/");
  const settingsButton = page.getByRole("button", {
    name: "Settings",
    exact: true,
  });
  const before = await settingsButton.boundingBox();
  await openFromFooter(page);
  await settings(page).getByLabel("Interface scale").selectOption("125");
  const after = await settingsButton.boundingBox();
  expect(after!.height).toBeGreaterThan(before!.height * 1.15);
  expect(
    await page
      .locator(".cm-content")
      .evaluate((element) => getComputedStyle(element).fontSize),
  ).toBe("13px");
  expect(
    await page
      .locator(".workbench")
      .evaluate((element) => Math.round(element.getBoundingClientRect().width)),
  ).toBe(1200);
  await page.reload();
  await openFromFooter(page);
  await expect(settings(page).getByLabel("Interface scale")).toHaveValue("125");
  await settings(page).getByLabel("SQL font size").selectOption("18");
  await expect(settings(page).getByLabel("Interface scale")).toHaveValue("125");
});

test("small labels are readable in the dark theme", async ({ page }) => {
  await page.goto("/");
  for (const selector of [
    ".status-bar",
    ".settings-toggle",
    '.tab-item > [role="tab"]',
  ])
    expect(
      await page
        .locator(selector)
        .evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
    ).toBeGreaterThanOrEqual(12);
});

test("error text and accented labels meet contrast requirements in each theme", async ({
  page,
}) => {
  await page.goto("/");
  await openFromFooter(page);
  for (const theme of ["dark", "light", "umber"]) {
    await settings(page).getByLabel("Theme").selectOption(theme);
    const pairs = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const luminance = (token: string) => {
        const hex = style.getPropertyValue(token).trim().slice(1);
        return [0, 2, 4].reduce((sum, offset, index) => {
          const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
          return (
            sum +
            (channel <= 0.04045
              ? channel / 12.92
              : ((channel + 0.055) / 1.055) ** 2.4) *
              [0.2126, 0.7152, 0.0722][index]
          );
        }, 0);
      };
      return [
        ["--muted", "--editor"],
        ["--muted", "--accent-soft"],
        ["--accent", "--accent-soft"],
        ["--error-text", "--editor"],
        ["--error-text", "--surface"],
        ["--error-text", "--panel"],
      ].map(([foreground, background]) => {
        const a = luminance(foreground);
        const b = luminance(background);
        return {
          foreground,
          background,
          ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        };
      });
    });
    for (const pair of pairs)
      expect(
        pair.ratio,
        `${theme} ${pair.foreground} on ${pair.background}`,
      ).toBeGreaterThanOrEqual(4.5);
  }
});

test("Umber applies the warm palette and is restored from settings", async ({
  page,
}) => {
  await page.goto("/");
  await openFromFooter(page);
  const theme = settings(page).getByLabel("Theme");
  await expect(theme.getByRole("option", { name: "Umber" })).toHaveAttribute(
    "value",
    "umber",
  );
  await theme.selectOption("umber");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "umber");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(page.locator(".sidebar")).toHaveCSS(
    "background-color",
    "rgb(22, 20, 19)",
  );
  for (const selector of [
    ".tab-bar",
    ".output-header",
    ".status-bar",
    ".cm-gutters",
  ])
    await expect(page.locator(selector)).toHaveCSS(
      "background-color",
      "rgb(27, 25, 24)",
    );
  for (const selector of [".editor-toolbar", ".cm-editor"])
    await expect(page.locator(selector)).toHaveCSS(
      "background-color",
      "rgb(31, 29, 28)",
    );
  await expect(page.locator(".resize-handle.x")).toHaveCSS(
    "background-color",
    "rgb(52, 48, 45)",
  );
  expect((await stored(page)).theme).toBe("umber");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "umber");
  await openFromFooter(page);
  await expect(settings(page).getByLabel("Theme")).toHaveValue("umber");
});

test("the Tx menu opens the same dialog, and Escape hands focus back to Tx", async ({
  page,
}) => {
  await desktop(page);
  await page.goto("/");
  await chooseConnection(page, "p1");
  await page.getByRole("button", { name: /^Tx:/ }).click();
  await page.getByRole("menuitem", { name: "Transaction settings…" }).click();
  await expect(settings(page)).toBeVisible();
  await expect(settings(page).getByLabel("Theme")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings(page)).toBeHidden();
  await expect(page.getByRole("button", { name: /^Tx:/ })).toBeFocused();
});

test("every change applies at once and survives a reload", async ({ page }) => {
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page);
  await dialog.getByLabel("Theme").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await dialog.getByLabel("Interface scale").selectOption("125");
  await dialog.getByLabel("SQL font size").selectOption("16");
  await dialog.getByLabel("Wrap long lines").check();
  await dialog.getByLabel("Default page size").selectOption("1000");
  await dialog
    .getByRole("group", { name: "Sessions" })
    .getByLabel(
      "Reconnect dropped sessions on Run when no session state would be lost",
    )
    .uncheck();
  await dialog.getByLabel("Transaction warning seconds").fill("9");
  // Closing straight after typing still takes the value.
  await page.keyboard.press("Escape");
  expect(await stored(page)).toEqual({
    theme: "light",
    interfaceScale: 125,
    editorFontSize: 16,
    editorLineWrapping: true,
    defaultPageSize: 1000,
    transactionWarningSeconds: 9,
    autoReconnect: false,
  });

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await openFromFooter(page);
  await expect(dialog.getByLabel("Theme")).toHaveValue("light");
  await expect(dialog.getByLabel("Interface scale")).toHaveValue("125");
  await expect(dialog.getByLabel("SQL font size")).toHaveValue("16");
  await expect(dialog.getByLabel("Wrap long lines")).toBeChecked();
  await expect(dialog.getByLabel("Default page size")).toHaveValue("1000");
  await expect(dialog.getByLabel("Transaction warning seconds")).toHaveValue(
    "9",
  );
  await expect(
    dialog.getByLabel(
      "Reconnect dropped sessions on Run when no session state would be lost",
    ),
  ).not.toBeChecked();
});

test("Reset returns only the settings values, and leaves the layout alone", async ({
  page,
}) => {
  await page.addInitScript((key) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      key,
      JSON.stringify({
        theme: "light",
        interfaceScale: 125,
        editorFontSize: 20,
        editorLineWrapping: true,
        defaultPageSize: 100,
        transactionWarningSeconds: 5,
      }),
    );
    localStorage.setItem(
      "sonicdb:workbench-layout:v1",
      JSON.stringify({ sidebarWidth: 300, resultsHeight: 200 }),
    );
  }, KEY);
  await page.goto("/");
  await page.getByRole("textbox", { name: "SQL editor" }).fill("select 42;");
  await openFromFooter(page);
  await settings(page).getByRole("button", { name: "Reset settings" }).click();
  await settings(page).getByRole("button", { name: "Confirm reset" }).click();
  await expect(settings(page).getByLabel("Theme")).toHaveValue("dark");
  await expect(settings(page).getByLabel("Interface scale")).toHaveValue("100");
  await expect(settings(page).getByLabel("SQL font size")).toHaveValue("13");
  await expect(settings(page).getByLabel("Wrap long lines")).not.toBeChecked();
  await expect(settings(page).getByLabel("Default page size")).toHaveValue(
    "500",
  );
  await expect(
    settings(page).getByLabel("Transaction warning seconds"),
  ).toHaveValue("60");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await stored(page)).toEqual(DEFAULTS);
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("sonicdb:workbench-layout:v1")!),
    ),
  ).toEqual({ sidebarWidth: 300, resultsHeight: 200 });
  await settings(page).getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "select 42;",
  );
});

test("System follows the OS, and an explicit theme ignores it", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await openFromFooter(page);
  await settings(page).getByLabel("Theme").selectOption("system");
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveAttribute("data-theme", "light");
  expect((await stored(page)).theme).toBe("system");

  await settings(page).getByLabel("Theme").selectOption("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveAttribute("data-theme", "dark");
  await settings(page).getByLabel("Theme").selectOption("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(
    await page.evaluate(
      () => getComputedStyle(document.documentElement).colorScheme,
    ),
  ).toBe("light");
  // The connection menu trigger follows a theme changed at runtime.
  const select = page.getByLabel("Query connection");
  await expect(select).toHaveCSS("background-color", "rgb(236, 239, 240)");
  await settings(page).getByLabel("Theme").selectOption("dark");
  await expect(select).toHaveCSS("background-color", "rgb(20, 26, 28)");
});

test("a stored Light theme is in place before the workbench is first drawn", async ({
  page,
}) => {
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ theme: "light" }));
    const seen: (string | null)[] = [];
    (window as any).__themeAtFirstDraw = seen;
    new MutationObserver((_, observer) => {
      if (!document.querySelector(".workbench")) return;
      seen.push(document.documentElement.getAttribute("data-theme"));
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  }, KEY);
  await page.goto("/");
  await expect(page.locator(".workbench")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__themeAtFirstDraw)).toEqual(
    ["light"],
  );
  const background = await page.evaluate(
    () =>
      getComputedStyle(document.querySelector(".workbench")!).backgroundColor,
  );
  expect(background).not.toBe("rgb(22, 27, 29)");
});

test("storage that cannot be written leaves the app working and says so calmly", async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as any).__refuseWrites = true;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if ((window as any).__refuseWrites && key === "sonicdb.preferences")
        throw new DOMException("Quota", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.goto("/");
  await openFromFooter(page);
  const message = settings(page).getByText(
    "Settings could not be saved. Changes apply for this session.",
  );
  await expect(message).toHaveCount(0);
  await settings(page).getByLabel("Theme").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(message).toBeVisible();
  await page.evaluate(() => ((window as any).__refuseWrites = false));
  await settings(page).getByLabel("Default page size").selectOption("100");
  await expect(message).toHaveCount(0);
});

test("a store that cannot even be read still starts the app on defaults", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
  });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openFromFooter(page);
  await expect(settings(page).getByLabel("Theme")).toHaveValue("dark");
});

test("the dialog fits a 900×600 window and every control is reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page);
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(600);
  expect(box.x + box.width).toBeLessThanOrEqual(900);
  await dialog
    .getByRole("button", { name: "Reset settings" })
    .scrollIntoViewIfNeeded();
  await expect(
    dialog.getByRole("button", { name: "Reset settings" }),
  ).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeInViewport();
  await dialog.getByLabel("Interface scale").selectOption("150");
  const enlarged = (await dialog.boundingBox())!;
  expect(enlarged.y).toBeGreaterThanOrEqual(0);
  expect(enlarged.y + enlarged.height).toBeLessThanOrEqual(600);
  expect(enlarged.x + enlarged.width).toBeLessThanOrEqual(900);
  await dialog.getByRole("button", { name: "Done" }).scrollIntoViewIfNeeded();
  await expect(dialog.getByRole("button", { name: "Done" })).toBeInViewport();
  await dialog.getByRole("button", { name: "Done" }).click();
  for (const control of [
    page.getByRole("button", { name: "Run query" }),
    page.getByLabel("Query connection"),
    page.getByRole("textbox", { name: "SQL editor" }),
    page.getByRole("button", { name: "Settings", exact: true }),
  ]) {
    const bounds = (await control.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(900);
  }
});

test("every control works from the keyboard and focus stays in the dialog", async ({
  page,
}) => {
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page);
  // WebKit's Tab reaches fields and pop-ups by default and Option-Tab
  // everything else; either way it must not leave the modal dialog.
  await dialog.getByLabel("Theme").focus();
  for (let step = 0; step < 12; step++) {
    await page.keyboard.press(step % 2 ? "Alt+Tab" : "Tab");
    // The native modal makes the page behind it inert; focus may pass
    // through the window's own chrome (the body), never to the workbench.
    expect(
      await page.evaluate(() => {
        const active = document.activeElement;
        return (
          !active ||
          active === document.body ||
          !!active.closest('dialog[aria-label="Settings"]')
        );
      }),
    ).toBe(true);
  }
  await dialog.getByLabel("SQL font size").focus();
  await page.keyboard.press("ArrowDown");
  await dialog.getByLabel("Wrap long lines").focus();
  await page.keyboard.press("Space");
  await expect(dialog.getByLabel("Wrap long lines")).toBeChecked();
  expect((await stored(page)).editorLineWrapping).toBe(true);
  await dialog.getByLabel("Transaction warning seconds").fill("45");
  await page.keyboard.press("Enter");
  expect((await stored(page)).transactionWarningSeconds).toBe(45);
  await dialog.getByRole("button", { name: "Reset settings" }).focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Confirm reset" }).click();
  expect(await stored(page)).toEqual(DEFAULTS);
});

const modifier = process.platform === "darwin" ? "Meta" : "Control";
const sqlEditor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });
const editorFontSize = (page: Page) =>
  page.evaluate(() => ({
    content: getComputedStyle(document.querySelector(".cm-content")!).fontSize,
    gutter: getComputedStyle(document.querySelector(".cm-gutters")!).fontSize,
    body: getComputedStyle(document.body).fontSize,
  }));

test("font size and wrapping reach the one editor without changing its text", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(
    () =>
      ((window as any).__editorElement = document.querySelector(".cm-editor")),
  );
  const long = `select ${Array.from({ length: 60 }, (_, i) => `column_${i}`).join(", ")} from wide_table;`;
  await sqlEditor(page).fill(long);
  const overflows = () =>
    page.evaluate(() => {
      const scroller = document.querySelector(".cm-scroller")!;
      return scroller.scrollWidth > scroller.clientWidth + 1;
    });
  expect(await overflows()).toBe(true);

  await openFromFooter(page);
  for (const size of ["11", "20", "13"]) {
    await settings(page).getByLabel("SQL font size").selectOption(size);
    expect(await editorFontSize(page)).toEqual({
      content: `${size}px`,
      gutter: `${size}px`,
      body: "13px",
    });
  }
  await settings(page).getByLabel("Wrap long lines").check();
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  expect(await overflows()).toBe(false);
  await settings(page).getByLabel("Wrap long lines").uncheck();
  await expect(page.locator(".cm-content")).not.toHaveClass(/cm-lineWrapping/);
  expect(await overflows()).toBe(true);
  await settings(page).getByRole("button", { name: "Done" }).click();

  // Wrapping is drawn, never written: the document still holds one line.
  expect(
    await page.evaluate(() => document.querySelectorAll(".cm-line").length),
  ).toBe(1);
  await expect(sqlEditor(page)).toHaveText(long);
  expect(
    await page.evaluate(
      () =>
        (window as any).__editorElement ===
        document.querySelector(".cm-editor"),
    ),
  ).toBe(true);
});

test("a tab shown after a setting changed takes it, and keeps its own undo", async ({
  page,
}) => {
  await page.goto("/");
  await sqlEditor(page).fill("select 42;");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await sqlEditor(page).fill("select 7;");
  await openFromFooter(page);
  await settings(page).getByLabel("SQL font size").selectOption("18");
  await settings(page).getByLabel("Wrap long lines").check();
  await settings(page).getByLabel("Theme").selectOption("light");
  await settings(page).getByRole("button", { name: "Done" }).click();

  await page.getByRole("tab", { name: "Query 1", exact: true }).click();
  await expect(sqlEditor(page)).toHaveText("select 42;");
  expect((await editorFontSize(page)).content).toBe("18px");
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  await expect(page.locator(".cm-editor")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await sqlEditor(page).press(`${modifier}+z`);
  await expect(sqlEditor(page).locator(".cm-placeholder")).toBeVisible();
  await sqlEditor(page).press(`${modifier}+Shift+z`);
  await expect(sqlEditor(page)).toHaveText("select 42;");

  await page.getByRole("tab", { name: "Query 2", exact: true }).click();
  await expect(sqlEditor(page)).toHaveText("select 7;");
  await expect(page.locator(".cm-editor")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await expect(page.locator(".cm-editor")).toHaveCount(1);

  // A new tab is born in the chosen look.
  await page.getByRole("button", { name: "New SQL tab" }).click();
  expect((await editorFontSize(page)).content).toBe("18px");
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
});

test("the editor follows the theme, and its selection stays visible in Light", async ({
  page,
}) => {
  await page.goto("/");
  await sqlEditor(page).fill("select 1 from orders;");
  const selection = async () => {
    await sqlEditor(page).press(`${modifier}+a`);
    await expect(
      page.locator(".cm-selectionBackground").first(),
    ).toBeAttached();
    return page.evaluate(
      () =>
        getComputedStyle(document.querySelector(".cm-selectionBackground")!)
          .backgroundColor,
    );
  };
  // --editor-selection in each theme, not CodeMirror's own greys.
  expect(await selection()).toBe("rgb(39, 61, 89)");
  await openFromFooter(page);
  await settings(page).getByLabel("Theme").selectOption("light");
  await settings(page).getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".cm-editor")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  expect(await selection()).toBe("rgb(207, 224, 246)");
});

test("changing settings asks the backend for nothing", async ({ page }) => {
  await installNativeMock(page, () => {
    const calls: string[] = [];
    (window as any).__calls = calls;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke(
          { list_connections: () => [] },
          {
            plugins: { "plugin:event|listen": () => 1 },
            onInvoke: (command) => {
              calls.push(command);
            },
          },
        ),
      },
    });
  });
  await page.goto("/");
  await sqlEditor(page).fill("select 1;");
  await openFromFooter(page);
  await page.waitForTimeout(300);
  const before = await page.evaluate(() => [...(window as any).__calls]);
  await settings(page).getByLabel("Theme").selectOption("light");
  await settings(page).getByLabel("SQL font size").selectOption("16");
  await settings(page).getByLabel("Wrap long lines").check();
  await settings(page).getByLabel("Default page size").selectOption("1000");
  await settings(page).getByLabel("Transaction warning seconds").fill("30");
  await settings(page).getByRole("button", { name: "Reset settings" }).click();
  await settings(page).getByRole("button", { name: "Confirm reset" }).click();
  await settings(page).getByRole("button", { name: "Done" }).click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).__calls)).toEqual(before);
});

test("the palette opens by shortcut, runs a command and shows keyboard help", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator(".cm-content").focus();
  await page.keyboard.press("Meta+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const search = palette.getByRole("combobox", { name: "Search commands" });
  await expect(search).toBeFocused();
  await expect
    .soft(palette.locator(".palette-group").first())
    .not.toHaveCSS("cursor", "pointer");
  const initialSearch = await search.boundingBox();
  await search.fill("theme light");
  await expect(palette.getByRole("option")).toHaveCount(1);
  const filteredSearch = await search.boundingBox();
  expect(filteredSearch!.y).toBeCloseTo(initialSearch!.y);
  await search.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.keyboard.press("Shift+Meta+P");
  await palette.getByRole("button", { name: "Keyboard shortcuts" }).click();
  await expect(
    palette.getByText("Open command palette", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
});

test("the palette keeps search in place while scrolling a short, zoomed command list", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 450 });
  await page.addInitScript(
    ({ key, defaults }) => {
      localStorage.setItem(
        key,
        JSON.stringify({ ...defaults, interfaceScale: 150 }),
      );
    },
    { key: KEY, defaults: DEFAULTS },
  );
  await page.goto("/");
  await page.locator(".cm-content").press("Meta+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const search = palette.getByRole("combobox", { name: "Search commands" });
  const commands = palette.getByRole("listbox", { name: "Commands" });
  await expect(search).toBeFocused();
  const before = (await search.boundingBox())!;
  await search.press("ArrowUp");
  await expect
    .poll(() => commands.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  expect((await search.boundingBox())!.y).toBeCloseTo(before.y);
  expect(await palette.evaluate((el) => el.scrollTop)).toBe(0);
  const box = (await palette.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(450);
});

test("the palette ranks fuzzy matches, highlights them, and searches groups", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator(".cm-content").press("Meta+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const search = palette.getByRole("combobox", { name: "Search commands" });
  const commands = palette.getByRole("option");
  await search.fill("gtt");
  const go = commands.getByText("Go to table", { exact: true });
  await expect(go).toBeVisible({ timeout: 2000 });
  await expect(commands.first().locator("mark")).toHaveText(["G", "t", "t"]);
  await search.fill("close tab");
  await expect(commands.first()).toHaveAccessibleName("Close tab ⌘W");
  await search.fill("tabs files");
  await expect(
    commands.filter({ hasText: "Open SQL file" }).first(),
  ).toBeVisible();
});

test("palette tab actions duplicate SQL, rename the new tab, and toggle editor wrap", async ({
  page,
}) => {
  await page.goto("/");
  const editor = page.getByRole("textbox", { name: "SQL editor" });
  await editor.fill("select 42;");
  async function command(label: string) {
    await editor.press("Meta+K");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette
      .getByRole("combobox", { name: "Search commands" })
      .fill(label);
    await palette
      .getByRole("option", { name: new RegExp(`^${label}`) })
      .click({ timeout: 2000 });
  }
  await command("Duplicate tab");
  await expect(
    page.getByRole("tab", { name: "Query 1 (copy)", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(editor).toHaveText("select 42;");
  await command("Rename tab");
  const name = page.getByRole("textbox", { name: "Tab name" });
  await expect(name).toBeFocused();
  await name.fill("Report");
  await name.press("Enter");
  await expect(
    page.getByRole("tab", { name: "Report", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(editor).not.toHaveClass(/cm-lineWrapping/);
  await command("Toggle wrap");
  await expect(editor).toHaveClass(/cm-lineWrapping/);
});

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

test("invalid limits keep the draft visible and reset requires confirmation", async ({
  page,
}) => {
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page),
    total = dialog.getByLabel("Total result memory");
  await total.fill("63");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(total).toHaveAttribute("aria-invalid", "true");
  await expect(total).toHaveValue("63");
  await expect(total).toBeFocused();
  await total.fill("64.5");
  await total.blur();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("sonicdb.resultLimits") ?? "null")
            ?.globalBytes,
      ),
    )
    .toBe(64.5 * 1024 * 1024);
  await dialog.getByRole("button", { name: "Reset settings" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(total).toHaveValue("64.5");
  const seconds = dialog.getByLabel("Transaction warning seconds");
  const savedSeconds = await seconds.inputValue();
  await seconds.fill("0");
  await seconds.blur();
  await expect(seconds).toHaveAttribute("aria-invalid", "true");
  await expect(seconds).toHaveValue("0");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await openFromFooter(page);
  await expect(seconds).toHaveValue(savedSeconds);
  await expect(total).toHaveValue("64.5");
});

test("a rejected native limit stays editable and preserves the last accepted sub-MiB budget", async ({
  page,
}) => {
  await installNativeMock(page, () => {
    localStorage.setItem(
      "sonicdb.resultLimits",
      JSON.stringify({ maxRows: 1000, queryBytes: 1024, globalBytes: 2048 }),
    );
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          list_connections: () => [],
          set_result_limits: ({ limits }) => {
            if (limits.maxRows === 1010)
              throw new Error("Cannot change the limit during a query.");
          },
        }),
      },
    });
  });
  await page.goto("/");
  await openFromFooter(page);
  const dialog = settings(page);
  await expect(dialog.getByLabel("Memory per query")).toHaveValue(
    "0.0009765625",
  );
  const rows = dialog.getByLabel("Maximum rows per query");
  await rows.fill("1010");
  await rows.press("Tab");
  await expect(dialog.getByRole("alert")).toContainText(
    "Cannot change the limit",
  );
  await expect(rows).toHaveValue("1010");
  await dialog
    .getByRole("button", { name: "Discard unapplied values" })
    .click();
  await expect(rows).toHaveValue("1000");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});
