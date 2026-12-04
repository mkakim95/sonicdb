import { expect, test, type Page } from "@playwright/test";
async function mountInspector(page: Page, editable = false, length = 120_000) {
  await page.route("**/__json-preparation-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="inspector"></div>',
    }),
  );
  await page.goto("/__json-preparation-test");
  await page.evaluate(
    async ({ editable, length }) => {
      const componentUrl = "/src/components/ValueInspector.vue";
      const source = await (await fetch(componentUrl)).text();
      const vueUrl = source.match(/from ["']([^"']+vue\.js[^"']*)["']/)?.[1];
      if (!vueUrl) throw new Error("Could not resolve Vue runtime");
      const { createApp, h, shallowRef, nextTick } = await import(vueUrl);
      const { default: Inspector } = await import(componentUrl);
      const resultsUrl = "/src/queries/results.ts";
      const { resultApi } = await import(resultsUrl);
      const large = JSON.stringify(Array.from({ length }, (_, i) => i));
      let value = large;
      resultApi.cell = async () => ({
        data: value,
        encoding: "utf8",
        isNull: false,
        offset: 0,
        nextOffset: value.length,
        totalBytes: value.length,
      });
      resultApi.copyCell = async () => ({
        data: value,
        encoding: "utf8",
        isNull: false,
      });
      const row = shallowRef(0);
      const app = createApp({
        render: () =>
          h(Inspector, {
            resultId: "test",
            setIndex: 0,
            row: row.value,
            rowOffset: 0,
            column: 0,
            name: "payload",
            nativeType: "jsonb",
            editable,
          }),
      });
      const gaps: number[] = [];
      const started = performance.now();
      let previous = started;
      const timer = setInterval(() => {
        const now = performance.now();
        gaps.push(now - previous);
        previous = now;
      }, 5);
      app.mount("#inspector");
      Object.assign(window, {
        __jsonPreparation: {
          replace: (text: string) => {
            value = text;
            row.value++;
          },
          unmount: () => app.unmount(),
          nextTick,
          large,
          measurement: () => {
            clearInterval(timer);
            return {
              gaps,
              total: performance.now() - started,
              maxGap: Math.max(...gaps),
            };
          },
        },
      });
    },
    { editable, length },
  );
}
async function holdWorker(page: Page) {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/src/queries/jsonPreparation.worker.ts*",
    async (route) => {
      await ready;
      await route.continue().catch(() => {});
    },
  );
  return release;
}
test("large JSON preparation yields to input and pages only 400 rows", async ({
  page,
}) => {
  const release = await holdWorker(page);
  await mountInspector(page);
  await expect(
    page.getByRole("status", { name: "JSON preparation" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await expect(page.getByLabel("Exact cell value")).toBeVisible();
  release();
  await page.getByRole("button", { name: "JSON", exact: true }).click();
  const tree = page.getByLabel("Formatted JSON");
  await expect(tree).toBeVisible();
  expect(await tree.locator(".json-row").count()).toBe(400);
  await page.getByRole("button", { name: "Next lines" }).click();
  await expect(tree.locator(".json-row").first()).toContainText("399");
  await page.getByRole("searchbox").fill("119999");
  await expect(tree.locator('[data-active="true"]')).toContainText("119999");
});
test("cell replacement and unmount discard pending preparation", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const release = await holdWorker(page);
  await mountInspector(page);
  await expect(
    page.getByRole("status", { name: "JSON preparation" }),
  ).toBeVisible();
  await page.evaluate(() =>
    (window as any).__jsonPreparation.replace('{"fresh":"replacement"}'),
  );
  await expect(page.getByLabel("Formatted JSON")).toContainText("replacement");
  release();
  await expect(page.getByLabel("Formatted JSON")).not.toContainText("119999");
  await page.evaluate(async () => {
    const state = (window as any).__jsonPreparation;
    state.replace(state.large);
    await state.nextTick();
    state.unmount();
  });
  await expect(page.getByLabel("Value inspector", { exact: true })).toHaveCount(
    0,
  );
  expect(errors).toEqual([]);
});
test("editing JSON keeps typing local until JSON preview is requested", async ({
  page,
}) => {
  await mountInspector(page, true);
  await expect(page.getByLabel("Formatted JSON")).toHaveCount(0);
  const editor = page.getByRole("textbox", { name: "Edit value" });
  await editor.fill('{"updated":9007199254740993,"updated":1e400}');
  await expect(editor).toHaveValue(
    '{"updated":9007199254740993,"updated":1e400}',
  );
  await expect(
    page.getByRole("status", { name: "JSON preparation" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "JSON", exact: true }).click();
  await expect(page.getByLabel("Formatted JSON")).toContainText(
    "9007199254740993",
  );
  await expect(page.getByLabel("Formatted JSON")).toContainText("1e400");
});

test("measures actual large preparation and first paint", async ({
  page,
}, testInfo) => {
  await mountInspector(page, false, 150_000);
  await expect(page.getByLabel("Formatted JSON")).toBeVisible();
  const timing = await page.evaluate(() =>
    (window as any).__jsonPreparation.measurement(),
  );
  const synchronousParseAndIndex = await page.evaluate(async () => {
    const sourceUrl = "/src/queries/jsonTreeSearch.ts";
    const { prepareJsonTree } = await import(sourceUrl);
    const start = performance.now();
    prepareJsonTree((window as any).__jsonPreparation.large);
    return performance.now() - start;
  });
  await testInfo.attach("json-preparation-timings", {
    body: JSON.stringify({ ...timing, synchronousParseAndIndex }),
    contentType: "application/json",
  });
  console.log("JSON preparation timing", {
    total: timing.total,
    maxGap: timing.maxGap,
    synchronousParseAndIndex,
  });
});

test("typing during initial preparation cancels preview until requested", async ({
  page,
}) => {
  const release = await holdWorker(page);
  await mountInspector(page, true);
  await page.getByRole("button", { name: "JSON", exact: true }).click();
  await expect(
    page.getByRole("status", { name: "JSON preparation" }),
  ).toBeVisible();
  const editor = page.getByRole("textbox", { name: "Edit value" });
  await editor.fill('{"typed":1}');
  await expect(
    page.getByRole("status", { name: "JSON preparation" }),
  ).toHaveCount(0);
  release();
  await expect(editor).toHaveValue('{"typed":1}');
  await expect(page.getByLabel("Formatted JSON")).toHaveCount(0);
  await page.getByRole("button", { name: "JSON", exact: true }).click();
  await expect(page.getByLabel("Formatted JSON")).toContainText("typed");
});
