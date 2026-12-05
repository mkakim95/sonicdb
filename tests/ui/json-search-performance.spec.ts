import { expect, test, type Page } from "@playwright/test";

async function mountTree(page: Page, source: string) {
  await page.route("**/__json-search-test", (route) =>
    route.fulfill({ contentType: "text/html", body: '<div id="tree"></div>' }),
  );
  await page.goto("/__json-search-test");
  await page.evaluate(async (text) => {
    const componentUrl = "/src/components/JsonValueTree.vue";
    const componentSource = await (await fetch(componentUrl)).text();
    const vueUrl = componentSource.match(
      /from ["']([^"']+vue\.js[^"']*)["']/,
    )?.[1];
    if (!vueUrl) throw new Error("Could not resolve the component Vue runtime");
    const { createApp, h, shallowRef, nextTick } = await import(vueUrl);
    const { default: Tree } = await import(componentUrl);
    const parserUrl = "/src/queries/jsonPreparation.ts";
    const { prepareJsonTree } = await import(parserUrl);
    const nodes = shallowRef(prepareJsonTree(text).nodes);
    const app = createApp({
      render: () => h(Tree, { nodes: nodes.value }),
    });
    app.mount("#tree");
    Object.assign(window, {
      __jsonTree: {
        replace: (value: string) => {
          nodes.value = prepareJsonTree(value).nodes;
        },
        unmount: () => app.unmount(),
        nextTick,
      },
    });
  }, source);
}

test("large searches yield to input and only publish the latest query", async ({
  page,
}) => {
  await mountTree(
    page,
    JSON.stringify(Array.from({ length: 150_000 }, (_, i) => i)),
  );
  const search = page.getByRole("searchbox", { name: "Search in value" });
  const tree = page.getByLabel("Formatted JSON");
  const result = await search.evaluate(async (element) => {
    const input = element as HTMLInputElement;
    input.value = "1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await (window as any).__jsonTree.nextTick();
    return document
      .querySelector('[aria-label="Formatted JSON"]')
      ?.getAttribute("aria-busy");
  });
  expect(result).toBe("true");
  await search.fill("149999");
  await expect(tree).toHaveAttribute("aria-busy", "false");
  await expect(page.getByText("1 of 1", { exact: true })).toBeVisible();
  await expect(tree.locator('.json-row[data-active="true"]')).toContainText(
    "149999",
  );
  expect(await tree.locator(".json-row").count()).toBeLessThanOrEqual(400);
  await search.fill("no-match");
  await search.fill("");
  await expect(tree).toHaveAttribute("aria-busy", "false");
  await expect(tree.locator("mark")).toHaveCount(0);
  await expect(tree.locator('.json-row[data-active="true"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Next match" })).toBeDisabled();
});

test("search preserves exact tokens, duplicate keys, folding and match navigation", async ({
  page,
}) => {
  await mountTree(
    page,
    '{"first":{"dup":"Needle","dup":"NEEDLE"},"big":9007199254740993,"huge":1e400,"2":2,"1":1}',
  );
  const tree = page.getByLabel("Formatted JSON");
  const search = page.getByRole("searchbox", { name: "Search in value" });
  await expect(tree).not.toContainText("Needle");
  await search.fill(" needle ");
  await expect(page.getByText("1 of 2", { exact: true })).toBeVisible();
  await expect(tree.locator('.json-row[data-active="true"] mark')).toHaveText(
    "Needle",
  );
  await search.press("Enter");
  await expect(tree.locator('.json-row[data-active="true"] mark')).toHaveText(
    "NEEDLE",
  );
  await search.press("Shift+Enter");
  await expect(tree.locator('.json-row[data-active="true"] mark')).toHaveText(
    "Needle",
  );
  await search.fill("9007199254740993");
  await expect(tree.locator('.json-row[data-active="true"] mark')).toHaveText(
    "9007199254740993",
  );
  await search.fill("1E400");
  await expect(tree.locator('.json-row[data-active="true"] mark')).toHaveText(
    "1e400",
  );
  await search.fill("");
  await expect(tree.locator(".json-row")).toContainText([
    "{",
    '"first": {',
    '"dup": "Needle",',
    '"dup": "NEEDLE"',
    "},",
    '"big": 9007199254740993,',
    '"huge": 1e400,',
    '"2": 2,',
    '"1": 1',
    "}",
  ]);
});

test("document replacement and unmount cancel pending searches", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mountTree(
    page,
    JSON.stringify(Array.from({ length: 150_000 }, (_, i) => i)),
  );
  await page.getByRole("searchbox").fill("149999");
  await page.evaluate(() =>
    (window as any).__jsonTree.replace('{"new":"document"}'),
  );
  const tree = page.getByLabel("Formatted JSON");
  await expect(page.getByRole("searchbox")).toHaveValue("");
  await expect(tree).toHaveAttribute("aria-busy", "false");
  await expect(tree).toContainText('"new": "document"');
  await expect(tree.locator('.json-row[data-active="true"]')).toHaveCount(0);
  await page.evaluate(async () => {
    const fixture = (window as any).__jsonTree;
    fixture.replace(
      JSON.stringify(Array.from({ length: 150_000 }, (_, i) => i)),
    );
    await fixture.nextTick();
    const input = document.querySelector("input")!;
    input.value = "1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await fixture.nextTick();
    fixture.unmount();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  await expect(tree).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("JSON tree keyboard focus follows nodes across rendered pages", async ({
  page,
}) => {
  const leading = Object.fromEntries(
    Array.from({ length: 398 }, (_, index) => [`lead${index}`, index]),
  );
  await mountTree(
    page,
    JSON.stringify({
      ...leading,
      branch: { target: "needle", empty: [] },
      tail: 7,
    }),
  );
  const tree = page.getByRole("tree", { name: "Formatted JSON" });
  const current = tree
    .locator('[role="treeitem"]')
    .and(tree.locator('[data-focused="true"]'));
  await page.getByRole("button", { name: "Collapse all" }).press("Tab");
  await expect(tree).toBeFocused();
  await expect(tree).toHaveAccessibleDescription(/arrow keys/i);
  await expect(current).toHaveAttribute("aria-level", "1");
  await tree.press("End");
  await expect(current).toContainText('"tail": 7');
  await tree.press("ArrowUp");
  await expect(current).toContainText('"branch"');
  await expect(current).toHaveAttribute("aria-expanded", "false");
  await tree.press("ArrowRight");
  await expect(current).toHaveAttribute("aria-expanded", "true");
  await tree.press("ArrowRight");
  await expect(current).toContainText('"target": "needle"');
  await expect(current).toHaveAttribute("aria-level", "3");
  await expect(tree).toBeFocused();
  await expect(tree).toHaveAttribute(
    "aria-activedescendant",
    (await current.getAttribute("id"))!,
  );
  await tree.press("ArrowDown");
  await expect(current).toContainText('"empty": []');
  await expect(current).not.toHaveAttribute("aria-expanded", /./);
  await tree.press("ArrowDown");
  await expect(current).toContainText('"tail": 7');
  await tree.press("ArrowUp");
  await expect(current).toContainText('"empty": []');
  await tree.press("ArrowLeft");
  await expect(current).toContainText('"branch"');
  await tree.press("ArrowLeft");
  await expect(current).toHaveAttribute("aria-expanded", "false");
  await tree.press("Home");
  await expect(current).toHaveAttribute("aria-level", "1");
  await tree.press("ArrowDown");
  await expect(current).toContainText('"lead0": 0');
  await expect(tree.locator(".json-row")).toHaveCount(400);
});

test("JSON tree keyboard users can copy a node's exact value and path", async ({
  page,
}) => {
  await mountTree(page, '{"a.b":{"wide":18446744073709551615}}');
  await page.evaluate(() => {
    const fixture = (window as any).__jsonTree;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          fixture.copiedText = text;
        },
        write: async ([item]: ClipboardItem[]) => {
          fixture.copiedText = await (await item!.getType("text/plain")).text();
        },
      },
    });
  });
  const tree = page.getByRole("tree", { name: "Formatted JSON" });
  await tree.press("ArrowDown");
  await tree.press("ArrowRight");
  await tree.press("ArrowRight");
  await tree.press("Enter");
  const value = page.getByRole("button", { name: "Copy value", exact: true });
  await expect(value).toBeFocused();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => (window as any).__jsonTree.copiedText))
    .toBe("18446744073709551615");
  await page.keyboard.press("Tab");
  const path = page.getByRole("button", {
    name: "Copy JSON path",
    exact: true,
  });
  if (!(await path.evaluate((element) => element === document.activeElement))) {
    // WebKit can require Option-Tab to include buttons in native tab order.
    await value.press("Alt+Tab");
  }
  await expect(path).toBeFocused();
  await page.keyboard.press("Space");
  await expect
    .poll(() => page.evaluate(() => (window as any).__jsonTree.copiedText))
    .toBe('$["a.b"]["wide"]');
  await page.keyboard.press("Escape");
  await expect(tree).toBeFocused();
  await expect(tree.locator('[data-focused="true"]')).toContainText('"wide"');
});
