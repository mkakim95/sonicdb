import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";

const modifier = process.platform === "darwin" ? "Meta" : "Control";
const editor = (page: Page) =>
  page.getByRole("textbox", { name: "SQL editor" });

/** The policy the packaged app runs under, read from the one place it is set. */
function policy(): string {
  const config = JSON.parse(
    readFileSync(
      new URL("../../src-tauri/tauri.conf.json", import.meta.url),
      "utf8",
    ),
  );
  const csp = config?.app?.security?.csp;
  if (typeof csp !== "string" || !csp.trim())
    throw new Error(
      "app.security.csp in src-tauri/tauri.conf.json must be a non-empty string",
    );
  return csp;
}

test("the production build runs under the app's Content Security Policy", async ({
  page,
}) => {
  const csp = policy();
  const refused: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/Refused to|Content Security Policy/i.test(text)) refused.push(text);
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { __cspViolations: seen });
    document.addEventListener("securitypolicyviolation", (event) =>
      seen.push(`${event.violatedDirective} ${event.blockedURI}`),
    );
  });
  await page.route("**/*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "content-security-policy": csp },
    });
  });

  await page.goto("/");
  await expect(editor(page)).toBeVisible();
  await editor(page).fill("select a,b from t;");
  await editor(page).press(`${modifier}+Alt+l`);
  await expect(editor(page).locator(".cm-line")).toHaveText([
    "select",
    "  a,",
    "  b",
    "from",
    "  t;",
  ]);
  expect(page.workers()).toHaveLength(1);

  const violations = await page.evaluate(
    () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
  );
  expect(violations).toEqual([]);
  expect(refused).toEqual([]);
});
