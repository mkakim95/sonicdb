import { expect, test, type Page } from "@playwright/test";
import { chooseConnection } from "./chooseConnection";
import { installNativeMock, nativeProfileDefaults } from "./nativeMock";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";

const profile = {
  ...nativeProfileDefaults,
  id: "warehouse",
  name: "Redshift warehouse",
  engine: "redshift",
  host: "warehouse.example.test",
  port: 5439,
  database: "analytics",
  username: "reporter",
  tlsMode: "verify-full",
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  targetKey: "redshift-test",
} satisfies ConnectionProfile;

async function openWorkspace(page: Page, redshiftDataApi = false) {
  await installNativeMock(
    page,
    (profile) => {
      const started: string[] = [];
      Object.assign(window, {
        isTauri: true,
        __s3Started: started,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          invoke: window.__createNativeInvoke(
            { list_connections: () => [profile] },
            {
              onInvoke: (command) => {
                if (command === "execute_query" || command === "export_query")
                  started.push(command);
              },
            },
          ),
        },
      });
    },
    { ...profile, redshiftDataApi },
  );
  await page.goto("/");
  await chooseConnection(page, profile.id);
}

test("UNLOAD previews the selected SELECT and opens SQL without running it", async ({
  page,
}) => {
  await openWorkspace(page);
  const editor = page.locator(".cm-content");
  await editor.fill("EXPLAIN\nSELECT * FROM orders;");
  await editor.press("End");
  await editor.press("Shift+Home");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Redshift S3…" }).click();
  const wizard = page.getByRole("dialog", { name: "Redshift S3" });
  await expect(wizard.getByLabel("SELECT query")).toHaveValue(
    "SELECT * FROM orders;",
  );
  await wizard.getByLabel("S3 destination prefix").fill("s3://exports/orders/");
  await expect(wizard.getByLabel("SQL preview")).toHaveValue(
    /^UNLOAD \('SELECT \* FROM orders'\)/,
  );
  await wizard.getByRole("button", { name: "Open SQL in New Tab" }).click();
  await expect(wizard).toBeHidden();
  await expect(page.getByRole("tab", { name: /UNLOAD to S3/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(editor).toContainText("IAM_ROLE default");
  await expect(
    page.getByRole("button", { name: "Query connection" }),
  ).toContainText("Redshift warehouse");
  await page
    .getByRole("tablist", { name: "SQL tabs" })
    .getByRole("tab", { selected: false })
    .click();
  await expect(editor).toContainText("EXPLAIN");
  expect(await page.evaluate(() => Reflect.get(window, "__s3Started"))).toEqual(
    [],
  );
});

test("COPY can be prepared from an empty Redshift Data API editor", async ({
  page,
}) => {
  await openWorkspace(page, true);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("menuitem", { name: "Redshift S3…" }).click();
  const wizard = page.getByRole("dialog", { name: "Redshift S3" });
  await wizard.getByLabel("Operation").selectOption("copy");
  await wizard.getByLabel("Target table").fill("orders");
  await wizard.getByLabel("S3 source path").fill("s3://warehouse/orders/");
  await expect(wizard.getByLabel("SQL preview")).toHaveValue(/^COPY "orders"/);
  await wizard.getByRole("button", { name: "Open SQL in New Tab" }).click();
  await expect(page.locator(".cm-content")).toContainText("FORMAT AS PARQUET");
  expect(await page.evaluate(() => Reflect.get(window, "__s3Started"))).toEqual(
    [],
  );
});
