import { expect, test } from "@playwright/test";
import { CONNECTION_COLORS } from "../../src/connections/colors";

for (const theme of ["dark", "light", "umber"]) {
  test(`selected content remains readable in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((theme) => {
      localStorage.setItem("sonicdb.preferences", JSON.stringify({ theme }));
    }, theme);
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const ratios = await page.evaluate((connectionColors) => {
      const fixture = document.createElement("div");
      fixture.innerHTML = `
        <div class="grid-cell" aria-selected="true">
          <mark class="search-match">Match</mark>
          <span class="result-value-placeholder" data-value-kind="null">NULL</span>
        </div>
        <div class="row-deleted"><div class="grid-cell" aria-selected="true">Deleted</div></div>
        <div class="query-controls colored"><button class="toolbar-button">Export</button></div>
      `;
      document.body.append(fixture);
      const mark = getComputedStyle(fixture.querySelector("mark")!);
      const cell = getComputedStyle(fixture.querySelector(".grid-cell")!);
      const nullValue = getComputedStyle(
        fixture.querySelector(".result-value-placeholder")!,
      );
      const deleted = getComputedStyle(
        fixture.querySelector(".row-deleted .grid-cell")!,
      );
      const root = getComputedStyle(document.documentElement);
      const chip = document.createElement("span");
      fixture.append(chip);
      const token = (name: string) => {
        chip.style.color = root.getPropertyValue(name);
        return getComputedStyle(chip).color;
      };
      const toolbar = fixture.querySelector<HTMLElement>(".query-controls")!;
      const toolbarButton = getComputedStyle(toolbar.querySelector("button")!);
      const channels = (css: string) => {
        const rgb = css.match(/[\d.]+/g)!.map(Number);
        if (css.startsWith("color(srgb "))
          return rgb.map((value, i) => (i < 3 ? value * 255 : value));
        return rgb;
      };
      const luminance = (rgb: number[]) => {
        const [r, g, b] = rgb.map((channel) => {
          const value = channel / 255;
          return value <= 0.04045
            ? value / 12.92
            : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const contrast = (
        text: string,
        background: string,
        behind = background,
      ) => {
        const [r, g, b, alpha = 1] = channels(background);
        const base = channels(behind);
        const values = [
          luminance(channels(text)),
          luminance(
            [r, g, b].map((value, i) => value * alpha + base[i] * (1 - alpha)),
          ),
        ];
        return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
      };
      const selected = cell.backgroundColor;
      const editorSelection = token("--editor-selection");
      const iconSurfaces = ["--editor", "--panel", "--surface", "--selection"];
      const indicators = [
        ["PostgreSQL", "var(--postgresql-mark)"],
        ["ClickHouse", "var(--clickhouse-mark)"],
        ["ClickHouse accent", "var(--clickhouse-accent)"],
        ["Redshift", "var(--redshift-mark)"],
        ...connectionColors.map(({ label, value }) => [label, value]),
      ];
      const graphics = Object.fromEntries(
        indicators.flatMap(([label, value]) => {
          chip.style.color = value;
          const foreground = getComputedStyle(chip).color;
          return iconSurfaces.map((surface) => [
            `${label} on ${surface}`,
            contrast(foreground, token(surface)),
          ]);
        }),
      );
      const results = {
        text: {
          "Muted text on selection": contrast(token("--muted"), selected),
          "Selected NULL cell": contrast(
            nullValue.color,
            nullValue.backgroundColor,
            selected,
          ),
          "Search match in selected cell": contrast(
            mark.color,
            mark.backgroundColor,
            selected,
          ),
          "Selected deleted cell": contrast(
            deleted.color,
            deleted.backgroundColor,
          ),
          "Selected editor comment": contrast(
            token("--muted"),
            editorSelection,
          ),
          "Selected editor keyword": contrast(
            token("--syntax-keyword"),
            editorSelection,
          ),
          "Selected editor builtin": contrast(
            token("--accent"),
            editorSelection,
          ),
        },
        controls: {
          "Border on editor": contrast(
            token("--control-border"),
            token("--editor"),
          ),
          "Border on panel": contrast(
            token("--control-border"),
            token("--panel"),
          ),
          ...Object.fromEntries(
            connectionColors.map(({ label, value }) => {
              toolbar.style.setProperty("--connection-color", value);
              return [
                `Toolbar border with ${label.toLowerCase()} tint`,
                contrast(
                  toolbarButton.borderTopColor,
                  getComputedStyle(toolbar).backgroundColor,
                ),
              ];
            }),
          ),
        },
        graphics,
      };
      fixture.remove();
      return results;
    }, CONNECTION_COLORS);
    for (const [label, ratio] of Object.entries(ratios.text))
      expect.soft(ratio, label).toBeGreaterThanOrEqual(4.5);
    for (const [label, ratio] of Object.entries(ratios.controls))
      expect.soft(ratio, label).toBeGreaterThanOrEqual(3);
    for (const [label, ratio] of Object.entries(ratios.graphics))
      expect.soft(ratio, label).toBeGreaterThanOrEqual(3);
  });
}
