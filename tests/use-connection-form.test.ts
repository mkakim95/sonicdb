import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import * as api from "../src/connections/api";
import { emptyDraft } from "../src/connections/form";
import { useConnectionForm } from "../src/connections/useConnectionForm";
import type { ConnectionProfile, SshSettings } from "../src/connections/types";

vi.mock("../src/connections/api", () => ({
  chooseSshPrivateKey: vi.fn(),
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
