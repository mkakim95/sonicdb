// Exercise two production bundles in the same disposable WebKit origin.
import { expect, webkit } from "@playwright/test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  refuseWorkspaceWrites,
  storedWorkspace,
} from "../tests/ui/workspaceStorage.ts";

const [baselinePath, candidatePath = "dist"] = process.argv.slice(2);
if (!baselinePath)
  throw new Error(
    "Run node scripts/test-workspace-upgrade.mjs <previous-dist> [candidate-dist]",
  );
const baseline = realpathSync(baselinePath);
const candidate = realpathSync(candidatePath);
if (baseline === candidate) throw new Error("Choose two different builds.");

const browser = await webkit.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  let dist = baseline;
  const origin = "http://127.0.0.1:19499";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      (url.pathname !== "/" && !url.pathname.startsWith("/assets/"))
    )
      return route.abort();
    return route.fulfill({
      path: join(dist, url.pathname === "/" ? "index.html" : url.pathname),
    });
  });
  const editor = page.getByRole("textbox", { name: "SQL editor" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const saved = (docs) =>
    expect
      .poll(async () =>
        (await storedWorkspace(page))?.tabs.map((tab) => tab.doc),
      )
      .toEqual(docs);

  await page.goto(origin);
  await button("Settings").click();
  await page.getByLabel("SQL font size").selectOption("18");
  await button("Done").click();
  const original = ["SELECT 1122", "SELECT 3344"];
  await editor.fill(original[0]);
  await button("New SQL tab").click();
  await editor.fill(original[1]);
  await saved(original);

  dist = candidate;
  await page.reload();
  await expect(editor).toHaveText(original[1]);
  await button("Settings").click();
  await expect(page.getByLabel("SQL font size")).toHaveValue("18");
  await button("Done").click();
  await saved(original);
  // Simulate a full disk on the first write after upgrading. The previous
  // snapshot must survive, and Retry Save must still omit the private tab.
  const transaction = await page.evaluateHandle(
    () => IDBDatabase.prototype.transaction,
  );
  await refuseWorkspaceWrites(page);
  await button("New private SQL tab").click();
  const marker = "fictional-test-only";
  await editor.fill("ALTER ROLE demo PASSWORD '" + marker + "'");
  await button("New SQL tab").click();
  const updated = [...original, "SELECT 5566"];
  await editor.fill(updated[2]);
  await expect(button("Retry Save")).toBeVisible();
  await saved(original);
  await transaction.evaluate((originalTransaction) => {
    IDBDatabase.prototype.transaction = originalTransaction;
  });
  await button("Retry Save").click();
  await saved(updated);
  // Check every stored tab, including orphaned records outside the layout.
  const persisted = await page.evaluate(async () => {
    const read = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await read(indexedDB.open("sonicdb.sql-workspace"));
    try {
      const names = Array.from(db.objectStoreNames);
      const tx = db.transaction(names);
      const records = await Promise.all(
        names.map((name) => read(tx.objectStore(name).getAll())),
      );
      return JSON.stringify([localStorage, records]);
    } finally {
      db.close();
    }
  });
  expect(persisted).not.toContain(marker);
  for (const build of [candidate, baseline]) {
    dist = build;
    await page.reload();
    await expect(editor).toHaveText(updated[2]);
    await saved(updated);
  }
  console.log(
    "Workspace and preferences upgraded. Private SQL was absent from storage. Both builds reopened the ordinary tabs.",
  );
} finally {
  await browser.close();
}
