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
  ssh: {
    host: "bastion.example.test",
    port: 22,
    username: "tunnel",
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
  await expect(page.getByText("Name is required")).toBeVisible();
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
    page.locator(".connection-list").getByText("Local PG", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit Local PG" }).click();
  await expect(page.getByLabel("Saved password")).toHaveValue("keep");
  await page.getByLabel("Saved password").selectOption("replace");
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
  await page.getByLabel("Saved password").selectOption("keep");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Delete Local PG" }).click();
  await expect(
    page.locator(".connection-list").getByText("Local PG", { exact: true }),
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
    .getByRole("textbox", { name: /SSH private key path/i })
    .fill("/Users/me/.ssh/id_ed25519");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.locator(".connection-list").getByText("SSH Direct", { exact: true }),
  ).toBeVisible();
});

test("saved SSH passphrase is shown as kept and can be replaced or forgotten", async ({
  page,
}) => {
  await native(page, [tunnelProfile]);
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
  await expect(page.getByLabel("Saved SSH passphrase")).toHaveValue("keep");
  await page.getByLabel("Saved SSH passphrase").selectOption("forget");
  await expect(page.getByLabel("Saved SSH passphrase")).toHaveValue("forget");
  await page.getByLabel("Saved SSH passphrase").selectOption("keep");
  await page.getByLabel("Use SSH tunnel").uncheck();
  // Disabling the tunnel has already decided the passphrase, so the form
  // reports what saving will do instead of asking for a done action.
  await expect(page.getByLabel("Saved SSH passphrase")).toHaveValue("forget");
  await expect(
    page.getByText(
      /Saving without the tunnel removes the saved SSH passphrase/i,
    ),
  ).toBeVisible();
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
  await expect(fields).toHaveCount(8);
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
    page.getByRole("textbox", { name: /SSH private key path/i }),
  ).toHaveValue("/Users/me/.ssh/id_ed25519");
  await expect(page.getByLabel("Saved SSH passphrase")).toHaveValue("keep");
  await expect(page.getByLabel("Saved password")).toHaveValue("keep");

  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();
  await expect(
    page.locator(".connection-list").getByText("SSH Profile", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit SSH Profile" }).click();
  await expect(
    page.getByRole("textbox", { name: "SSH host", exact: true }),
  ).toHaveValue("bastion.example.test");
  await expect(page.getByLabel("Saved SSH passphrase")).toHaveValue("keep");
});

test("the native key chooser fills the path, and cancelling leaves it alone", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
  const keyPath = page.getByRole("textbox", { name: /SSH private key path/i });

  await page.evaluate(() => {
    (window as any).__connectionTest.chosenKeyPath =
      "/Users/me/.ssh/id_ed25519";
  });
  await page.getByRole("button", { name: "Browse file" }).click();
  await expect(keyPath).toHaveValue("/Users/me/.ssh/id_ed25519");

  // A cancelled panel reports nothing, which must not erase a chosen key.
  await page.evaluate(() => {
    (window as any).__connectionTest.chosenKeyPath = null;
  });
  await page.getByRole("button", { name: "Browse file" }).click();
  await expect(keyPath).toHaveValue("/Users/me/.ssh/id_ed25519");

  await page.evaluate(() => {
    (window as any).__connectionTest.keyPickerFailure =
      "Could not open the native file chooser.";
  });
  await page.getByRole("button", { name: "Browse file" }).click();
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
  await expect(page.getByLabel("Saved password")).toHaveValue("keep");
  await page
    .getByRole("textbox", { name: "SSH host", exact: true })
    .fill("other-bastion.example.test");
  await expect(
    page.getByText(
      /Replace or forget the saved password after changing the connection target/i,
    ),
  ).toBeVisible();
  await expect(page.getByLabel("Saved password")).not.toHaveValue("keep");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator(".connection-form-error")).toContainText(
    "Replace or forget the saved password after changing the connection target",
  );
  await page.getByLabel("Saved password").selectOption("forget");
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(page.locator("dialog.connection-dialog")).toBeHidden();
});

test("test failure message identifies the failing hop", async ({ page }) => {
  await native(page);
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.getByLabel("Use SSH tunnel").check();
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
    .getByRole("textbox", { name: /SSH private key path/i })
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
    page
      .getByRole("alert")
      .filter({ hasText: /replace or forget the saved password/i }),
  ).toBeVisible();
  await page.getByLabel("Saved password").selectOption("forget");
  await page.getByRole("button", { name: "Save connection" }).click();
  await page.getByRole("button", { name: "Edit Warehouse" }).click();
  await expect(page.getByText("No saved password")).toBeVisible();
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
  await page
    .getByRole("combobox", { name: "Engine" })
    .selectOption("clickhouse");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8443",
  );
  await page
    .getByRole("combobox", { name: "TLS mode" })
    .selectOption("disable");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8123",
  );
  await expect(
    page.getByRole("textbox", { name: "Custom CA certificate (PEM)" }),
  ).toBeDisabled();
  await page
    .getByRole("combobox", { name: "TLS mode" })
    .selectOption("verify-full");
  await expect(page.getByRole("spinbutton", { name: "Port" })).toHaveValue(
    "8443",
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
  await page.getByRole("button", { name: "Save connection" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: /query timeout.*3600/i }),
  ).toBeVisible();
});
