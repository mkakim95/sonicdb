import { expect, test, type Page } from "@playwright/test";
import { storedWorkspace } from "./workspaceStorage";
import { chooseConnection } from "./chooseConnection";
import { connectionAction } from "./rowMenu";
import { installNativeMock, type NativeMockHandlers } from "./nativeMock";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";

const profile: ConnectionProfile & { id: string } = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: true,
  hasSshPassphrase: false,
  folder: "",
  ssh: null,
  targetKey: "original-target",
  readOnly: false,
  historyEnabled: true,
  databases: [],
};

const tunnelProfile: ConnectionProfile & { id: string } = {
  id: "profile-ssh",
  name: "SSH Profile",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: true,
  hasSshPassphrase: true,
  folder: "",
  targetKey: "original-target",
  readOnly: false,
  historyEnabled: true,
  databases: [],
  ssh: {
    host: "bastion.example.test",
    port: 22,
    username: "tunnel",
    auth: "privateKey",
    privateKeyPath: "/Users/me/.ssh/id_ed25519",
    agentSocketPath: "",
  },
};

async function native(page: Page, initial: (typeof profile)[] = []) {
  await installNativeMock(
    page,
    (profiles) => {
      const state = {
        profiles,
        transferred: [] as string[],
        testFailure: "",
        pendingTest: false,
        holdProbe: false,
        probeIds: [] as string[],
        cancelledProbes: [] as string[],
        pendingSave: false,
        chosenKeyPath: null as string | null,
        keyPickerFailure: "",
        awsExpiresAt: "2000-01-01T00:00:00Z",
        awsStatusProfiles: [] as string[],
        databases: ["analytics", "demo-gen", "kcell-zoo", "reporting"],
        databasesFailure: "",
        databaseCalls: [] as { password: string; databases: string[] }[],
        calls: [] as { command: string; draft: unknown; password: unknown }[],
      };
      Object.assign(window, { __connectionTest: state });
      Object.assign(window, { isTauri: true });
      const held = new Map<string, () => void>();
      const handlers: NativeMockHandlers = {
        list_connections: () => state.profiles,
        set_connection_folder: ({ ids, folder }) => {
          for (const p of state.profiles)
            if (ids.includes(p.id)) p.folder = folder;
        },
        import_connection_profiles: () => {
          state.transferred.push("import");
          state.profiles = [
            ...state.profiles,
            {
              ...state.profiles[0]!,
              id: "imported-1",
              name: "Imported Warehouse",
              hasPassword: false,
            },
          ];
          return [{ id: "imported-1", color: "red" }];
        },
        export_connection_profiles: ({ colors }) => {
          Object.assign(state, { exportedColors: colors });
          state.transferred.push("export");
          return true;
        },
        save_connection: async ({ draft, password, sshPassphrase }) => {
          state.calls.push({ command: "save_connection", draft, password });
          if (state.pendingSave)
            await new Promise((resolve) => setTimeout(resolve, 500));
          const oldProfile = state.profiles.find(
            (item) => item.id === draft.id,
          );
          const saved: ConnectionProfile & { id: string } = {
            ...draft,
            id: draft.id ?? `profile-${state.profiles.length + 1}`,
            targetKey: "original-target",
            hasPassword:
              password.action === "replace" ||
              (password.action === "keep" && Boolean(oldProfile?.hasPassword)),
            hasSshPassphrase:
              sshPassphrase?.action === "replace"
                ? true
                : sshPassphrase?.action === "forget"
                  ? false
                  : Boolean(oldProfile?.hasSshPassphrase && draft.ssh),
          };
          state.profiles = [
            ...state.profiles.filter((item) => item.id !== saved.id),
            saved,
          ];
          return { profile: saved, warning: null };
        },
        delete_connection: ({ id }) => {
          state.profiles = state.profiles.filter((item) => item.id !== id);
          return { warning: null };
        },
        list_aws_profiles: () => [
          {
            name: "dev-sso",
            region: "us-east-1",
            isSso: true,
            hasRoleArn: false,
            ssoSession: "dev",
          },
        ],
        aws_sso_status: ({ profile }) => {
          state.awsStatusProfiles.push(profile);
          return profile === "dev-sso"
            ? { profile, expiresAt: state.awsExpiresAt }
            : null;
        },
        sign_in_aws_sso: ({ profile }) => {
          state.awsExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
          return { profile, expiresAt: state.awsExpiresAt };
        },
        discover_aws_databases: ({ profile, region, service }) => ({
          resources:
            profile === "dev-sso" &&
            region === "us-east-1" &&
            service === "auroraPostgres"
              ? [
                  {
                    identifier: "orders",
                    role: "Reader",
                    host: "orders.cluster-ro-abc.us-east-1.rds.amazonaws.com",
                    port: 6432,
                    region,
                  },
                ]
              : [],
          warning: null,
        }),
        discover_ssm_nodes: ({ profile, region }) => ({
          resources:
            profile === "dev-sso" && region === "us-east-1"
              ? [
                  {
                    id: "i-0123456789abcdef",
                    name: "Analytics Bastion",
                    region,
                  },
                ]
              : [],
          warning: null,
        }),
        list_kube_contexts: () => [
          {
            name: "staging",
            namespace: "data",
            cluster: "staging-cluster",
            current: true,
          },
          { name: "prod", namespace: null, cluster: "prod", current: false },
        ],
        read_ca_certificate_file: () =>
          "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----",
        choose_client_tls_file: () => "/tmp/client.pem",
        choose_connection_path: ({ kind }) =>
          (
            ({
              kubeconfig: "/tmp/config",
              kubectl: "/tmp/bin/kubectl",
              sessionManagerPlugin: "/tmp/bin/session-manager-plugin",
              sshAgentSocket: "/tmp/agent.sock",
            }) as Record<string, string>
          )[kind] ?? null,
        choose_ssh_private_key: () => {
          if (state.keyPickerFailure) throw state.keyPickerFailure;
          return state.chosenKeyPath;
        },
        list_databases: ({ draft, password }) => {
          state.databaseCalls.push({
            password: password.action,
            databases: draft.databases,
          });
          if (state.databasesFailure) throw state.databasesFailure;
          return state.databases;
        },
        cancel_connection_test: ({ probeId }) => {
          state.cancelledProbes.push(probeId);
          held.get(probeId)?.();
          held.delete(probeId);
        },
        test_connection: async ({ draft, password, probeId }) => {
          if (probeId) state.probeIds.push(probeId);
          if (state.holdProbe && probeId)
            await new Promise<void>((resolve) => held.set(probeId, resolve));
          state.calls.push({ command: "test_connection", draft, password });
          if (state.pendingTest)
            await new Promise((resolve) => setTimeout(resolve, 500));
          if (state.testFailure) throw state.testFailure;
          return { elapsedMs: 12, message: "SELECT 1 completed" };
        },
        session_snapshot: () => null,
        close_session: () => {},
        close_session_keep_results: () => {},
        close_all_sessions: () => {},
        metadata_disconnect: () => {},
        metadata_refresh: () => {},
        metadata_search_path: () => [],
        metadata_children: () => ({
          nodes: [],
          truncated: false,
          source: "server",
          loadedAtMs: 0,
          warning: null,
        }),
      };
      Object.assign(window, {
        __TAURI_INTERNALS__: { invoke: window.__createNativeInvoke(handlers) },
      });
    },
    initial,
  );
  await page.goto("/");
}

async function openSection(page: Page, title: string) {
  const summary = page
    .locator(".connection-dialog summary")
    .getByText(title, { exact: true });
  if (!(await summary.evaluate((title) => title.closest("details")?.open)))
    await summary.click();
}

/**
 * The New menu's own path to the dialog: `+` ▸ Connection ▸ an engine. The
 * engine is picked before the dialog opens, the way DataGrip picks a driver.
 */
async function addDataSource(page: Page, engine = "PostgreSQL") {
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "Connection", exact: true }).click();
  await page.getByRole("menuitem", { name: engine, exact: true }).click();
}

test("PostgreSQL URL import fills an editable form and sends its secret only as a credential action", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await page.getByRole("button", { name: "Import URL" }).click();
  await page
    .getByRole("textbox", { name: "Connection URL" })
    .fill("postgresql://alice:p%40ss@db.example.test:5433/app?sslmode=require");
  await page.getByRole("button", { name: "Apply URL" }).click();
  await expect(
    page.getByRole("textbox", { name: "Host", exact: true }),
  ).toHaveValue("db.example.test");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "5433",
  );
  await expect(
    page.getByText(
      "SonicDB will also verify the server certificate and hostname.",
    ),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("edited");
  await page.getByRole("button", { name: "Test connection" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  const state = await page.evaluate(() => (window as any).__connectionTest);
  expect(state.calls.map((call: any) => call.password)).toEqual([
    { action: "replace", value: "p@ss" },
    { action: "replace", value: "p@ss" },
  ]);
  expect(state.calls.map((call: any) => call.draft.database)).toEqual([
    "edited",
    "edited",
  ]);
  expect(JSON.stringify(state.profiles)).not.toContain("p@ss");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "p@ss",
  );
});

test("validates fields and saves a profile that can be reopened and deleted", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await expect(
    page.getByRole("textbox", { name: "Name", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByText("Host is required")).toBeVisible();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Local PG");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("localhost");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("app");
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("me");
  await page.getByLabel("Password", { exact: true }).fill("secret");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.locator(".explorer-tree").getByText("Local PG", { exact: true }),
  ).toBeVisible();
  await connectionAction(page, "Local PG", "Edit…");
  // A stored password is an empty field that says what is behind it, and one
  // button to be rid of it — not a vocabulary of keep, replace and forget.
  const password = page.getByLabel("Password", { exact: true });
  await expect(password).toHaveValue("");
  await expect(password).toHaveAttribute("placeholder", "Saved password");
  await page.getByRole("button", { name: "Forget it" }).click();
  await expect(password).toHaveAttribute(
    "placeholder",
    "Will be removed on save",
  );
  await page.getByRole("button", { name: "Keep it" }).click();
  await expect(password).toHaveAttribute("placeholder", "Saved password");
  await page.getByRole("button", { name: "Cancel" }).click();
  await connectionAction(page, "Local PG", "Delete…");
  await expect(
    page.locator(".explorer-tree").getByText("Local PG", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Delete profile" }).click();
  await expect(page.getByText("No connections yet")).toBeVisible();
});

// The store keeps a password against the route, so the form must not offer to
// keep one across a bastion change: the save would be refused, and the refusal
// would talk about a target the user did not touch.
test("a saved database password cannot be kept across a bastion change", async ({
  page,
}) => {
  await native(page, [{ ...tunnelProfile, hasSshPassphrase: false }]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
    "placeholder",
    "Saved password",
  );
  await page
    .getByRole("textbox", { name: "SSH host", exact: true })
    .fill("other-bastion.example.test");
  await expect(
    page.getByText(
      /Enter the password again .* the connection target changed/i,
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByLabel("Password", { exact: true }),
  ).toHaveAccessibleDescription(/Enter the password again/);
  await page.getByRole("button", { name: "Forget it" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();
});

test("saved password can be kept only for the unchanged target or explicitly forgotten", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("other.example.test");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: /enter the password again/i }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Forget it" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await connectionAction(page, "Warehouse", "Edit…");
  // Nothing is stored any more, so there is nothing to forget and no
  // placeholder standing in for a secret.
  await expect(page.getByRole("button", { name: "Forget it" })).toHaveCount(0);
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
    "placeholder",
    "",
  );
});

test("ClickHouse transport defaults and timeout limits are validated before IPC", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "TLS / SSL");
  await expect(page.getByLabel("Use SSL")).toBeChecked();
  await page.getByLabel("Use SSL").uncheck();
  await expect(page.getByLabel("Use SSL")).not.toBeChecked();
  await expect(
    page.getByText("This connection is not encrypted."),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "CA certificate (PEM)" }),
  ).toBeHidden();
  await page
    .getByRole("combobox", { name: "Engine" })
    .selectOption("clickhouse");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8123",
  );
  await page.getByLabel("Use SSL").check();
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8443",
  );
  await expect(
    page.getByRole("textbox", { name: "CA certificate (PEM)" }),
  ).toBeVisible();
  await page.getByLabel("Use SSL").uncheck();
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8123",
  );
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("CH");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("ch.example.test");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("default");
  await page
    .getByRole("textbox", { name: "Username", exact: true })
    .fill("default");
  await page.getByText("Advanced", { exact: true }).click();
  await page
    .getByRole("spinbutton", { name: "Connect timeout (seconds)" })
    .fill("121");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: /connect timeout.*120/i }),
  ).toBeVisible();
  await page
    .getByRole("spinbutton", { name: "Connect timeout (seconds)" })
    .fill("120");
  await page
    .getByRole("spinbutton", { name: "Query timeout (seconds)" })
    .fill("3601");
  // A complaint about a field in Advanced has to open the place
  // the field is set, or it points at a section the user cannot see.
  await page.getByText("Advanced", { exact: true }).click();
  await expect(
    page.getByRole("spinbutton", { name: "Query timeout (seconds)" }),
  ).toBeHidden();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: /query timeout.*3600/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("spinbutton", { name: "Query timeout (seconds)" }),
  ).toBeVisible();
});

test("TLS verification modes explain their guarantees and hide unused CA settings", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "TLS / SSL");
  await page.getByLabel("Use SSL").check();
  await page.getByLabel("Certificate check").selectOption("require");
  await expect(
    page.getByText(
      "This connection is encrypted, but the server's identity is not verified.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "CA certificate (PEM)" }),
  ).toBeHidden();
  await page.getByLabel("Certificate check").selectOption("verify-ca");
  const pem = page.getByRole("textbox", { name: "CA certificate (PEM)" });
  await expect(pem).toBeHidden();
  const ca = page.getByRole("combobox", { name: "CA trust" });
  await ca.selectOption("custom");
  await expect(pem).toBeVisible();
  await page.getByRole("button", { name: "Load PEM file…" }).click();
  await expect(pem).toHaveValue(/BEGIN CERTIFICATE/);
  await ca.selectOption("none");
  await expect(pem).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Load PEM file…" }),
  ).toBeHidden();
});

test("client certificate and key can be chosen and are cleared when TLS is disabled", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "TLS / SSL");
  await page.getByLabel("Use SSL").check();
  await page
    .locator("label")
    .filter({ has: page.locator('input[name="client-certificate"]') })
    .getByRole("button", { name: "Choose…" })
    .click();
  await page
    .locator("label")
    .filter({ has: page.locator('input[name="client-key"]') })
    .getByRole("button", { name: "Choose…" })
    .click();
  await expect(page.locator('input[name="client-certificate"]')).toHaveValue(
    "/tmp/client.pem",
  );
  await expect(page.locator('input[name="client-key"]')).toHaveValue(
    "/tmp/client.pem",
  );
  await page.getByLabel("Use SSL").uncheck();
  await page.getByLabel("Use SSL").check();
  await expect(page.locator('input[name="client-key"]')).toHaveValue("");
});

test("a Redshift Data API profile can be tested and saved after editing database-wire fields", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page, "Amazon Redshift Serverless");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Host", { exact: true }).fill("https://invalid/");
  await dialog.getByLabel("Port", { exact: true }).fill("0");
  await openSection(page, "TLS / SSL");
  await dialog
    .getByLabel("Endpoint hostname", { exact: true })
    .fill("bad/path");
  await openSection(page, "Route & SSH");
  await dialog
    .getByRole("combobox", { name: "Connection route" })
    .selectOption("redshiftDataApi");
  await expect(dialog.getByLabel("Host", { exact: true })).toHaveCount(0);
  await expect(
    dialog.getByRole("combobox", { name: "Authentication", exact: true }),
  ).toHaveValue("iam");
  await dialog.getByLabel("Database", { exact: true }).fill("analytics");
  await dialog.getByLabel("AWS region", { exact: true }).fill("us-east-1");
  const testConnection = dialog.getByRole("button", {
    name: "Test connection",
  });
  const workgroup = dialog.getByLabel("Workgroup name");
  await testConnection.click();
  await expect(
    dialog.getByText("Enter the Redshift Serverless workgroup name"),
  ).toBeVisible();
  await expect(workgroup).toBeFocused();
  await workgroup.fill("warehouse");
  await testConnection.click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__connectionTest.calls.at(-1)),
    )
    .toMatchObject({
      command: "test_connection",
      draft: {
        redshiftDataApi: true,
        host: "",
        port: 5439,
        endpointHostname: null,
        database: "analytics",
        connectTimeoutSeconds: 60,
        aws: {
          service: "redshiftServerless",
          auth: "iam",
          workgroupName: "warehouse",
        },
      },
      password: { action: "forget" },
    });
  await dialog.getByRole("button", { name: "Save connection" }).click();
  await expect(dialog).toBeHidden();
  await connectionAction(page, "warehouse", "Edit…");
  await openSection(page, "Route & SSH");
  await expect(
    dialog.getByRole("combobox", { name: "Connection route" }),
  ).toHaveValue("redshiftDataApi");
});

test("private profile settings remove already saved drafts and preserve the old TLS choice", async ({
  page,
}) => {
  await native(page, [{ ...profile, tlsMode: "disable" }]);
  await chooseConnection(page, profile.id);
  await page.locator(".cm-content").fill("SELECT 42");
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[0]?.doc)
    .toBe("SELECT 42");
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "TLS / SSL");
  await expect(page.getByLabel("Use SSL")).not.toBeChecked();
  await openSection(page, "Advanced");
  await page.getByLabel("Private SQL tabs for this connection").check();
  await expect(
    page.getByLabel("Record query history for this connection"),
  ).not.toBeChecked();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator(".private-badge")).toBeVisible();
  await expect
    .poll(async () => (await storedWorkspace(page))?.tabs[0]?.doc)
    .toBe("");
  await expect(page.locator(".cm-content")).toHaveText("SELECT 42");
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Advanced");
  await expect(
    page.getByLabel("Private SQL tabs for this connection"),
  ).toBeChecked();
});
