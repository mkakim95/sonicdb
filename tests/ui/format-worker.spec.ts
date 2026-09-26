import { test, expect, type Page } from "@playwright/test";
const modifier = process.platform === "darwin" ? "Meta" : "Control";
const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });

async function holdWorker(page: Page) {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/src/editor/format.worker.ts*", async (route) => {
    await ready;
    await route.continue().catch(() => {});
  });
  return release;
}

test("loads the formatter lazily and formats a selected fragment as one undo step", async ({
  page,
}) => {
  const started: string[] = [];
  page.on("worker", (worker) => started.push(worker.url()));
  await page.goto("/");
  expect(page.workers()).toHaveLength(0);
  await editor(page).fill("-- unchanged\nselect a,b from t;");
  await editor(page).press(`${modifier}+End`);
  await editor(page).press("Home");
  await editor(page).press("Shift+End");
  await editor(page).press(`${modifier}+Alt+l`);
  await expect(editor(page).locator(".cm-line")).toHaveText([
    "-- unchanged",
    "select",
    "  a,",
    "  b",
    "from",
    "  t;",
  ]);
  expect(page.workers()).toHaveLength(1);
  await editor(page).press(`${modifier}+z`);
  await expect(editor(page).locator(".cm-line")).toHaveText([
    "-- unchanged",
    "select a,b from t;",
  ]);
  await editor(page).press(`${modifier}+Alt+l`);
  await expect(editor(page).locator(".cm-line")).toHaveCount(6);
  expect(started).toHaveLength(1);
});

test("shows formatting progress and Cancel leaves the SQL untouched", async ({
  page,
}) => {
  const release = await holdWorker(page);
  await page.goto("/");
  await editor(page).fill("select a,b from t;");
  await editor(page).press(`${modifier}+Alt+l`);
  await expect(page.getByRole("status", { name: "SQL formatting" })).toHaveText(
    "Formatting SQL… Cancel",
  );
  await page.getByRole("button", { name: "Cancel formatting" }).click();
  await expect(
    page.getByRole("status", { name: "SQL formatting" }),
  ).toHaveCount(0);
  await expect(editor(page)).toHaveText("select a,b from t;");
  release();
  await editor(page).press(`${modifier}+Alt+l`);
  await expect(editor(page).locator(".cm-line")).toHaveText([
    "select",
    "  a,",
    "  b",
    "from",
    "  t;",
  ]);
});

for (const action of ["edit", "selection", "tab"] as const) {
  test(`discards pending formatting after a ${action} change`, async ({
    page,
  }) => {
    const release = await holdWorker(page);
    await page.goto("/");
    await editor(page).fill("select a,b from t;");
    await editor(page).press(`${modifier}+Alt+l`);
    await expect(
      page.getByRole("button", { name: "Cancel formatting" }),
    ).toBeVisible();
    if (action === "edit") await editor(page).fill("select replacement;");
    else if (action === "selection") await editor(page).press("ArrowLeft");
    else await page.getByRole("button", { name: "New SQL tab" }).click();
    await expect(
      page.getByRole("button", { name: "Cancel formatting" }),
    ).toHaveCount(0);
    release();
    if (action === "tab")
      await page.getByRole("tab", { name: "Query 1", exact: true }).click();
    await expect(editor(page)).toHaveText(
      action === "edit" ? "select replacement;" : "select a,b from t;",
    );
  });
}
