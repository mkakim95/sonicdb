import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import * as api from "../src/connections/api";
import * as history from "../src/queries/history";
import { emptyDraft } from "../src/connections/form";
import { useConnectionForm } from "../src/connections/useConnectionForm";
import type { ConnectionProfile, SshSettings } from "../src/connections/types";

vi.mock("../src/connections/api", () => ({
  chooseSshPrivateKey: vi.fn(),
}));
vi.mock("../src/queries/history", () => ({
  historyApi: { page: vi.fn(), sql: vi.fn(), clear: vi.fn() },
  profileHasHistory: vi.fn(),
}));

const settings: SshSettings = {
  host: "bastion.example.com",
  port: 2222,
  username: "tunnel",
  privateKeyPath: "/Users/me/.ssh/id_ed25519",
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

function form() {
  return useConnectionForm({
    desktop: ref(true),
    busy: ref(false),
    saveProfile: vi.fn(),
    testProfile: vi.fn(),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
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
    expect(view.keepSshPassphrase.value).toBe(true);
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
      privateKeyPath: "/Users/me/.ssh/other_key",
    };

    view.enableSsh(false);
    view.enableSsh(true);
    expect(view.draft.value.ssh).toEqual({
      host: "new-bastion.example.com",
      port: 22,
      username: "operator",
      privateKeyPath: "/Users/me/.ssh/other_key",
    });
  });

  it("starts a new form session without the previous profile's tunnel", async () => {
    const view = form();
    await view.open(tunnelled);
    view.enableSsh(false);

    await view.open();
    expect(view.draft.value.ssh).toBeNull();
    view.enableSsh(true);
    expect(view.draft.value.ssh).toEqual({
      host: "",
      port: 22,
      username: "",
      privateKeyPath: "",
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
    });
    vi.mocked(history.profileHasHistory).mockResolvedValue(true);
    await view.open(tunnelled);
    view.sshPassphraseMode.value = "forget";
    await view.enableHistory(false);

    // Declining leaves the statements where they are.
    await view.save();
    expect(history.historyApi.clear).not.toHaveBeenCalled();

    await view.open(tunnelled);
    view.sshPassphraseMode.value = "forget";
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
    });
    vi.mocked(history.profileHasHistory).mockResolvedValue(true);
    vi.mocked(history.historyApi.clear).mockRejectedValue(
      "Query history is unavailable.",
    );
    await view.open(tunnelled);
    view.sshPassphraseMode.value = "forget";
    await view.enableHistory(false);
    view.clearHistoryOnSave.value = true;
    await view.save();
    expect(view.formError.value).toBe("Query history is unavailable.");
    // The profile itself is saved, so the request must not repeat by default.
    expect(view.clearHistoryOnSave.value).toBe(false);
  });
});
