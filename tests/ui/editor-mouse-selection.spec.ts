import { expect, test } from "@playwright/test";

for (const theme of ["dark", "light"])
  test(`dragging across part of a SQL line selects only that text (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript(
      (theme) =>
        localStorage.setItem("sonicdb.preferences", JSON.stringify({ theme })),
      theme,
    );
    await page.goto("/");
    const editor = page.getByRole("textbox", { name: "SQL editor" });
    await editor.fill(
      "SELECT id, number, type, category, deleted FROM public.messengers WHERE deleted = false ORDER BY id;",
    );

    const bounds = await page.locator(".cm-line").evaluate((line) => {
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const start = node.textContent?.indexOf("number") ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 6);
        const rect = range.getBoundingClientRect();
        return {
          x1: rect.left + 1,
          x2: rect.right - 1,
          y: rect.top + rect.height / 2,
        };
      }
      throw new Error("number was not rendered in the SQL line");
    });
    await page.mouse.move(bounds.x1, bounds.y);
    await page.mouse.down();
    await page.mouse.move(bounds.x2, bounds.y);
    await page.mouse.up();

    await expect(page.locator(".cm-selectionBackground")).toHaveCount(1);
    // CodeMirror paints its custom selection behind the line. An opaque active
    // line hides that selection even though editing the range still works.
    const activeLineAlpha = await page
      .locator(".cm-activeLine")
      .evaluate((line) => {
        const color = getComputedStyle(line).backgroundColor;
        return color.startsWith("rgba(")
          ? Number(color.slice(color.lastIndexOf(",") + 1, -1))
          : 1;
      });
    expect(activeLineAlpha).toBeLessThan(1);

    const selectedTextContrast = await page.evaluate(() => {
      const marker = document.querySelector<HTMLElement>(
        ".cm-selectionBackground",
      );
      const line = document.querySelector<HTMLElement>(".cm-line");
      if (!marker || !line) throw new Error("SQL selection was not rendered");
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent?.includes("number")) continue;
        const rgb = (value: string) =>
          (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const luminance = (value: string) => {
          const [red, green, blue] = rgb(value).map((channel) => {
            const normalized = channel / 255;
            return normalized <= 0.04045
              ? normalized / 12.92
              : ((normalized + 0.055) / 1.055) ** 2.4;
          });
          return red * 0.2126 + green * 0.7152 + blue * 0.0722;
        };
        const foreground = luminance(
          getComputedStyle(node.parentElement!).color,
        );
        const background = luminance(getComputedStyle(marker).backgroundColor);
        return (
          (Math.max(foreground, background) + 0.05) /
          (Math.min(foreground, background) + 0.05)
        );
      }
      throw new Error("Selected SQL text was not found");
    });
    expect(selectedTextContrast).toBeGreaterThanOrEqual(4.5);

    await editor.press("X");

    await expect(editor).toHaveText(
      "SELECT id, X, type, category, deleted FROM public.messengers WHERE deleted = false ORDER BY id;",
    );
  });
