import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import * as api from "../src/connections/api";
import * as history from "../src/queries/history";
import { emptyDraft } from "../src/connections/form";
import { useConnectionForm } from "../src/connections/useConnectionForm";
import type { ConnectionProfile, SshSettings } from "../src/connections/types";

vi.mock("../src/connections/api", () => ({
  chooseSshPrivateKey: vi.fn(),
  chooseClientTlsFile: vi.fn(),
}));
vi.mock("../src/queries/history", () => ({
  historyApi: { page: vi.fn(), sql: vi.fn(), clear: vi.fn() },
  profileHasHistory: vi.fn(),
}));

const settings: SshSettings = {
  host: "bastion.example.com",
  port: 2222,
  username: "tunnel",
  auth: "privateKey",
  privateKeyPath: "/Users/me/.ssh/id_ed25519",
  agentSocketPath: "",
};

const tunnelled: ConnectionProfile = {
  ...emptyDraft("postgresql"),
  id: "profile-1",
  name: "Warehouse",
  host: "db.internal",
  database: "app",
  username: "me",
  hasPassword: false,
  hasSshPassphrase: true,
  ssh: { ...settings },
};

function form(listDatabases = vi.fn()) {
  return useConnectionForm({
    desktop: ref(true),
    busy: ref(false),
    saveProfile: vi.fn(),
    testProfile: vi.fn(),
    listDatabases,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("AWS SSM TLS", () => {
  it("upgrades the draft when selecting SSM or reopening a saved SSM route", async () => {
    const view = form();
    await view.open();
    view.enableSsl(false);
    expect(view.draft.value.tlsMode).toBe("disable");
    view.setRoute("ssm");
    expect(view.draft.value.tlsMode).toBe("verify-full");

    const oldProfile: ConnectionProfile = {
      ...tunnelled,
      ssh: null,
      tlsMode: "verify-ca",
      ssm: {
        target: "i-0123456789abcdef",
        region: "",
        awsProfile: "",
        pluginPath: "",
      },
    };
    await view.open(oldProfile);
    expect(view.draft.value.tlsMode).toBe("verify-full");
    expect(oldProfile.tlsMode).toBe("verify-ca");
  });
});

describe("URL import in a new connection", () => {
  it("replaces connection settings and old secrets atomically across repeated imports", async () => {
    const view = form();
    await view.open(undefined, "postgresql", "Team");
    view.draft.value.name = "Mine";
    view.draft.value.historyEnabled = false;
    view.draft.value.readOnly = true;
    view.enableSsh(true);
    view.connectionUrl.value =
      "postgresql://alice:old%23secret@db.example.test/app?sslmode=require";
    expect(view.applyConnectionUrl()).toBe(true);
    expect(view.draft.value).toMatchObject({
      name: "Mine",
      folder: "Team",
      historyEnabled: false,
      readOnly: true,
      engine: "postgresql",
      host: "db.example.test",
      database: "app",
      tlsMode: "verify-full",
      ssh: null,
      databases: [],
    });
    expect(view.passwordValue.value).toBe("old#secret");
    expect(view.passwordMode.value).toBe("replace");
    expect(view.urlNotices.value).toContain(
      "SonicDB will also verify the server certificate and hostname.",
    );
    expect(view.summary.value).not.toContain("secret");
    expect(view.connectionUrl.value).toBe("");

    view.connectionUrl.value =
      "https://ch.example.test:8443/?database=analytics";
    expect(view.applyConnectionUrl()).toBe(true);
    expect(view.draft.value).toMatchObject({
      name: "Mine",
      folder: "Team",
      historyEnabled: false,
      readOnly: true,
      engine: "clickhouse",
      host: "ch.example.test",
      port: 8443,
      database: "analytics",
      username: "default",
      tlsMode: "verify-full",
    });
    expect(view.passwordValue.value).toBe("");
    expect(view.passwordMode.value).toBe("forget");
    expect(view.urlNotices.value).toEqual([]);
    const previous = JSON.parse(JSON.stringify(view.draft.value));
    view.connectionUrl.value =
      "https://ch.example.test/?query=DROP%20TABLE%20secret";
    expect(view.applyConnectionUrl()).toBe(false);
    expect(view.draft.value).toEqual(previous);
    expect(view.passwordValue.value).toBe("");
    expect(view.urlError.value).not.toContain("secret");
  });

  it("keeps the imported secret separate through Test and Save and clears it on Cancel", async () => {
    const testProfile = vi
      .fn()
      .mockResolvedValue({ message: "Connected", elapsedMs: 1 });
    const saveProfile = vi
      .fn()
      .mockResolvedValue({ profile: { ...tunnelled }, warning: null });
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile,
      testProfile,
      listDatabases: vi.fn(),
    });
    await view.open();
    view.connectionUrl.value =
      "postgresql://alice:p%40ss@db.example.test/app?sslmode=verify-full";
    expect(view.applyConnectionUrl()).toBe(true);
    view.draft.value.database = "edited";
    await view.runTest();
    expect(testProfile.mock.calls[0][0]).toMatchObject({
      database: "edited",
      host: "db.example.test",
    });
    expect(testProfile.mock.calls[0][0]).not.toHaveProperty("password");
    expect(testProfile.mock.calls[0][1]).toEqual({
      action: "replace",
      value: "p@ss",
    });
    await view.save();
    expect(saveProfile.mock.calls[0][1]).toEqual({
      action: "replace",
      value: "p@ss",
    });
    await view.open();
    expect(view.connectionUrl.value).toBe("");
    expect(view.passwordValue.value).toBe("");
    expect(view.urlNotices.value).toEqual([]);
    view.connectionUrl.value = "https://u:p@localhost/";
    view.closeForm();
    await view.open();
    expect(view.connectionUrl.value).toBe("");
  });

  it("does not apply while Test or database loading is pending", async () => {
    let finishTest!: (value: { message: string; elapsedMs: number }) => void;
    let finishDatabases!: (value: string[]) => void;
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile: vi.fn(),
      testProfile: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finishTest = resolve;
          }),
      ),
      listDatabases: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finishDatabases = resolve;
          }),
      ),
    });
    await view.open();
    view.connectionUrl.value = "http://localhost:8123/";
    view.draft.value.host = "before";
    view.draft.value.username = "u";
    view.draft.value.database = "db";
    const testing = view.runTest();
    expect(view.canImportUrl.value).toBe(false);
    expect(view.applyConnectionUrl()).toBe(false);
    finishTest({ message: "Connected", elapsedMs: 1 });
    await testing;
    const loading = view.loadDatabases();
    expect(view.canImportUrl.value).toBe(false);
    finishDatabases(["db"]);
    await loading;
    expect(view.canImportUrl.value).toBe(true);
  });

  it("ignores database and Test responses from a form session replaced by URL import", async () => {
    let finishDatabases!: (value: string[]) => void;
    let finishTest!: (value: { message: string; elapsedMs: number }) => void;
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile: vi.fn(),
      testProfile: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finishTest = resolve;
          }),
      ),
      listDatabases: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            finishDatabases = resolve;
          }),
      ),
    });
    await view.open();
    const oldDatabases = view.loadDatabases();
    view.closeForm();
    await view.open();
    view.connectionUrl.value = "https://new.example.test/?database=analytics";
    expect(view.applyConnectionUrl()).toBe(true);
    finishDatabases(["old_database"]);
    await oldDatabases;
    expect(view.databaseChoices.value).toEqual([]);
    expect(view.draft.value.database).toBe("analytics");

    const oldTest = view.runTest();
    view.closeForm();
    await view.open();
    finishTest({ message: "Old server connected", elapsedMs: 1 });
    await oldTest;
    expect(view.tested.value).toBe("");
    view.connectionUrl.value = "postgresql://alice@pg.example.test/app";
    expect(view.applyConnectionUrl()).toBe(true);
    expect(view.tested.value).toBe("");
  });
});

describe("the SSH section of the connection form", () => {
  // Unticking the box is how a user looks at the form without the tunnel, and
  // it must not cost them the bastion they configured.
  it("gives back the settings it was disabled with", async () => {
    const view = form();
    await view.open(tunnelled);
    expect(view.sshPassphraseMode.value).toBe("keep");

    view.enableSsh(false);
    expect(view.draft.value.ssh).toBeNull();
    expect(view.sshPassphraseMode.value).toBe("forget");

    view.enableSsh(true);
    expect(view.draft.value.ssh).toEqual(settings);
    expect(view.sshTargetChanged.value).toBe(false);
    expect(view.sshPassphraseMode.value).toBe("keep");
    expect(view.sshPassphraseSaved.value).toBe(true);
    expect(view.validate()).toBe(true);
    expect(view.formError.value).toBe("");
    // The profile in the list is not edited by the form under it.
    expect(tunnelled.ssh).toEqual(settings);
  });

  it("gives back settings that were typed but never saved", async () => {
    const view = form();
    await view.open();
    view.enableSsh(true);
    view.draft.value.ssh = {
      host: "new-bastion.example.com",
      port: 22,
      username: "operator",
      auth: "privateKey",
      privateKeyPath: "/Users/me/.ssh/other_key",
      agentSocketPath: "",
    };

    view.enableSsh(false);
    view.enableSsh(true);
    expect(view.draft.value.ssh).toEqual({
      host: "new-bastion.example.com",
      port: 22,
      username: "operator",
      auth: "privateKey",
      privateKeyPath: "/Users/me/.ssh/other_key",
      agentSocketPath: "",
    });
  });

  it("starts a new form session without the previous profile's tunnel", async () => {
    const view = form();
    await view.open(tunnelled);
    view.enableSsh(false);

    await view.open();
    expect(view.draft.value.ssh).toBeNull();
    view.enableSsh(true);
    // A fresh tunnel starts on the method that needs no file chosen first.
    expect(view.draft.value.ssh).toEqual({
      host: "",
      port: 22,
      username: "",
      auth: "password",
      privateKeyPath: "",
      agentSocketPath: "",
    });
  });

  it("fills the key path from the native panel and keeps it when cancelled", async () => {
    const view = form();
    await view.open();
    view.enableSsh(true);

    vi.mocked(api.chooseSshPrivateKey).mockResolvedValue(
      "/Users/me/.ssh/id_ed25519",
    );
    await view.openSshKeyPicker();
    expect(view.draft.value.ssh?.privateKeyPath).toBe(
      "/Users/me/.ssh/id_ed25519",
    );

    vi.mocked(api.chooseSshPrivateKey).mockResolvedValue(null);
    await view.openSshKeyPicker();
    expect(view.draft.value.ssh?.privateKeyPath).toBe(
      "/Users/me/.ssh/id_ed25519",
    );

    vi.mocked(api.chooseSshPrivateKey).mockRejectedValue(
      "Could not open the native file chooser.",
    );
    await view.openSshKeyPicker();
    expect(view.formError.value).toBe(
      "Could not open the native file chooser.",
    );
    expect(view.draft.value.ssh?.privateKeyPath).toBe(
      "/Users/me/.ssh/id_ed25519",
    );
  });
});

describe("the query history switch", () => {
  // A profile saved before the switch existed carries no field at all. The
  // form must show it as recording, not silently offer to turn it off.
  it("shows a profile saved before the switch existed as recording", async () => {
    const legacy = { ...tunnelled } as Partial<ConnectionProfile>;
    delete legacy.historyEnabled;
    const view = form();
    await view.open(legacy as ConnectionProfile);
    expect(view.draft.value.historyEnabled).toBe(true);
    expect(view.clearHistoryOffered.value).toBe(false);
  });

  it("offers to delete what was recorded, and only when there is something", async () => {
    const view = form();
    vi.mocked(history.profileHasHistory).mockResolvedValue(true);
    await view.open(tunnelled);
    await view.enableHistory(false);
    expect(history.profileHasHistory).toHaveBeenCalledWith(
      history.historyApi,
      "profile-1",
    );
    expect(view.clearHistoryOffered.value).toBe(true);

    // Turning it back on is not a decision about stored statements.
    await view.enableHistory(true);
    expect(view.clearHistoryOffered.value).toBe(false);

    vi.mocked(history.profileHasHistory).mockResolvedValue(false);
    await view.enableHistory(false);
    expect(view.clearHistoryOffered.value).toBe(false);
  });

  it("makes no offer for a profile that has never been saved", async () => {
    const view = form();
    await view.open();
    await view.enableHistory(false);
    expect(history.profileHasHistory).not.toHaveBeenCalled();
    expect(view.clearHistoryOffered.value).toBe(false);
  });

  it("deletes the statements only after the switch itself is saved", async () => {
    const saveProfile = vi.fn().mockResolvedValue({
      profile: { ...tunnelled, historyEnabled: false },
      warning: null,
    });
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile,
      testProfile: vi.fn(),
      listDatabases: vi.fn(),
    });
    vi.mocked(history.profileHasHistory).mockResolvedValue(true);
    await view.open(tunnelled);
    await view.enableHistory(false);

    // Declining leaves the statements where they are.
    await view.save();
    expect(history.historyApi.clear).not.toHaveBeenCalled();

    await view.open(tunnelled);
    await view.enableHistory(false);
    view.clearHistoryOnSave.value = true;
    await view.save();
    expect(saveProfile).toHaveBeenCalled();
    expect(history.historyApi.clear).toHaveBeenCalledWith("profile-1");
  });

  it("keeps the form open and says so when the statements cannot be deleted", async () => {
    const saveProfile = vi.fn().mockResolvedValue({
      profile: { ...tunnelled, historyEnabled: false },
      warning: null,
    });
    const view = useConnectionForm({
      desktop: ref(true),
      busy: ref(false),
      saveProfile,
      testProfile: vi.fn(),
      listDatabases: vi.fn(),
    });
    vi.mocked(history.profileHasHistory).mockResolvedValue(true);
    vi.mocked(history.historyApi.clear).mockRejectedValue(
      "Query history is unavailable.",
    );
    await view.open(tunnelled);
    await view.enableHistory(false);
    view.clearHistoryOnSave.value = true;
    await view.save();
    expect(view.formError.value).toBe("Query history is unavailable.");
    // The profile itself is saved, so the request must not repeat by default.
    expect(view.clearHistoryOnSave.value).toBe(false);
  });
});

describe("what the form decides about a stored secret", () => {
  const withPassword: ConnectionProfile = {
    ...tunnelled,
    hasPassword: true,
    hasSshPassphrase: false,
  };

  // One password field and one button stand in for keep, replace and forget:
  // an empty field keeps what is stored, typing replaces it, Forget removes it.
  it("reads keep, replace and forget off the fields the user can see", async () => {
    const view = form();
    await view.open(withPassword);
    expect(view.passwordMode.value).toBe("keep");
    expect(view.passwordPlaceholder.value).toBe("Saved password");

    view.passwordValue.value = "typed";
    expect(view.passwordMode.value).toBe("replace");

    view.passwordValue.value = "";
    expect(view.passwordMode.value).toBe("keep");

    view.forgetPassword.value = true;
    expect(view.passwordMode.value).toBe("forget");
    expect(view.passwordPlaceholder.value).toBe("Will be removed on save");

    // A profile with nothing stored has nothing to keep.
    await view.open();
    expect(view.passwordMode.value).toBe("forget");
    view.passwordValue.value = "typed";
    expect(view.passwordMode.value).toBe("replace");
  });

  // Rust refuses to keep a password whose route changed, so the form has to
  // ask for it in the words it uses for the field.
  it("asks for the password again when the target moves under it", async () => {
    const view = form();
    await view.open(withPassword);
    view.draft.value.host = "elsewhere.internal";
    expect(view.passwordMode.value).toBe("keep");
    expect(view.validate()).toBe(false);
    expect(view.fieldIssues.value).toContainEqual({
      field: "password",
      message: "Enter the password again — the connection target changed",
    });

    view.forgetPassword.value = true;
    expect(view.validate()).toBe(true);
  });

  it("drops a saved passphrase with the tunnel it belonged to", async () => {
    const view = form();
    await view.open(tunnelled);
    expect(view.sshPassphraseMode.value).toBe("keep");
    view.enableSsh(false);
    expect(view.sshPassphraseMode.value).toBe("forget");
    expect(view.validate()).toBe(true);
  });
});

describe("what the form fills in for the user", () => {
  it("names a connection after its route and says how it is protected", async () => {
    const view = form();
    await view.open();
    expect(view.namePlaceholder.value).toBe("Connection name");
    expect(view.summary.value).toBe("");
    expect(view.useSsl.value).toBe(true);
    view.enableSsl(false);
    expect(view.transportNote.value).toBe("This connection is not encrypted.");

    view.draft.value.host = "db.internal";
    view.draft.value.username = "me";
    view.draft.value.database = "app";
    expect(view.namePlaceholder.value).toBe("me@db.internal");
    expect(view.summary.value).toBe("postgresql://me@db.internal:5432/app");

    view.enableSsh(true);
    view.draft.value.ssh = { ...settings };
    expect(view.transportNote.value).toBe(
      "SSH encrypts the connection to the bastion. The database connection beyond it has TLS off.",
    );
    expect(view.summary.value).toBe(
      "postgresql://me@db.internal:5432/app through tunnel@bastion.example.com:2222",
    );

    view.enableSsl(true);
    expect(view.transportNote.value).toBe("");
    expect(view.draft.value.tlsMode).toBe("verify-full");
  });

  // ClickHouse answers HTTP and HTTPS on different ports, and a port the user
  // typed is theirs to keep.
  it("moves only a default ClickHouse port when TLS is switched", async () => {
    const view = form();
    await view.open();
    view.draft.value.engine = "clickhouse";
    view.changeEngine();
    expect(view.draft.value.port).toBe(8443);

    view.enableSsl(true);
    expect(view.draft.value.port).toBe(8443);
    view.enableSsl(false);
    expect(view.draft.value.port).toBe(8123);

    view.draft.value.port = 9440;
    view.enableSsl(true);
    expect(view.draft.value.port).toBe(9440);
  });

  // The engine is chosen in the New menu now, so the dialog has to open on
  // it — and on its port, which is not PostgreSQL's.
  it("opens on the engine the New menu asked for", async () => {
    const view = form();
    await view.open(undefined, "clickhouse");
    expect(view.draft.value.engine).toBe("clickhouse");
    expect(view.draft.value.port).toBe(8443);

    await view.open();
    expect(view.draft.value.engine).toBe("postgresql");
    expect(view.draft.value.port).toBe(5432);

    // Editing opens on the profile's own engine, whatever the menu last said.
    await view.open(tunnelled, "clickhouse");
    expect(view.draft.value.engine).toBe("postgresql");
    expect(view.draft.value.port).toBe(5432);
  });

  // A menu opened on a folder row makes a data source *in* that folder, which
  // is the only way to file one without typing the name into the form.
  it("opens filed into the folder the menu was opened on", async () => {
    const view = form();
    await view.open(undefined, "clickhouse", "mock-server");
    expect(view.draft.value.folder).toBe("mock-server");
    expect(view.draft.value.engine).toBe("clickhouse");

    // The sidebar's own `+` names no folder, and the draft is unfiled.
    await view.open(undefined, "postgresql");
    expect(view.draft.value.folder).toBe("");

    // Editing keeps the profile's own folder rather than taking the menu's.
    await view.open(
      { ...tunnelled, folder: "localhost" },
      "postgresql",
      "mock-server",
    );
    expect(view.draft.value.folder).toBe("localhost");
  });

  it("clears a certificate that no longer has TLS to belong to", async () => {
    const view = form();
    await view.open();
    view.enableSsl(true);
    view.draft.value.caCertificatePem = "-----BEGIN CERTIFICATE-----";
    view.enableSsl(false);
    expect(view.draft.value.caCertificatePem).toBeNull();
  });
});

describe("choosing how the tunnel logs in", () => {
  // Rust refuses a key path a password login would not use, and a user who
  // switches back must not have to find the file again.
  it("puts the key path aside while a password login is selected", async () => {
    const view = form();
    await view.open(tunnelled);
    expect(view.sshAuth.value).toBe("privateKey");
    expect(view.sshSecretLabel.value).toBe("SSH key passphrase");

    view.changeSshAuth("password");
    expect(view.draft.value.ssh?.privateKeyPath).toBe("");
    expect(view.sshUsesPassword.value).toBe(true);
    expect(view.sshSecretLabel.value).toBe("SSH password");

    view.changeSshAuth("privateKey");
    expect(view.draft.value.ssh?.privateKeyPath).toBe(settings.privateKeyPath);
  });

  // The stored secret belongs to the method it was entered for; switching is
  // never a decision to hand it to the other one.
  it("drops a typed secret when the method under it changes", async () => {
    const view = form();
    await view.open(tunnelled);
    view.sshPassphraseValue.value = "typed-for-the-key";
    expect(view.sshPassphraseMode.value).toBe("replace");

    view.changeSshAuth("password");
    expect(view.sshPassphraseValue.value).toBe("");
    // The saved one is still there, but the route moved, so it has to be
    // decided about rather than silently reused.
    expect(view.sshTargetChanged.value).toBe(true);
    expect(view.validate()).toBe(false);
    expect(view.fieldIssues.value).toContainEqual({
      field: "sshSecret",
      message: "Enter the SSH passphrase again — the tunnel settings changed",
    });
  });

  it("offers a password login first on a tunnel that has just been enabled", async () => {
    const view = form();
    await view.open();
    view.enableSsh(true);
    expect(view.sshUsesPassword.value).toBe(true);
    expect(view.sshPassphrasePlaceholder.value).toBe("");

    view.draft.value.host = "db.internal";
    view.draft.value.username = "me";
    view.draft.value.database = "app";
    view.draft.value.ssh!.host = "bastion.internal";
    view.draft.value.ssh!.username = "root";
    // Nothing is stored and nothing is typed, so there is no way in yet.
    expect(view.validate()).toBe(false);
    expect(view.fieldIssues.value).toContainEqual({
      field: "sshSecret",
      message: "Enter the SSH password",
    });

    view.sshPassphraseValue.value = "hunter2";
    expect(view.validate()).toBe(true);
  });
});

describe("choosing which databases the explorer shows", () => {
  const server = ["analytics", "demo-gen", "kcell-zoo", "reporting"];

  it("opens the database picker before a session database has been entered", async () => {
    const view = form();
    await view.open();
    view.chooseAllDatabases(false);
    expect(view.allDatabases.value).toBe(false);
    view.draft.value.database = "reporting";
    await nextTick();
    expect(view.draft.value.databases).toEqual(["reporting"]);
    await view.open();
    expect(view.allDatabases.value).toBe(true);
  });

  it("starts on every database and narrows to the chosen ones", async () => {
    const listDatabases = vi.fn().mockResolvedValue(server);
    const view = form(listDatabases);
    await view.open({ ...tunnelled, database: "analytics" });
    // Nothing chosen is every database, which is the profile a picker has
    // never touched — and the list is not read until it is asked for.
    expect(view.allDatabases.value).toBe(true);
    expect(listDatabases).not.toHaveBeenCalled();

    // Unticking starts from the database queries actually run in, so the tree
    // is never left with nothing in it.
    view.chooseAllDatabases(false);
    expect(view.draft.value.databases).toEqual(["analytics"]);

    view.chooseDatabase("analytics", false);
    expect(view.databaseChoices.value).toContainEqual({
      name: "analytics",
      chosen: false,
      session: true,
      missing: false,
    });
    view.chooseDatabase("analytics", true);
    await view.loadDatabases();
    expect(view.databaseChoices.value.map((choice) => choice.name)).toEqual(
      server,
    );
    expect(
      view.databaseChoices.value.find((choice) => choice.name === "analytics"),
    ).toMatchObject({ chosen: true, session: true, missing: false });

    view.chooseDatabase("kcell-zoo", true);
    expect(view.draft.value.databases).toEqual(["analytics", "kcell-zoo"]);
    // An empty draft can still select another database before it is saved.
    view.chooseDatabase("kcell-zoo", false);
    view.chooseDatabase("analytics", false);
    expect(view.draft.value.databases).toEqual([]);
    expect(view.allDatabases.value).toBe(false);
    view.chooseDatabase("reporting", true);
    expect(view.draft.value.databases).toEqual(["reporting"]);
    view.chooseAllDatabases(true);
    expect(view.draft.value.databases).toEqual([]);
    expect(view.allDatabases.value).toBe(true);
  });

  it("keeps a chosen database the server no longer has, and says so", async () => {
    const listDatabases = vi.fn().mockResolvedValue(server);
    const view = form(listDatabases);
    await view.open({ ...tunnelled, databases: ["analytics", "renamed"] });
    // Before any listing, nothing is known to be missing.
    expect(view.databaseChoices.value.every((choice) => !choice.missing)).toBe(
      true,
    );

    await view.loadDatabases();
    expect(
      view.databaseChoices.value.find((choice) => choice.name === "renamed"),
    ).toMatchObject({ chosen: true, missing: true });
    // Visible, so it can be unticked rather than kept in a profile invisibly.
    view.chooseDatabase("renamed", false);
    expect(view.draft.value.databases).toEqual(["analytics"]);
  });

  it("filters the list without changing what is chosen", async () => {
    const view = form(vi.fn().mockResolvedValue(server));
    await view.open({ ...tunnelled, databases: ["analytics"] });
    await view.loadDatabases();
    view.databaseFilter.value = "ZOO";
    expect(view.databaseChoices.value.map((choice) => choice.name)).toEqual([
      "kcell-zoo",
    ]);
    expect(view.draft.value.databases).toEqual(["analytics"]);
  });

  it("reports a failed listing beside the list and still saves the profile", async () => {
    const listDatabases = vi
      .fn()
      .mockRejectedValue("The SSH connection to db.internal timed out.");
    const view = form(listDatabases);
    await view.open(tunnelled);
    await view.loadDatabases();
    expect(view.databasesError.value).toBe(
      "The SSH connection to db.internal timed out.",
    );
    // The form's own error line is for what stops a save; this does not.
    expect(view.formError.value).toBe("");
    expect(view.loadingDatabases.value).toBe(false);
  });

  it.each([
    { host: "elsewhere.internal" },
    { endpointHostname: "database.example.test" },
    { iamEndpointPort: 5433 },
  ])(
    "drops a list that belonged to another server after editing %j",
    async (change) => {
      const view = form(vi.fn().mockResolvedValue(server));
      await view.open({ ...tunnelled, databases: ["analytics"] });
      await view.loadDatabases();
      expect(view.databaseChoices.value.length).toBe(server.length);

      Object.assign(view.draft.value, change);
      await nextTick();
      // The offered list came from a server this draft no longer points at; the
      // choice the user made is theirs and stays.
      expect(view.databaseChoices.value.map((choice) => choice.name)).toEqual([
        "analytics",
      ]);
      expect(view.draft.value.databases).toEqual(["analytics"]);
    },
  );
});

describe("explicit TLS verification modes", () => {
  it("clears an unused CA, explains weaker modes and returns to full verification on enable", async () => {
    const view = form();
    await view.open(undefined, "clickhouse");
    view.draft.value.caCertificatePem = "custom CA";
    view.enableSsl(true);
    view.chooseTlsMode("verify-ca");
    expect(view.draft.value.caCertificatePem).toBe("custom CA");
    expect(view.transportNote.value).toBe(
      "The server certificate is verified, but its hostname is not checked.",
    );
    view.chooseTlsMode("require");
    expect(view.useSsl.value).toBe(true);
    expect(view.draft.value.caCertificatePem).toBeNull();
    expect(view.draft.value.port).toBe(8443);
    expect(view.transportNote.value).toBe(
      "This connection is encrypted, but the server's identity is not verified.",
    );
    view.enableSsl(false);
    view.enableSsl(true);
    expect(view.draft.value.tlsMode).toBe("verify-full");
    expect(view.transportNote.value).toBe("");
  });
});

it("clears client identity and certificate login when TLS is disabled", async () => {
  const view = form();
  await view.open(undefined, "clickhouse");
  Object.assign(view.draft.value, {
    clientCertificatePath: "/tmp/client.crt",
    clientKeyPath: "/tmp/client.key",
    clientCertificateAuth: true,
  });
  view.enableSsl(false);
  expect(view.draft.value.clientCertificatePath).toBe("");
  expect(view.draft.value.clientKeyPath).toBe("");
  expect(view.draft.value.clientCertificateAuth).toBe(false);
});

it("fills both client identity fields with native picker results", async () => {
  const view = form();
  await view.open();
  view.enableSsl(true);
  vi.mocked(api.chooseClientTlsFile)
    .mockResolvedValueOnce("/tmp/client.crt")
    .mockResolvedValueOnce("/tmp/client.key");
  await view.openClientCertificatePicker();
  await view.openClientKeyPicker();
  expect(view.draft.value.clientCertificatePath).toBe("/tmp/client.crt");
  expect(view.draft.value.clientKeyPath).toBe("/tmp/client.key");
});

it("can switch a profile with a saved SSH credential to an agent before validation", async () => {
  const view = form();
  await view.open(tunnelled);
  view.changeSshAuth("agent");
  expect(view.sshPassphraseMode.value).toBe("forget");
  expect(view.validate()).toBe(true);
  view.changeSshAuth("privateKey");
  expect(view.draft.value.ssh?.privateKeyPath).toBe(settings.privateKeyPath);
});

it("returning from agent to the saved key identity does not require its secret again", async () => {
  const view = form();
  await view.open(tunnelled);
  view.changeSshAuth("agent");
  view.draft.value.ssh!.agentSocketPath = "/tmp/agent.sock";
  view.changeSshAuth("privateKey");
  expect(view.sshTargetChanged.value).toBe(false);
  expect(view.validate()).toBe(true);
});

it("imports an edited endpoint without losing its identity, tunnel or password guard", async () => {
  const view = form();
  await view.open({ ...tunnelled, hasPassword: true });
  view.urlExpanded.value = true;
  view.connectionUrl.value = "postgres://me@other.host/app";
  expect(view.applyConnectionUrl()).toBe(true);
  expect(view.urlExpanded.value).toBe(false);
  expect(view.draft.value).toMatchObject({
    id: tunnelled.id,
    ssh: tunnelled.ssh,
    host: "other.host",
  });
  expect(view.sshPassphraseMode.value).toBe("keep");
  expect(view.validate()).toBe(false);
  expect(view.fieldIssues.value).toContainEqual({
    field: "password",
    message: "Enter the password again — the connection target changed",
  });
});

it("keeps an edited SSM route intact when an imported URL cannot meet its TLS requirements", async () => {
  const view = form();
  await view.open({
    ...tunnelled,
    ssh: null,
    ssm: { target: "i-example", region: "", awsProfile: "", pluginPath: "" },
  });
  for (const url of [
    "postgres://me@new.host/app?sslmode=disable",
    "https://new.host/",
  ]) {
    view.connectionUrl.value = url;
    expect(view.applyConnectionUrl()).toBe(false);
    expect(view.urlError.value).toMatch(/SSM route/);
    expect(view.draft.value.host).toBe(tunnelled.host);
    expect(view.draft.value.ssm?.target).toBe("i-example");
  }
});
