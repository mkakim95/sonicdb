import { expect, test, type Page } from "@playwright/test";

const profile = {
  id: "profile-1",
  name: "Warehouse",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: true,
  hasSshPassphrase: false,
  folder: "",
};

const tunnelProfile = {
  id: "profile-ssh",
  name: "SSH Profile",
  engine: "postgresql",
  host: "db.example.test",
  port: 5432,
  database: "analytics",
  username: "analyst",
  tlsMode: "verify-full",
  caCertificatePem: null,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  hasPassword: true,
  hasSshPassphrase: true,
  folder: "",
  ssh: {
    host: "bastion.example.test",
    port: 22,
    username: "tunnel",
    auth: "privateKey",
    privateKeyPath: "/Users/me/.ssh/id_ed25519",
  },
};

async function native(page: Page, initial: (typeof profile)[] = []) {
  await page.addInitScript((profiles) => {
    const state = {
      profiles,
      testFailure: "",
      pendingTest: false,
      pendingSave: false,
      chosenKeyPath: null as string | null,
      keyPickerFailure: "",
      databases: ["analytics", "demo-gen", "kcell-zoo", "reporting"],
      databasesFailure: "",
      databaseCalls: [] as { password: string; databases: string[] }[],
    };
    Object.assign(window, { __connectionTest: state });
    Object.assign(window, { isTauri: true });
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "list_connections") return state.profiles;
          if (command === "save_connection") {
            if (state.pendingSave)
              await new Promise((resolve) => setTimeout(resolve, 500));
            const draft = args.draft as typeof profile;
            const password = args.password as { action: string };
            const sshPassphrase = args.sshPassphrase as
              { action: string } | undefined;
            const oldProfile = state.profiles.find(
              (item) => item.id === draft.id,
            );
            const saved = {
              ...draft,
              id: draft.id ?? `profile-${state.profiles.length + 1}`,
              hasPassword:
                password.action === "replace" ||
                (password.action === "keep" &&
                  state.profiles.some(
                    (item) => item.id === draft.id && item.hasPassword,
                  )),
              hasSshPassphrase:
                sshPassphrase?.action === "replace"
                  ? true
                  : sshPassphrase?.action === "forget"
                    ? false
                    : Boolean(
                        oldProfile?.hasSshPassphrase && Boolean(draft.ssh),
                      ),
            };
            state.profiles = [
              ...state.profiles.filter((item) => item.id !== saved.id),
              saved,
            ];
            return { profile: saved, warning: null };
          }
          if (command === "delete_connection") {
            state.profiles = state.profiles.filter(
              (item) => item.id !== args.id,
            );
            return { warning: null };
          }
          if (command === "choose_ssh_private_key") {
            if (state.keyPickerFailure) throw state.keyPickerFailure;
            return state.chosenKeyPath;
          }
          if (command === "list_databases") {
            const draft = args.draft as typeof profile & {
              databases?: string[];
            };
            state.databaseCalls.push({
              password: (args.password as { action: string }).action,
              databases: draft.databases ?? [],
            });
            if (state.databasesFailure) throw state.databasesFailure;
            return state.databases;
          }
          if (command === "test_connection") {
            if (state.pendingTest)
              await new Promise((resolve) => setTimeout(resolve, 500));
            if (state.testFailure) throw state.testFailure;
            return { elapsedMs: 12, message: "SELECT 1 completed" };
          }
          return null;
        },
      },
    });
  }, initial);
  await page.goto("/");
}

test("browser preview explains that connections require the desktop app", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Add connection" }).click();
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
  await page.getByRole("button", { name: "Add connection" }).click();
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
  await page.getByRole("button", { name: "Edit Local PG" }).click();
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
  await page.getByRole("button", { name: "Delete Local PG" }).click();
  await expect(
    page.locator(".explorer-tree").getByText("Local PG", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Delete profile" }).click();
  await expect(page.getByText("No connections yet")).toBeVisible();
});

test("enabling SSH shows tunnel fields and requires them before save", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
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
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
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
  await page.getByLabel("Use SSH tunnel").uncheck();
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
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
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
  });
  expect(saved.hasSshPassphrase).toBe(true);

  // Reopening shows the saved secret as kept, under the word for the method.
  await page.getByRole("button", { name: /^Edit / }).click();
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
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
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
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
  const fields = page.locator(
    ".connection-fields input:not([type='number']):not([type='checkbox']):not([type='password']), .connection-fields textarea",
  );
  await expect(fields).toHaveCount(9);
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

// `.connection-fields input` styles every field in the grid; the checkbox is
// not a field, and a 100%-wide one turns the whole row into its hit area.
test("the tunnel switch is a checkbox beside its label, not a field", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "Add connection" }).click();
  const checkbox = await page.getByLabel("Use SSH tunnel").boundingBox();
  const row = await page
    .locator("label", { hasText: "Use SSH tunnel" })
    .boundingBox();
  expect(checkbox!.width).toBeLessThan(40);
  expect(row!.height).toBeLessThan(24);
});

// Unticking the box to look at the form without the tunnel must not cost the
// user the bastion they configured, nor force them to prove the passphrase
// again for settings that never changed.
test("re-enabling the tunnel keeps its settings and saves without retyping", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
  await page.getByLabel("Use SSH tunnel").uncheck();
  await expect(
    page.getByRole("textbox", { name: "SSH host", exact: true }),
  ).toBeHidden();

  await page.getByLabel("Use SSH tunnel").check();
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
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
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
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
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
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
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
  await expect(page.locator(".connection-form-error")).toContainText(
    "Enter the password again",
  );
  await page.getByRole("button", { name: "Forget it" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();
});

test("test failure message identifies the failing hop", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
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
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  await page
    .getByRole("textbox", { name: "Host", exact: true })
    .fill("other.example.test");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: /enter the password again/i }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Forget it" }).click();
  await page.getByRole("button", { name: "Save connection" }).click();
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  // Nothing is stored any more, so there is nothing to forget and no
  // placeholder standing in for a secret.
  await expect(page.getByRole("button", { name: "Forget it" })).toHaveCount(0);
  await expect(page.getByLabel("Password", { exact: true })).toHaveAttribute(
    "placeholder",
    "",
  );
});

test("test result becomes stale on edit and failed tests show an error", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText(/SELECT 1 completed/)).toBeVisible();
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Warehouse 2");
  await expect(page.getByText(/SELECT 1 completed/)).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__connectionTest.testFailure = "Connection timed out";
  });
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByText("Connection timed out")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run query" })).toBeDisabled();
});

test("test and save cannot be duplicated while a request is pending", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.evaluate(() => {
    (window as any).__connectionTest.pendingTest = true;
  });
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Save connection" }),
  ).toBeDisabled();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Test connection" }),
  ).toBeEnabled();
  await page.evaluate(() => {
    (window as any).__connectionTest.pendingSave = true;
  });
  await page.getByRole("button", { name: "Save connection" }).click();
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
  await page.getByRole("button", { name: "Add connection" }).click();
  // No TLS is the default, and the certificate field only exists once TLS does.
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
  // A complaint about a field that lives behind Advanced has to open the place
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
    await page
      .getByRole("button", {
        name: `Edit ${ssh ? tunnelProfile.name : profile.name}`,
      })
      .click();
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
    await page
      .getByRole("button", {
        name: `Edit ${ssh ? tunnelProfile.name : profile.name}`,
      })
      .click();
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
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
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
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  await expect(all).not.toBeChecked();
  await expect(form.getByRole("checkbox", { name: /kcell-zoo/ })).toBeChecked();
  expect(
    await page.evaluate(
      () => (window as any).__connectionTest.databaseCalls.length,
    ),
  ).toBe(1);
});

test("a database listing that fails is reported beside the list, not instead of the form", async ({
  page,
}) => {
  await native(page, [profile]);
  await page.evaluate(() => {
    (window as any).__connectionTest.databasesFailure =
      "The SSH connection to db.example.test timed out.";
  });
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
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
  ).toHaveAttribute("fill", "#f7ce46");
  await expect(
    tree.locator('[aria-level="2"]').last().locator(".tree-icon path"),
  ).toHaveAttribute("fill", "#5090bf");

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
  await page.getByRole("button", { name: "Edit @172.17.10.31" }).click();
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
  await page.getByRole("button", { name: "Edit @172.17.10.31" }).click();
  await expect(
    page.getByRole("combobox", { name: "Folder", exact: true }),
  ).toHaveValue("mock-server");
});
