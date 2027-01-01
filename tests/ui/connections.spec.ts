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

test("an empty sidebar opens the connection form directly", async ({
  page,
}) => {
  await native(page);
  const empty = page.locator(".connection-empty");
  await expect(
    empty.getByRole("heading", { name: "No connections yet" }),
  ).toBeVisible();
  await empty.getByRole("button", { name: "Add connection" }).click();
  await expect(
    page.getByRole("heading", { name: "Add PostgreSQL connection" }),
  ).toBeVisible();
  await expect(page.getByLabel("Engine")).toHaveValue("postgresql");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(
    empty.getByRole("button", { name: "Add connection" }),
  ).toBeVisible();
});

test("connection actions stay visible while only the fields scroll at 1280×720", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  await openSection(page, "TLS / SSL");
  const dialog = page.locator(".connection-dialog");
  const title = dialog.getByRole("heading", {
    name: "Add PostgreSQL connection",
  });
  const actions = dialog.locator(".connection-actions");
  for (const name of ["Test connection", "Save connection"])
    await expect(actions.getByRole("button", { name })).toBeInViewport();

  await dialog.getByLabel("Connection route").selectOption("ssh");
  await dialog.getByLabel("Use SSL").check();
  await dialog.getByText("Advanced", { exact: true }).click();
  const before = {
    title: (await title.boundingBox())!.y,
    actions: (await actions.boundingBox())!.y,
  };
  const body = dialog.locator(".connection-form-body");
  const scroll = await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return {
      top: element.scrollTop,
      height: element.clientHeight,
      content: element.scrollHeight,
    };
  });
  expect(scroll.content).toBeGreaterThan(scroll.height);
  expect(scroll.top).toBeGreaterThan(0);
  expect((await title.boundingBox())!.y).toBeCloseTo(before.title, 0);
  expect((await actions.boundingBox())!.y).toBeCloseTo(before.actions, 0);
  expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0);
  for (const name of ["Test connection", "Save connection"])
    await expect(actions.getByRole("button", { name })).toBeInViewport();
  await actions.getByRole("button", { name: "Save connection" }).click();
  await expect(dialog.getByLabel("Host", { exact: true })).toBeFocused();
});

test("only General opens initially and each connection section has a summary", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  const dialog = page.locator(".connection-dialog");
  for (const title of [
    "General",
    "Route & SSH",
    "TLS / SSL",
    "Databases",
    "Advanced",
  ])
    await expect(
      dialog.locator("summary").getByText(title, { exact: true }),
    ).toBeVisible();
  await expect(dialog.locator("details[open]")).toHaveCount(1);
  await expect(
    dialog.getByRole("combobox", { name: "Folder", exact: true }),
  ).toBeVisible();
});

test("one save attempt shows invalid fields throughout the connection form", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  const dialog = page.getByRole("dialog");
  await openSection(page, "Route & SSH");
  await dialog.getByLabel("Connection route").selectOption("ssh");
  await dialog.getByText("Route & SSH", { exact: true }).click();
  await dialog.getByRole("button", { name: "Save connection" }).click();

  const host = dialog.getByLabel("Host", { exact: true });
  await expect(host).toBeFocused();
  await expect(host).toHaveAccessibleDescription("Host is required");
  await expect(
    dialog.getByLabel("Database", { exact: true }),
  ).toHaveAccessibleDescription("Database is required");
  await expect(dialog.getByLabel("SSH host", { exact: true })).toBeVisible();
  await expect(
    dialog.getByLabel("SSH host", { exact: true }),
  ).toHaveAccessibleDescription("SSH host is required");
  await host.fill("db.example.test");
  await expect(host).not.toHaveAttribute("aria-invalid");
  await expect(dialog.getByLabel("SSH host", { exact: true })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
});

test("opening a profile reveals its configured sections", async ({ page }) => {
  await native(page, [{ ...tunnelProfile, databases: ["analytics"] }]);
  await connectionAction(page, "SSH Profile", "Edit…");
  const dialog = page.getByRole("dialog");
  const expanded = dialog.locator("details[open] summary");
  for (const title of ["Route & SSH", "TLS / SSL", "Databases"])
    await expect(expanded.getByText(title, { exact: true })).toBeVisible();
});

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

test("ClickHouse HTTPS URL preserves explicit port and query credentials without auto-connect", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page, "ClickHouse");
  await page.getByRole("button", { name: "Import URL" }).click();
  await page
    .getByRole("textbox", { name: "Connection URL" })
    .fill(
      "https://ch.example.test:8443/?database=analytics&user=analyst&password=p%2Bass",
    );
  await page.getByRole("button", { name: "Apply URL" }).click();
  expect(
    await page.evaluate(() => (window as any).__connectionTest.calls),
  ).toEqual([]);
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8443",
  );
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("reports");
  await page.getByRole("button", { name: "Save connection" }).click();
  const calls = await page.evaluate(
    () => (window as any).__connectionTest.calls,
  );
  expect(calls[0].draft).toMatchObject({
    engine: "clickhouse",
    port: 8443,
    database: "reports",
    tlsMode: "verify-full",
  });
  expect(calls[0].password).toEqual({ action: "replace", value: "p+ass" });
});

test("invalid URL keeps the existing draft and never creates a profile", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("before.test");
  await page.getByRole("button", { name: "Import URL" }).click();
  await page
    .getByRole("textbox", { name: "Connection URL" })
    .fill("https://host.test/?query=DROP%20secret");
  await page.getByRole("button", { name: "Apply URL" }).click();
  await expect(
    page.getByRole("textbox", { name: "Host", exact: true }),
  ).toHaveValue("before.test");
  await expect(page.locator(".connection-url-error")).toContainText(
    "Unsupported parameter",
  );
  await expect(page.locator(".connection-url-error")).not.toContainText(
    "secret",
  );
  expect(
    await page.evaluate(() => (window as any).__connectionTest.profiles),
  ).toEqual([]);
});

test("PostgreSQL URL import requires username and database and drops a replaced secret", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await page.getByRole("button", { name: "Import URL" }).click();
  const input = page.getByRole("textbox", { name: "Connection URL" });
  await input.fill("postgresql://db.example.test/app");
  await page.getByRole("button", { name: "Apply URL" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByText("Username is required", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Import URL" }).click();
  await input.fill("postgresql://alice@db.example.test/");
  await page.getByRole("button", { name: "Apply URL" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByText("Database is required", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as any).__connectionTest.profiles),
  ).toEqual([]);
  await page.getByRole("button", { name: "Import URL" }).click();
  await input.fill("postgresql://alice:p%40ss@db.example.test/app");
  await page.getByRole("button", { name: "Apply URL" }).click();
  await page.getByRole("button", { name: "Import URL" }).click();
  await input.fill("postgresql://alice@db.example.test/app");
  await page.getByRole("button", { name: "Apply URL" }).click();
  expect(
    await page.evaluate(() => (window as any).__connectionTest.calls),
  ).toEqual([]);
  await page.getByRole("button", { name: "Save connection" }).click();
  const state = await page.evaluate(() => (window as any).__connectionTest);
  expect(state.calls).toHaveLength(1);
  expect(state.calls[0].password).toEqual({ action: "forget" });
  expect(state.profiles).toHaveLength(1);
  expect(JSON.stringify(state.profiles)).not.toContain("p@ss");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "p@ss",
  );
});

test("browser preview explains that connections require the desktop app", async ({
  page,
}) => {
  await page.goto("/");
  await addDataSource(page);
  await expect(
    page.getByText("Connections are available in the desktop app.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toBeDisabled();
});

test("validates fields and saves a profile that can be reopened and deleted", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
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

test("a connection can be saved and reopened in read-only mode", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await page.getByLabel("Read-only connection").check();
  await page.getByRole("radio", { name: "Red", exact: true }).check();
  await page.getByRole("button", { name: "Save connection" }).click();
  const saved = await page.evaluate(
    () => (window as any).__connectionTest.calls.at(-1)?.draft.readOnly,
  );
  expect(saved).toBe(true);
  await expect(page.getByRole("treeitem", { name: /Warehouse/ })).toHaveClass(
    /colored/,
  );
  await connectionAction(page, "Warehouse", "Edit…");
  await expect(page.getByLabel("Read-only connection")).toBeChecked();
  await expect(
    page.getByRole("radio", { name: "Red", exact: true }),
  ).toBeChecked();
});

test("enabling SSH shows tunnel fields and requires them before save", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  await page.getByLabel("Connection route").selectOption("ssh");
  await page.getByLabel("Authentication").selectOption("privateKey");
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("SSH Direct");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("localhost");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("app");
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("me");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.getByText("SSH host is required")).toBeVisible();
  await page
    .getByRole("textbox", { name: /SSH host/i })
    .fill("bastion.example.internal");
  await page.getByRole("spinbutton", { name: /SSH port/i }).fill("22");
  await page.getByRole("textbox", { name: /SSH username/i }).fill("tunnel");
  await page
    .getByRole("textbox", { name: /SSH private key/i })
    .fill("/Users/me/.ssh/id_ed25519");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.locator(".explorer-tree").getByText("SSH Direct", { exact: true }),
  ).toBeVisible();
});

test("saved SSH passphrase is shown as kept and can be replaced or forgotten", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  const passphrase = page.getByLabel("SSH key passphrase", { exact: true });
  await expect(passphrase).toHaveAttribute("placeholder", "Saved passphrase");
  await page
    .locator(".connection-row", { has: passphrase })
    .getByRole("button", { name: "Forget it" })
    .click();
  await expect(passphrase).toHaveAttribute(
    "placeholder",
    "Will be removed on save",
  );
  await page
    .locator(".connection-row", { has: passphrase })
    .getByRole("button", { name: "Keep it" })
    .click();
  await expect(passphrase).toHaveAttribute("placeholder", "Saved passphrase");
  await page.getByLabel("Connection route").selectOption("direct");
  // Disabling the tunnel has already decided the passphrase, so the form
  // reports what saving will do instead of asking for a done action.
  await expect(passphrase).toBeHidden();
  await expect(
    page.getByText(
      /Saving without the tunnel removes the saved SSH credential/i,
    ),
  ).toBeVisible();
});

// The tunnel the user configures in their other client is a password login to
// a bastion, with no key file anywhere. Saving one must ask for nothing else.
test("a tunnel can log in with a password and never asks for a key", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  await page.getByLabel("Connection route").selectOption("ssh");
  // Password is what a fresh tunnel offers, because it needs no file first.
  await expect(page.getByLabel("Authentication")).toHaveValue("password");
  await expect(
    page.getByRole("textbox", { name: /SSH private key/i }),
  ).toBeHidden();
  await expect(page.getByRole("button", { name: "Choose…" })).toBeHidden();
  await expect(page.getByLabel("SSH password", { exact: true })).toBeVisible();

  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("db.internal.test");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("app");
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("me");
  await page
    .getByRole("textbox", { name: "SSH host", exact: true })
    .fill("bastion.internal.test");
  await page.getByRole("textbox", { name: /SSH username/i }).fill("root");

  // Nothing stored and nothing typed is no way in, and the form says which
  // secret it is short of.
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Enter the SSH password" }),
  ).toBeVisible();

  await page.getByLabel("SSH password", { exact: true }).fill("hunter2");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();

  // What reached the backend is a password login carrying no key path, which
  // Rust refuses, and the secret went as its own credential.
  const saved = await page.evaluate(() =>
    (window as any).__connectionTest.profiles.at(-1),
  );
  expect(saved.ssh).toMatchObject({
    host: "bastion.internal.test",
    username: "root",
    auth: "password",
    privateKeyPath: "",
    agentSocketPath: "",
  });
  expect(saved.hasSshPassphrase).toBe(true);

  // Reopening shows the saved secret as kept, under the word for the method.
  await connectionAction(page, null, "Edit…");
  await openSection(page, "Route & SSH");
  await expect(page.getByLabel("Authentication")).toHaveValue("password");
  await expect(
    page.getByLabel("SSH password", { exact: true }),
  ).toHaveAttribute("placeholder", "Saved password");
});

// Switching method must not hand a key passphrase to a server as a password,
// and must not cost the user the key path they had chosen.
test("switching the SSH method puts the key aside and re-asks for the secret", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await expect(page.getByLabel("Authentication")).toHaveValue("privateKey");
  await expect(
    page.getByLabel("SSH key passphrase", { exact: true }),
  ).toHaveAttribute("placeholder", "Saved passphrase");

  await page.getByLabel("Authentication").selectOption("password");
  await expect(
    page.getByRole("textbox", { name: /SSH private key/i }),
  ).toBeHidden();
  await expect(
    page.getByText(/Enter the password again .* the tunnel settings changed/i),
  ).toBeVisible();

  await page.getByLabel("Authentication").selectOption("privateKey");
  await expect(
    page.getByRole("textbox", { name: /SSH private key/i }),
  ).toHaveValue("/Users/me/.ssh/id_ed25519");
});

// WebKit corrects text it thinks is a misspelled word, so a typed `tunnel`
// became `Tunnel` on blur and the profile authenticated as the wrong account,
// with nothing in the form to show why. Every field the user types free text
// into carries the three attributes that turn correction off; the password
// fields are excluded because WebKit never checks them. The loop covers fields
// added later, not only the ones the defect was found in.
test("no typed field in the connection form is subject to WebKit correction", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await openSection(page, "TLS / SSL");
  await page.getByRole("combobox", { name: "CA trust" }).selectOption("custom");
  const fields = page.locator(
    ".connection-fields input:not([type='number']):not([type='radio']):not([type='checkbox']):not([type='password']), .connection-fields textarea",
  );
  // Include the endpoint hostname and the closed New folder dialog's name.
  await expect(fields).toHaveCount(13);
  const unguarded = await fields.evaluateAll((nodes) =>
    nodes
      .filter(
        (node) =>
          node.getAttribute("autocapitalize") !== "off" ||
          node.getAttribute("autocorrect") !== "off" ||
          node.getAttribute("spellcheck") !== "false",
      )
      .map(
        (node) =>
          node.getAttribute("name") ??
          node.getAttribute("placeholder") ??
          node.tagName.toLowerCase(),
      ),
  );
  expect(unguarded).toEqual([]);
});

test("the connection route stays selectable across direct, SSH, and SSM", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Route & SSH");
  const route = page.getByLabel("Connection route");
  await expect(route).toHaveValue("direct");
  await route.selectOption("ssh");
  await expect(page.getByLabel("SSH host")).toBeVisible();
  await route.selectOption("ssm");
  await expect(page.getByLabel("SSH host")).toBeHidden();
  await page.getByLabel("SSM managed node").fill("i-0123456789abcdef");
  const details = page.getByText("Advanced", { exact: true });
  await details.click();
  const plugin = page.getByLabel("Session Manager plugin path");
  await plugin.fill("relative/path");
  await details.click();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(plugin).toBeFocused();
  await expect(plugin).toHaveAttribute("aria-invalid", "true");
  await expect(plugin).toHaveAccessibleDescription(/full path/);
  await route.selectOption("direct");
  await expect(page.getByLabel("SSM managed node")).toBeHidden();
});

test("a Kubernetes route sends its settings and names the cluster in the sidebar", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Route & SSH");
  const dialog = page.getByRole("dialog");
  const route = dialog.getByRole("combobox", { name: "Connection route" });
  await route.selectOption("kube");
  await expect(dialog.locator('datalist option[value="staging"]')).toHaveCount(
    1,
  );
  const context = dialog.getByLabel("Kubernetes context");
  await expect(context).toHaveAttribute("placeholder", "staging");
  await context.fill("prod");
  await dialog.getByLabel("Namespace").fill("data");
  const target = dialog.getByLabel("Pod, service or label selector");
  await target.fill("postgres");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(target).toBeFocused();
  await expect(target).toHaveAttribute("aria-invalid", "true");
  await target.fill("svc/postgres");
  // Another cluster is another server: the saved password is not reused.
  await expect(
    dialog.getByText(
      "Enter the password again — the connection target changed.",
    ),
  ).toBeVisible();
  await dialog.getByLabel("Password", { exact: true }).fill("secret");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__connectionTest.calls.at(-1)),
    )
    .toMatchObject({
      command: "test_connection",
      draft: {
        ssh: null,
        kube: {
          context: "prod",
          namespace: "data",
          target: "svc/postgres",
          kubeconfig: "",
          kubectlPath: "",
        },
      },
    });
  await dialog.getByRole("button", { name: "Save connection" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".connection-manager")).toContainText(
    "k8s prod/data · svc/postgres",
  );
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Route & SSH");
  await expect(route).toHaveValue("kube");
  await expect(target).toHaveValue("svc/postgres");
});

test("native path choices fill the Kubernetes, SSM and SSH agent settings", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  const dialog = page.getByRole("dialog");
  const route = dialog.getByLabel("Connection route");
  await route.selectOption("kube");
  await dialog.getByRole("button", { name: "Choose kubeconfig" }).click();
  await expect(dialog.getByLabel("Kubeconfig file")).toHaveValue("/tmp/config");

  await openSection(page, "Advanced");
  await dialog
    .getByRole("button", { name: "Choose kubectl", exact: true })
    .click();
  await expect(dialog.getByLabel("kubectl path")).toHaveValue(
    "/tmp/bin/kubectl",
  );

  await route.selectOption("ssm");
  await dialog
    .getByRole("button", { name: "Choose Session Manager plugin" })
    .click();
  await expect(dialog.getByLabel("Session Manager plugin path")).toHaveValue(
    "/tmp/bin/session-manager-plugin",
  );

  await route.selectOption("ssh");
  await dialog
    .getByRole("combobox", { name: "Authentication", exact: true })
    .selectOption("agent");
  await dialog.getByRole("button", { name: "Choose SSH agent socket" }).click();
  await expect(dialog.locator('[name="ssh-agent-socket"]')).toHaveValue(
    "/tmp/agent.sock",
  );
});

// Unticking the box to look at the form without the tunnel must not cost the
// user the bastion they configured, nor force them to prove the passphrase
// again for settings that never changed.
test("re-enabling the tunnel keeps its settings and saves without retyping", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await page.getByLabel("Connection route").selectOption("direct");
  await expect(
    page.getByRole("textbox", { name: "SSH host", exact: true }),
  ).toBeHidden();

  await page.getByLabel("Connection route").selectOption("ssh");
  await expect(
    page.getByRole("textbox", { name: "SSH host", exact: true }),
  ).toHaveValue("bastion.example.test");
  await expect(page.getByRole("spinbutton", { name: /SSH port/i })).toHaveValue(
    "22",
  );
  await expect(
    page.getByRole("textbox", { name: /SSH username/i }),
  ).toHaveValue("tunnel");
  await expect(
    page.getByRole("textbox", { name: /SSH private key/i }),
  ).toHaveValue("/Users/me/.ssh/id_ed25519");
  await expect(
    page.getByLabel("SSH key passphrase", { exact: true }),
  ).toHaveAttribute("placeholder", "Saved passphrase");
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
    "placeholder",
    "Saved password",
  );

  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();
  await expect(
    page.locator(".explorer-tree").getByText("SSH Profile", { exact: true }),
  ).toBeVisible();
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await expect(
    page.getByRole("textbox", { name: "SSH host", exact: true }),
  ).toHaveValue("bastion.example.test");
  await expect(
    page.getByLabel("SSH key passphrase", { exact: true }),
  ).toHaveAttribute("placeholder", "Saved passphrase");
});

test("the native key chooser fills the path, and cancelling leaves it alone", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  await page.getByLabel("Connection route").selectOption("ssh");
  await page.getByLabel("Authentication").selectOption("privateKey");
  const keyPath = page.getByRole("textbox", { name: /SSH private key/i });

  await page.evaluate(() => {
    (window as any).__connectionTest.chosenKeyPath =
      "/Users/me/.ssh/id_ed25519";
  });
  await page.getByRole("button", { name: "Choose…" }).click();
  await expect(keyPath).toHaveValue("/Users/me/.ssh/id_ed25519");

  // A cancelled panel reports nothing, which must not erase a chosen key.
  await page.evaluate(() => {
    (window as any).__connectionTest.chosenKeyPath = null;
  });
  await page.getByRole("button", { name: "Choose…" }).click();
  await expect(keyPath).toHaveValue("/Users/me/.ssh/id_ed25519");

  await page.evaluate(() => {
    (window as any).__connectionTest.keyPickerFailure =
      "Could not open the native file chooser.";
  });
  await page.getByRole("button", { name: "Choose…" }).click();
  await expect(
    page.getByText("Could not open the native file chooser."),
  ).toBeVisible();
  await expect(keyPath).toHaveValue("/Users/me/.ssh/id_ed25519");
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

test("test failure message identifies the failing hop", async ({ page }) => {
  await native(page);
  await addDataSource(page);
  await openSection(page, "Route & SSH");
  await page.getByLabel("Connection route").selectOption("ssh");
  await page.getByLabel("Authentication").selectOption("privateKey");
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("SSH Direct");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("localhost");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("app");
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("me");
  await page
    .getByRole("textbox", { name: "SSH host", exact: true })
    .fill("bastion.internal.example");
  await page.getByRole("spinbutton", { name: /SSH port/i }).fill("22");
  await page.getByRole("textbox", { name: /SSH username/i }).fill("tunnel");
  await page
    .getByRole("textbox", { name: /SSH private key/i })
    .fill("/Users/me/.ssh/id_ed25519");
  await page.evaluate(() => {
    (window as any).__connectionTest.testFailure =
      "SSH hop failed: unable to authenticate through bastion";
  });
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(
    page.getByText("SSH hop failed: unable to authenticate through bastion"),
  ).toBeVisible();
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

test("the tested badge survives presentation edits and expires when the route changes", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText(/SELECT 1 completed/)).toBeVisible();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Warehouse 2");
  await page.getByText("Advanced", { exact: true }).click();
  await page.getByLabel("Folder", { exact: true }).fill("A folder");
  await page.getByLabel(/read.only/i).check();
  await expect(page.getByText(/SELECT 1 completed/)).toBeVisible();
  await page.getByLabel("Database", { exact: true }).fill("different");
  await expect(page.getByText(/SELECT 1 completed/)).toHaveCount(0);
  await page.getByLabel("Database", { exact: true }).fill(profile.database);
  await page.evaluate(() => {
    (window as any).__connectionTest.testFailure = "Connection timed out";
  });
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText("Connection timed out")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
});

test("a pending Redshift connection test mentions a possible wake-up until canceled", async ({
  page,
}) => {
  await native(page, [{ ...profile, engine: "redshift", port: 5439 }]);
  await page.evaluate(() => {
    (window as any).__connectionTest.holdProbe = true;
  });
  await connectionAction(page, "Warehouse", "Edit…");
  await page.getByRole("button", { name: "Test connection" }).click();
  const hint = page
    .getByRole("status")
    .filter({ hasText: /may be waking up/i });
  await expect(hint).toBeVisible();
  await page.getByRole("button", { name: "Cancel test" }).click();
  await expect(hint).toHaveCount(0);
  await expect(page.getByText("Connection test canceled.")).toBeVisible();
});

test("test and save cannot be duplicated while a request is pending", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.evaluate(() => {
    (window as any).__connectionTest.pendingTest = true;
  });
  await connectionAction(page, "Warehouse", "Edit…");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toHaveText("Testing…");
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toHaveText("Save connection");
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toBeEnabled();
  await page.evaluate(() => {
    (window as any).__connectionTest.pendingSave = true;
  });
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toHaveText("Saving…");
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toHaveText("Test connection");
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toBeDisabled();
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

// Forget is the last user action even when a replacement was already typed.
for (const ssh of [false, true]) {
  test(`Forget removes a typed ${ssh ? "SSH passphrase" : "database password"}`, async ({
    page,
  }) => {
    await native(page, [ssh ? tunnelProfile : profile]);
    await connectionAction(
      page,
      ssh ? tunnelProfile.name : profile.name,
      "Edit…",
    );
    if (ssh) await openSection(page, "Route & SSH");
    const secret = page.getByLabel(ssh ? "SSH key passphrase" : "Password", {
      exact: true,
    });
    const row = page.locator(".connection-row", { has: secret });
    await secret.fill("replacement-for-test");
    await row.getByRole("button", { name: "Forget it", exact: true }).click();
    await expect(secret).toHaveValue("");
    // Typing again is a new replacement decision, and the button must agree.
    await secret.fill("another-replacement-for-test");
    await row.getByRole("button", { name: "Forget it", exact: true }).click();
    await expect(secret).toHaveValue("");
    await page.getByRole("button", { name: "Save connection" }).click();
    await connectionAction(
      page,
      ssh ? tunnelProfile.name : profile.name,
      "Edit…",
    );
    if (ssh) await openSection(page, "Route & SSH");
    await expect(secret).toHaveAttribute(
      "placeholder",
      ssh ? "Only if the key has one" : "",
    );
    await expect(
      row.getByRole("button", { name: "Forget it", exact: true }),
    ).toHaveCount(0);
  });
}

test("chooses which databases the explorer shows, and saves the choice", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Databases");
  const form = page.getByRole("dialog");
  const all = form.getByLabel("Show all databases in the explorer");
  // A profile that has never been narrowed shows the whole server, and the
  // list is not read until it is asked for.
  await expect(all).toBeChecked();
  await expect(
    form.getByRole("button", { name: "Load from server" }),
  ).toBeHidden();

  await all.uncheck();
  // Unticking starts from the database queries run in, so the explorer is
  // never left with nothing in it.
  await expect(form.getByRole("checkbox", { name: /analytics/ })).toBeChecked();
  await form.getByRole("button", { name: "Load from server" }).click();
  const list = form.getByRole("group", {
    name: "Databases shown in the explorer",
  });
  await expect(list.getByRole("checkbox")).toHaveCount(4);
  await expect(list.getByText("queries run here")).toBeVisible();

  // The listing is made with the profile's stored password, and asks for
  // every database rather than the ones already chosen.
  expect(
    await page.evaluate(() => (window as any).__connectionTest.databaseCalls),
  ).toEqual([{ password: "keep", databases: ["analytics"] }]);

  await form.getByRole("searchbox", { name: "Databases shown" }).fill("zoo");
  await expect(list.getByRole("checkbox")).toHaveCount(1);
  await list.getByRole("checkbox", { name: /kcell-zoo/ }).check();
  await form.getByRole("searchbox", { name: "Databases shown" }).fill("");
  await expect(list.getByRole("checkbox")).toHaveCount(4);

  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
  expect(
    await page.evaluate(
      () =>
        (window as any).__connectionTest.profiles.find(
          (item: { id: string }) => item.id === "profile-1",
        ).databases,
    ),
  ).toEqual(["analytics", "kcell-zoo"]);

  // Reopening shows the choice without reaching the server again.
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Databases");
  await expect(all).not.toBeChecked();
  await expect(form.getByRole("checkbox", { name: /kcell-zoo/ })).toBeChecked();
  expect(
    await page.evaluate(
      () => (window as any).__connectionTest.databaseCalls.length,
    ),
  ).toBe(1);

  await form.getByRole("button", { name: "Load from server" }).click();
  await expect(list.getByRole("checkbox")).toHaveCount(4);
  await list.getByRole("checkbox", { name: /analytics/ }).uncheck();
  await list.getByRole("checkbox", { name: /kcell-zoo/ }).uncheck();
  await expect(all).not.toBeChecked();
  await list.getByRole("checkbox", { name: "reporting" }).check();
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
  expect(
    await page.evaluate(
      () =>
        (window as any).__connectionTest.profiles.find(
          (item: { id: string }) => item.id === "profile-1",
        ).databases,
    ),
  ).toEqual(["reporting"]);
});

test("a database listing that fails is reported beside the list, not instead of the form", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.evaluate(() => {
    (window as any).__connectionTest.databasesFailure =
      "The SSH connection to db.example.test timed out.";
  });
  await connectionAction(page, "Warehouse", "Edit…");
  await openSection(page, "Databases");
  const form = page.getByRole("dialog");
  await form.getByLabel("Show all databases in the explorer").uncheck();
  await form.getByRole("button", { name: "Load from server" }).click();
  await expect(
    form.getByText("The SSH connection to db.example.test timed out."),
  ).toBeVisible();
  // The profile still saves: the picker is an offer, never a gate.
  await form.getByRole("button", { name: "Save connection" }).click();
  await expect(form).toBeHidden();
  expect(
    await page.evaluate(
      () =>
        (window as any).__connectionTest.profiles.find(
          (item: { id: string }) => item.id === "profile-1",
        ).databases,
    ),
  ).toEqual(["analytics"]);
});

test("folders group connections in the tree, and the form files one into them", async ({
  page,
}) => {
  // The sidebar DataGrip draws: a folder holding its data sources, unfiled
  // connections beside it, and one name order over both.
  await native(page, [
    { ...profile, id: "p-loose", name: "@172.17.10.31", folder: "" },
    {
      ...profile,
      id: "p-filed",
      name: "postgres@172.17.10.32",
      folder: "mock-server",
    },
    {
      ...profile,
      id: "p-ch",
      name: "DICTIONARY@172.17.10.32",
      engine: "clickhouse",
      folder: "mock-server",
    },
  ]);
  const tree = page.locator(".explorer-tree");
  const folder = page.getByRole("treeitem", { name: "Folder mock-server" });
  await expect(folder).toBeVisible();
  // Folders and loose connections share one level; what a folder holds is one
  // level in, which is the indent a user reads the grouping from.
  await expect(folder).toHaveAttribute("aria-level", "1");
  await expect(
    tree.getByRole("treeitem", { name: /^@172\.17\.10\.31/ }),
  ).toHaveAttribute("aria-level", "1");
  await expect(
    tree.getByRole("treeitem", { name: /^postgres@172\.17\.10\.32/ }),
  ).toHaveAttribute("aria-level", "2");
  // Each engine carries its own mark, so two connections to one host are told
  // apart without reading the line under the name.
  await expect(
    tree.locator('[aria-level="2"]').first().locator(".tree-icon path").first(),
  ).toHaveCSS("fill", "rgb(247, 206, 70)");
  await expect(
    tree.locator('[aria-level="2"]').last().locator(".tree-icon path"),
  ).toHaveCSS("fill", "rgb(114, 175, 224)");

  // Closing a folder takes away what it holds and nothing else.
  await folder.click();
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await expect(
    tree.getByRole("treeitem", { name: /^postgres@172\.17\.10\.32/ }),
  ).toHaveCount(0);
  await expect(
    tree.getByRole("treeitem", { name: /^@172\.17\.10\.31/ }),
  ).toBeVisible();
  await folder.click();
  await expect(
    tree.getByRole("treeitem", { name: /^postgres@172\.17\.10\.32/ }),
  ).toBeVisible();

  // Filing a connection is one field in the form, offering the folders that
  // already exist rather than asking the user to remember them.
  await connectionAction(page, "@172.17.10.31", "Edit…");
  const field = page.getByRole("combobox", { name: "Folder", exact: true });
  await expect(
    page.locator("#connection-folders option[value='mock-server']"),
  ).toHaveCount(1);
  await field.fill("mock-server");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    tree.getByRole("treeitem", { name: /^@172\.17\.10\.31/ }),
  ).toHaveAttribute("aria-level", "2");
  // And the folder it left is gone, because nothing stores one of its own.
  await connectionAction(page, "@172.17.10.31", "Edit…");
  await expect(
    page.getByRole("combobox", { name: "Folder", exact: true }),
  ).toHaveValue("mock-server");
});

test("the New menu offers creation and profile import in an empty sidebar", async ({
  page,
}) => {
  await native(page);
  const trigger = page.getByRole("button", { name: "New", exact: true });
  await trigger.click();
  const menu = page.getByRole("menu", { name: "New" });
  // The arrow that marks the submenu is decoration, and stays out of the name
  // a screen reader reads.
  await expect(menu.getByRole("menuitem")).toHaveText([
    /^Connection/,
    "Folder",
    /Import connection profiles…$/,
  ]);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // And the engines are behind Connection, which is where a driver lives in
  // the reference.
  const dataSource = page.getByRole("menuitem", {
    name: "Connection",
    exact: true,
  });
  await dataSource.click();
  const engines = page.getByRole("menu", { name: "Connection", exact: true });
  await expect(engines.getByRole("menuitem")).toHaveText([
    "PostgreSQL",
    "ClickHouse",
    "Amazon RDS PostgreSQL",
    "Amazon Aurora PostgreSQL",
    "Amazon Redshift",
    "Amazon Redshift Serverless",
  ]);

  // Escape closes the submenu, then the menu, and gives the `+` its focus
  // back rather than leaving the keyboard nowhere.
  await page.keyboard.press("Escape");
  await expect(engines).toHaveCount(0);
  await expect(dataSource).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // The whole menu is reachable from the keyboard, which is what a menu owes
  // over a row of buttons: down into it, right into the submenu, and Enter on
  // the engine that opens the dialog.
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await expect(dataSource).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Folder" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("menuitem", { name: "PostgreSQL", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "ClickHouse" }),
  ).toBeFocused();
  // ArrowLeft leaves the submenu for the item it belongs to, rather than
  // closing the menu out from under the keyboard.
  await page.keyboard.press("ArrowLeft");
  await expect(dataSource).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Add PostgreSQL connection" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(menu).toHaveCount(0);

  // A click anywhere else is a dismissal.
  await trigger.click();
  await expect(menu).toBeVisible();
  await page.locator(".explorer-tree").click({ position: { x: 5, y: 5 } });
  await expect(menu).toHaveCount(0);
});

test("the engine is chosen in the menu, and the dialog opens on it", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page, "ClickHouse");
  // ClickHouse answers on its own port, so opening on the engine has to mean
  // the port too — not PostgreSQL's with the engine relabelled.
  await expect(
    page.getByRole("heading", { name: "Add ClickHouse connection" }),
  ).toBeVisible();
  await expect(page.getByLabel("Engine")).toHaveValue("clickhouse");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8443",
  );
  await page.getByRole("button", { name: "Cancel" }).click();

  await addDataSource(page);
  await expect(
    page.getByRole("heading", { name: "Add PostgreSQL connection" }),
  ).toBeVisible();
  await expect(page.getByLabel("Engine")).toHaveValue("postgresql");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "5432",
  );
});

test("a folder can be made empty, filed into, and deleted while empty", async ({
  page,
}) => {
  await native(page, [{ ...profile, id: "p-loose", name: "Warehouse" }]);
  const tree = page.locator(".explorer-tree");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "Folder" }).click();
  // A folder the store knows nothing about: it is the sidebar's own, and it
  // waits for the connection that will live in it.
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("  ");
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(page.getByText("Name the folder.")).toBeVisible();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill(" staging ");
  await page.getByRole("button", { name: "Create folder" }).click();
  const folder = page.getByRole("treeitem", { name: "Folder staging" });
  await expect(folder).toBeVisible();
  await expect(folder).toHaveAttribute("aria-level", "1");

  // It survives the window being reopened, which is the difference between a
  // folder that was made and one that was only typed into a form.
  await page.reload();
  await expect(
    page.getByRole("treeitem", { name: "Folder staging" }),
  ).toBeVisible();

  // The form offers it like any other folder, and filing into it is what
  // makes it hold something.
  await connectionAction(page, "Warehouse", "Edit…");
  await expect(
    page.locator("#connection-folders option[value='staging']"),
  ).toHaveCount(1);
  await page
    .getByRole("combobox", { name: "Folder", exact: true })
    .fill("staging");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    tree.getByRole("treeitem", { name: /^Warehouse/ }),
  ).toHaveAttribute("aria-level", "2");
  // A folder holding connections is those connections: there is nothing to
  // delete while they are in it.
  await page
    .getByRole("treeitem", { name: "Folder staging" })
    .click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "Delete folder" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Emptied, it is deletable again — and deleting it takes it away for good.
  await connectionAction(page, "Warehouse", "Edit…");
  await page.getByRole("combobox", { name: "Folder", exact: true }).fill("");
  await page.getByRole("button", { name: "Save connection" }).click();
  await page
    .getByRole("treeitem", { name: "Folder staging" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder" }).click();
  await expect(
    page.getByRole("treeitem", { name: "Folder staging" }),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("treeitem", { name: "Folder staging" }),
  ).toHaveCount(0);
});

test("a folder's own menu makes a data source inside it", async ({ page }) => {
  // The reference opens `New ▸ Connection ▸ PostgreSQL` on a folder row, and
  // what it makes belongs to that folder. Here that is the only way to file a
  // connection without typing the folder's name into the form.
  await native(page, [
    { ...profile, id: "p-filed", name: "Warehouse", folder: "mock-server" },
  ]);
  const tree = page.locator(".explorer-tree");
  const folder = page.getByRole("treeitem", { name: "Folder mock-server" });
  await folder.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Folder mock-server" });
  // A folder holding connections is those connections: there is nothing to
  // delete, so the menu does not offer it.
  await expect(menu.getByRole("menuitem")).toHaveText([
    /^New connection/,
    /Rename folder$/,
  ]);
  await page.getByRole("menuitem", { name: "New connection" }).click();
  await expect(
    page.getByRole("menu", { name: "New connection" }).getByRole("menuitem"),
  ).toHaveText([
    "PostgreSQL",
    "ClickHouse",
    "Amazon RDS PostgreSQL",
    "Amazon Aurora PostgreSQL",
    "Amazon Redshift",
    "Amazon Redshift Serverless",
  ]);
  await page.getByRole("menuitem", { name: "ClickHouse" }).click();

  // The dialog opens on the engine *and* in the folder, so saving puts the
  // connection where the menu was opened.
  await expect(
    page.getByRole("heading", { name: "Add ClickHouse connection" }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Folder", exact: true }),
  ).toHaveValue("mock-server");
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Events CH");
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("clickhouse.test");
  await page
    .getByRole("textbox", { name: "Database", exact: true })
    .fill("app");
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("me");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    tree.getByRole("treeitem", { name: /^Events CH/ }),
  ).toHaveAttribute("aria-level", "2");

  // An empty folder's menu offers the delete the tree also keeps on hover,
  // and Escape leaves the menu without taking anything with it.
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "Folder" }).click();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("staging");
  await page.getByRole("button", { name: "Create folder" }).click();
  const empty = page.getByRole("treeitem", { name: "Folder staging" });
  await empty.click({ button: "right" });
  await expect(
    page.getByRole("menu", { name: "Folder staging" }).getByRole("menuitem"),
  ).toHaveText([/^New connection/, /Rename folder$/, /Delete folder$/]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Folder staging" })).toHaveCount(
    0,
  );
  await expect(empty).toBeVisible();
  await empty.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete folder" }).click();
  await expect(empty).toHaveCount(0);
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

test("a saved SSH password profile switches to agent without a hidden credential prompt", async ({
  page,
}) => {
  await native(page, [
    {
      ...tunnelProfile,
      hasPassword: false,
      ssh: { ...tunnelProfile.ssh!, auth: "password", privateKeyPath: "" },
    },
  ]);
  await connectionAction(page, "SSH Profile", "Edit…");
  await openSection(page, "Route & SSH");
  await openSection(page, "Databases");
  await page
    .getByRole("combobox", { name: "Authentication" })
    .selectOption("agent");
  await expect(
    page.getByRole("textbox", { name: "Agent socket", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Show all databases in the explorer").uncheck();
  await expect(
    page.getByRole("button", { name: "Load from server", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Show all databases in the explorer").check();
  await expect(page.getByLabel("SSH password", { exact: true })).toBeHidden();
  await expect(
    page.getByLabel("SSH private key", { exact: true }),
  ).toBeHidden();
  await page
    .getByRole("button", { name: "Save connection", exact: true })
    .click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  const saved = await page.evaluate(
    () => (window as any).__connectionTest.profiles[0],
  );
  expect(saved.ssh.auth).toBe("agent");
  expect(saved.hasSshPassphrase).toBe(false);
});

test("a Kubernetes proxy can use the Aurora hostname and database port for IAM", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page, "Amazon Aurora PostgreSQL");
  await openSection(page, "Route & SSH");
  await openSection(page, "TLS / SSL");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Forwarded Aurora");
  await dialog.getByLabel("Connection route").selectOption("kube");
  await dialog
    .getByLabel("Pod, service or label selector")
    .fill("svc/database-proxy");
  await dialog.getByLabel("Port", { exact: true }).fill("15432");
  await dialog.getByLabel("Database", { exact: true }).fill("analytics");
  await dialog.getByLabel("Username", { exact: true }).fill("analyst");
  await dialog
    .getByRole("combobox", { name: "Authentication", exact: true })
    .selectOption("iam");
  const hostname = "warehouse.cluster-abc.us-east-1.rds.amazonaws.com";
  await dialog
    .getByRole("textbox", { name: "Endpoint hostname", exact: true })
    .fill(hostname);
  await dialog.getByLabel("IAM endpoint port").fill("5432");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__connectionTest.calls.at(-1)),
    )
    .toMatchObject({
      draft: {
        host: "localhost",
        port: 15432,
        endpointHostname: hostname,
        iamEndpointPort: 5432,
        tlsMode: "verify-full",
        kube: { target: "svc/database-proxy" },
      },
    });
  await dialog.getByRole("button", { name: "Save connection" }).click();
  await expect(dialog).toBeHidden();
  await connectionAction(page, "Forwarded Aurora", "Edit…");
  await openSection(page, "TLS / SSL");
  await expect(
    dialog.getByRole("textbox", { name: "Endpoint hostname", exact: true }),
  ).toHaveValue(hostname);
  await expect(dialog.getByLabel("IAM endpoint port")).toHaveValue("5432");
});

for (const [preset, service, engine, host] of [
  [
    "Amazon RDS PostgreSQL",
    "rdsPostgres",
    "postgresql",
    "shop.xyz.us-east-1.rds.amazonaws.com",
  ],
  [
    "Amazon Aurora PostgreSQL",
    "auroraPostgres",
    "postgresql",
    "shop.cluster-ro-xyz.us-east-1.rds.amazonaws.com",
  ],
  [
    "Amazon Redshift",
    "redshiftProvisioned",
    "redshift",
    "warehouse.xyz.us-east-1.redshift.amazonaws.com",
  ],
  [
    "Amazon Redshift Serverless",
    "redshiftServerless",
    "redshift",
    "workgroup.123456789012.us-east-1.redshift-serverless.amazonaws.com",
  ],
] as const) {
  test(`${preset} sends IAM and SSM settings and reopens them on edit`, async ({
    page,
  }) => {
    await native(page);
    await addDataSource(page, preset);
    await openSection(page, "Route & SSH");
    await openSection(page, "TLS / SSL");
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("textbox", { name: "Name", exact: true })
      .fill("AWS Warehouse");
    await dialog.getByLabel("Host", { exact: true }).fill(host);
    await dialog.getByLabel("Database", { exact: true }).fill("analytics");
    if (engine === "postgresql")
      await dialog
        .getByRole("textbox", { name: "Username", exact: true })
        .fill("analyst");
    await dialog
      .getByRole("combobox", { name: "Authentication", exact: true })
      .selectOption("iam");
    await expect(dialog.getByLabel("Password", { exact: true })).toHaveCount(0);
    await expect(dialog.getByLabel("Use SSL")).toBeDisabled();
    await expect(
      dialog.getByRole("combobox", { name: "CA trust" }),
    ).toHaveValue(engine === "redshift" ? "awsRedshift" : "awsRds");
    await expect(
      dialog.locator('datalist option[value="dev-sso"]'),
    ).toHaveCount(1);
    await dialog.getByLabel("AWS profile", { exact: true }).fill("dev-sso");
    const route = dialog.getByRole("combobox", { name: "Connection route" });
    await route.selectOption("ssh");
    await expect(dialog.getByLabel("SSH host")).toBeVisible();
    await route.selectOption("ssm");
    await expect(dialog.getByLabel("SSH host")).toHaveCount(0);
    await expect(dialog.getByLabel("Use SSL")).toBeChecked();
    await expect(dialog.getByLabel("Use SSL")).toBeDisabled();
    await expect(dialog.getByLabel("Certificate check")).toHaveCount(0);
    await expect(
      dialog.getByText(
        "AWS SSM requires certificate and hostname verification.",
      ),
    ).toBeVisible();
    await dialog.getByLabel("SSM managed node").fill("i-0123456789abcdef");
    await dialog.getByRole("button", { name: "Test connection" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__connectionTest.calls.at(-1)),
      )
      .toMatchObject({
        command: "test_connection",
        draft: {
          engine,
          aws: { service, auth: "iam", profile: "dev-sso" },
          ssh: null,
          tlsMode: "verify-full",
          ssm: { target: "i-0123456789abcdef" },
        },
        password: { action: "forget" },
      });
    await dialog.getByRole("button", { name: "Save connection" }).click();
    await expect(dialog).toBeHidden();
    await connectionAction(page, "AWS Warehouse", "Edit…");
    await openSection(page, "Route & SSH");
    await expect(
      dialog.getByRole("combobox", { name: "Authentication", exact: true }),
    ).toHaveValue("iam");
    await expect(
      dialog.getByRole("combobox", { name: "Connection route" }),
    ).toHaveValue("ssm");
    await expect(dialog.getByLabel("SSM managed node")).toHaveValue(
      "i-0123456789abcdef",
    );
  });
}

test("imports profiles from the connection menu and reports a successful export", async ({
  page,
}) => {
  await native(page, [profile]);
  const sidebar = page.locator(".connection-manager");
  await sidebar.getByRole("button", { name: "New", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Import connection profiles…" })
    .click();
  await expect(
    sidebar
      .getByRole("status")
      .filter({ hasText: "Imported 1 connection profile" }),
  ).toBeVisible();
  await expect(
    sidebar.getByText("Imported Warehouse", { exact: true }),
  ).toBeVisible();

  await expect(
    sidebar.getByRole("treeitem", { name: /Imported Warehouse/ }),
  ).toHaveClass(/colored/);
  await sidebar.getByRole("button", { name: "New", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Export connection profiles…" })
    .click();
  await expect(
    sidebar
      .getByRole("status")
      .filter({ hasText: "exported without credentials" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            __connectionTest: { transferred: string[] };
          }
        ).__connectionTest.transferred,
    ),
  ).toEqual(["import", "export"]);
  expect(
    await page.evaluate(() => (window as any).__connectionTest.exportedColors),
  ).toEqual([{ id: "imported-1", color: "red" }]);
});

test("moves a connection from a keyboard submenu and renames the populated folder", async ({
  page,
}) => {
  await native(page, [
    { ...profile, id: "loose", name: "Warehouse" },
    { ...profile, id: "filed", name: "Development", folder: "Team" },
  ]);
  const conn = page.getByRole("treeitem", { name: /^Warehouse/ });
  await conn.press("Shift+F10");
  const move = page.getByRole("menuitem", { name: "Move to folder" });
  await move.press("ArrowRight");
  const menu = page.getByRole("menu", { name: "Move to folder" });
  await expect(menu.locator(".menu-swatch")).toHaveCount(0);
  await expect(
    menu.getByRole("menuitemradio", { name: "No folder" }),
  ).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitemradio", { name: "Team" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(conn).toHaveAttribute("aria-level", "2");
  await page.getByRole("treeitem", { name: /Folder Team/ }).press("Shift+F10");
  await page.getByRole("menuitem", { name: "Rename folder" }).click();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Production");
  await page.getByRole("button", { name: "Rename folder" }).click();
  await expect(
    page.getByRole("treeitem", { name: /Folder Production/ }),
  ).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /Folder Team/ })).toHaveCount(
    0,
  );
  await expect(conn).toHaveAttribute("aria-level", "2");
});

test("drags a connection into a folder and back to the top level", async ({
  page,
}) => {
  await native(page, [
    { ...profile, id: "loose", name: "Warehouse" },
    { ...profile, id: "filed", name: "Development", folder: "Team" },
  ]);
  const connection = page.getByRole("treeitem", { name: /^Warehouse/ });
  const folder = page.getByRole("treeitem", { name: /Folder Team/ });
  await connection.dragTo(folder);
  await expect(connection).toHaveAttribute("aria-level", "2");
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await connection.dispatchEvent("dragstart", { dataTransfer: transfer });
  await page
    .getByText("Drop here to remove from folder")
    .dispatchEvent("drop", { dataTransfer: transfer });
  await expect(connection).toHaveAttribute("aria-level", "1");
});

test("an empty folder replaces the quick-create choices and URL import focuses the URL", async ({
  page,
}) => {
  await native(page);
  const empty = page.locator(".connection-empty");
  await empty.getByRole("button", { name: "Import from URL" }).click();
  await expect(
    page.getByRole("textbox", { name: "Connection URL" }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "Folder" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Empty");
  await page.getByRole("button", { name: "Create folder" }).click();
  await expect(empty).toHaveCount(0);
  await expect(
    page.getByRole("treeitem", { name: /Folder Empty/ }),
  ).toBeVisible();
});

test("a nested context menu stays on screen at the zoomed bottom-right corner", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.evaluate(() => {
    document.documentElement.style.zoom = "150%";
  });
  const row = page.locator(".connection-node").first();
  await row.dispatchEvent("contextmenu", {
    button: 2,
    clientX: 1196,
    clientY: 795,
  });
  const color = page.getByRole("menuitem", { name: "Color", exact: true });
  await color.press("ArrowRight");
  const popup = page.getByRole("menu", { name: "Color", exact: true });
  await expect(popup).toBeVisible();
  const box = await popup.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1200);
  expect(box!.y + box!.height).toBeLessThanOrEqual(800);
});

test("cancels only the active connection probe and discards its late success", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  await page.evaluate(() => {
    (window as any).__connectionTest.holdProbe = true;
  });
  const testButton = page.getByRole("button", {
    name: "Test connection",
    exact: true,
  });
  await testButton.click();
  await page.getByRole("button", { name: "Cancel test", exact: true }).click();
  await expect(page.getByText("Connection test canceled.")).toBeVisible();
  await expect(page.getByText(/SELECT 1 completed/)).toHaveCount(0);
  expect(
    await page.evaluate(() => {
      const s = (window as any).__connectionTest;
      return s.probeIds.length === 1 && s.cancelledProbes[0] === s.probeIds[0];
    }),
  ).toBe(true);
  await page.evaluate(() => {
    (window as any).__connectionTest.holdProbe = false;
  });
  await testButton.click();
  await expect(page.getByText(/SELECT 1 completed/)).toBeVisible();
  await expect(page.getByText("Connection test canceled.")).toHaveCount(0);
});

test("pasting a URL into Host updates the edited profile and keeps typed secrets masked until revealed", async ({
  page,
}) => {
  await native(page, [profile]);
  await connectionAction(page, "Warehouse", "Edit…");
  const dialog = page.getByRole("dialog");
  const host = dialog.getByLabel("Host", { exact: true });
  await host.evaluate((input) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: () =>
          "postgres://alice:typed@new.example.test/app?application_name=demo",
      },
    });
    input.dispatchEvent(event);
  });
  await expect(host).toHaveValue("new.example.test");
  await expect(dialog.getByLabel("Connection URL")).toBeHidden();
  const password = dialog.getByLabel("Password", { exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await dialog.getByRole("button", { name: "Show password" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await expect(password).toHaveValue("typed");
  await dialog.getByRole("button", { name: "Hide password" }).click();
  await expect(password).toHaveAttribute("type", "password");
  await dialog.getByRole("button", { name: "Save connection" }).click();
  const state = await page.evaluate(() => (window as any).__connectionTest);
  expect(state.calls.at(-1).draft.id).toBe(profile.id);
  expect(state.profiles).toHaveLength(1);
});

test("signs in, discovers AWS endpoints, and tests with a secret reference", async ({
  page,
}) => {
  await native(page);
  await addDataSource(page, "Amazon Aurora PostgreSQL");
  const dialog = page.getByRole("dialog");
  const awsProfile = dialog.getByLabel("AWS profile", { exact: true });
  await awsProfile.evaluate(async (input: HTMLInputElement) => {
    for (const text of ["d", "dev", "dev-sso"]) {
      input.value = text;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      await Promise.resolve();
    }
  });
  await expect(dialog.getByText("AWS SSO expired (dev-sso)")).toBeVisible();
  const queriedProfiles = await page.evaluate(
    () => (window as any).__connectionTest.awsStatusProfiles,
  );
  expect(queriedProfiles.filter(Boolean)).toEqual(["dev-sso"]);
  await dialog.getByRole("button", { name: "Sign in with AWS SSO" }).click();
  await expect(dialog.getByText(/AWS SSO \(dev-sso\) expires/)).toBeVisible();

  await dialog.getByLabel("AWS region", { exact: true }).fill("us-east-1");
  await dialog
    .getByRole("button", { name: "Discover Aurora clusters" })
    .click();
  const clusters = dialog.getByRole("combobox", { name: "Aurora clusters" });
  expect(
    await clusters.evaluate((picker) =>
      Boolean(
        picker.compareDocumentPosition(
          document.querySelector('[name="host"]')!,
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ),
  ).toBe(true);
  await expect(
    clusters.getByRole("option", { name: /orders \(Reader\)/ }),
  ).toHaveCount(1);
  await clusters.selectOption("0");
  await expect(dialog.getByLabel("Host", { exact: true })).toHaveValue(
    "orders.cluster-ro-abc.us-east-1.rds.amazonaws.com",
  );
  await expect(dialog.getByLabel("Port", { exact: true })).toHaveValue("6432");
  await expect(dialog.getByLabel("Read-only connection")).toBeChecked();

  await openSection(page, "Route & SSH");
  await dialog.getByLabel("Connection route").selectOption("ssm");
  await dialog
    .getByRole("button", { name: "Discover SSM managed nodes" })
    .click();
  const nodes = dialog.getByRole("combobox", { name: "SSM managed nodes" });
  await expect(
    nodes.getByRole("option", { name: /Analytics Bastion/ }),
  ).toHaveCount(1);
  await nodes.selectOption("0");
  await expect(
    dialog.getByLabel("SSM managed node", { exact: true }),
  ).toHaveValue("i-0123456789abcdef");

  await dialog.getByLabel("Database", { exact: true }).fill("orders");
  await dialog
    .getByRole("combobox", { name: "Authentication", exact: true })
    .selectOption("secretsManager");
  await expect(dialog.getByLabel("Password", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("AWS secret ARN or name").fill("production/orders");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__connectionTest.calls.at(-1)),
    )
    .toMatchObject({
      command: "test_connection",
      draft: {
        username: "",
        aws: {
          auth: "secretsManager",
          secretId: "production/orders",
          region: "us-east-1",
        },
        ssm: { target: "i-0123456789abcdef", region: "us-east-1" },
      },
      password: { action: "forget" },
    });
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
