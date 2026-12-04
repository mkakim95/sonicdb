import { chooseConnection } from "../ui/chooseConnection";
import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { installNativeMock } from "../ui/nativeMock";
import type { CommandResult } from "../../src/ipc/commands";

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

async function installPolicy(page: Page) {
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
  return refused;
}

test("the production build runs under the app's Content Security Policy", async ({
  page,
}) => {
  const refused = await installPolicy(page);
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

test("the production JSON worker prepares exact values under the app policy", async ({
  page,
}) => {
  const refused = await installPolicy(page);
  await installNativeMock(page, () => {
    const json = JSON.stringify(Array.from({ length: 15_000 }, (_, i) => i));
    const session: CommandResult<"session_snapshot"> = {
      profileId: "p",
      engine: "postgresql",
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: [],
      searchPath: ["public"],
      currentDatabase: null,
    };
    let result: CommandResult<"result_descriptor">;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          list_connections: () => [
            {
              id: "p",
              name: "JSON fixture",
              engine: "postgresql",
              host: "localhost",
              port: 5432,
              database: "test",
              username: "test",
              targetKey: "json-fixture",
              tlsMode: "disable",
              caCertificatePem: null,
              clientCertificatePath: "",
              clientKeyPath: "",
              clientCertificateAuth: false,
              connectTimeoutSeconds: 10,
              queryTimeoutSeconds: 30,
              hasPassword: false,
              hasSshPassphrase: false,
              ssh: null,
              historyEnabled: false,
              readOnly: true,
              databases: [],
              folder: "",
            },
          ],
          editor_ready: ({ tabCount }) => ({
            pid: 1,
            windowShownMs: 0,
            editorReadyMs: 0,
            mainRssBytes: 0,
            mainFootprintBytes: null,
            helperRssBytes: null,
            helperFootprintBytes: null,
            helperProcesses: null,
            memoryNote: "Browser fixture",
            tabCount,
            diagnosticEnabled: false,
            nativeElapsedMs: 0,
            nativeStartedAtUnixMs: 0,
            windowShownAtUnixMs: null,
            editorReadyAtUnixMs: null,
            processSpawnToNativeMainMs: null,
            processSpawnToWindowShownMs: null,
            processSpawnToEditorReadyMs: null,
            startupTimeOrigin: "fixture",
            platform: "fixture",
            architecture: "fixture",
            appVersion: "0.1.1",
          }),
          query_safety: () => [],
          session_snapshot: () => session,
          metadata_children: () => ({
            nodes: [],
            truncated: false,
            source: "server",
            loadedAtMs: 0,
            warning: null,
          }),
          metadata_search_path: () => ["public"],
          execute_query: ({ queryId }) => {
            result = {
              resultId: queryId,
              status: "completed",
              rowsRetained: 1,
              retainedBytes: json.length,
              limitReason: null,
              tableNodeId: null,
              sets: [
                {
                  rowCount: 1,
                  rowVersions: false,
                  columns: [
                    {
                      name: "payload",
                      nativeType: "jsonb",
                      nativeTypeId: 3802,
                      typeModifier: -1,
                      nullable: false,
                      representation: "textOrBinary",
                    },
                  ],
                },
              ],
            };
            return {
              queryId,
              status: "completed",
              elapsedMs: 1,
              rowsSeen: "1",
              message: "Query completed.",
              session,
              result,
              messages: [],
              messagesTruncated: false,
              analysisAvailable: false,
            };
          },
          result_descriptor: () => result,
          result_viewport: ({ rowStart, columnStart }) => ({
            rowStart,
            columnStart,
            rows: [
              [
                {
                  text: "[0,1,…]",
                  isNull: false,
                  truncated: true,
                  encoding: "utf8",
                },
              ],
            ],
          }),
          result_cell: () => ({
            data: json.slice(0, 65536),
            encoding: "utf8",
            isNull: false,
            offset: 0,
            nextOffset: 65536,
            totalBytes: json.length,
          }),
          result_copy_cell: () => ({
            data: json,
            encoding: "utf8",
            isNull: false,
            offset: 0,
            nextOffset: json.length,
            totalBytes: json.length,
          }),
          set_result_active: () => {},
          release_result: () => {},
          close_all_sessions: () => {},
        }),
      },
    });
  });
  await page.goto("/");
  await chooseConnection(page, "p");
  await editor(page).fill("select 1;");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByRole("gridcell").first().click();
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  const tree = page.getByLabel("Formatted JSON");
  await expect(tree).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  await page.getByRole("searchbox", { name: "Search in value" }).fill("14999");
  await expect(tree.locator('[data-active="true"]')).toContainText("14999");
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __cspViolations: string[] }).__cspViolations,
    ),
  ).toEqual([]);
  expect(refused).toEqual([]);
});
