import { describe, expect, it } from "vitest";
import {
  connectionPayload,
  connectionSshTargetChanged,
  connectionTargetChanged,
  draftFromProfile,
  emptyDraft,
  validateConnectionForm,
} from "../src/connections/form";
import type {
  ConnectionDraft,
  ConnectionProfile,
} from "../src/connections/types";

const original: ConnectionProfile = {
  ...emptyDraft("postgresql"),
  id: "profile-1",
  name: "Warehouse",
  host: "localhost",
  database: "app",
  username: "me",
  hasPassword: true,
};

describe("connection form rules", () => {
  it("copies editable fields without leaking profile metadata into the IPC draft", () => {
    const draft = draftFromProfile(original);
    draft.name = "Renamed";
    expect(original.name).toBe("Warehouse");
    expect(draft).not.toHaveProperty("hasPassword");
    expect(validateConnectionForm(draft, "keep", "", original)).toBe("");
    expect(connectionPayload(draft, "keep", "unused").password).toEqual({
      action: "keep",
    });
    expect(connectionPayload(draft, "forget", "unused").password).toEqual({
      action: "forget",
    });
    expect(connectionPayload(draft, "replace", "new-secret").password).toEqual({
      action: "replace",
      value: "new-secret",
    });
    expect(connectionPayload(draft, "keep", "").sshPassphrase).toEqual({
      action: "keep",
    });
    expect(
      connectionPayload(draft, "replace", "new-secret", "replace", "new-pass")
        .sshPassphrase,
    ).toEqual({
      action: "replace",
      value: "new-pass",
    });
  });

  it("keeps saved SSH passphrase and rejects missing SSH target fields", () => {
    const withPassphrase: ConnectionProfile = {
      ...emptyDraft("postgresql"),
      id: "profile-2",
      name: "Tunnel profile",
      host: "db.internal.test",
      database: "analytics",
      username: "me",
      port: 5432,
      hasPassword: false,
      hasSshPassphrase: true,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    };
    const edited = draftFromProfile(withPassphrase);
    expect(
      validateConnectionForm(edited, "keep", "", withPassphrase, "keep", ""),
    ).toBe("");
    expect(
      validateConnectionForm(edited, "keep", "", withPassphrase, "replace", ""),
    ).toBe("Enter a replacement SSH passphrase");

    edited.ssh = {
      host: "",
      port: 22,
      username: "",
      privateKeyPath: "",
    };
    expect(
      validateConnectionForm(edited, "keep", "", withPassphrase, "forget", ""),
    ).toBe("SSH host is required");
  });

  it("requires passphrase action when SSH settings are disabled or changed", () => {
    const withPassphrase: ConnectionProfile = {
      ...emptyDraft("postgresql"),
      id: "profile-3",
      name: "Tunnel profile",
      host: "db.internal.test",
      database: "analytics",
      username: "me",
      port: 5432,
      hasPassword: false,
      hasSshPassphrase: true,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    };

    const disabled = {
      ...draftFromProfile(withPassphrase),
      ssh: null,
    };
    expect(
      validateConnectionForm(disabled, "keep", "", withPassphrase, "keep", ""),
    ).toBe(
      "Forget or replace the saved SSH key passphrase before disabling SSH",
    );
    expect(
      validateConnectionForm(
        disabled,
        "keep",
        "",
        withPassphrase,
        "forget",
        "",
      ),
    ).toBe("");

    const changed = {
      ...draftFromProfile(withPassphrase),
      ssh: {
        ...withPassphrase.ssh,
        host: "other-bastion.example.com",
      },
    };
    expect(
      validateConnectionForm(changed, "keep", "", withPassphrase, "keep", ""),
    ).toBe(
      "Replace or forget the saved SSH key passphrase after changing SSH settings",
    );
    expect(
      validateConnectionForm(
        changed,
        "keep",
        "",
        withPassphrase,
        "replace",
        "new-ssh",
      ),
    ).toBe("");
  });

  // The draft is edited in place by the form while the profile it came from
  // stays in the list. Sharing the nested SSH object would mutate the profile
  // as the user types, and every "did the route change?" comparison would then
  // compare a value with itself.
  // The IPC contract says an omitted sshPassphrase means Keep: a caller that
  // says nothing changes nothing. A default of forget would delete a stored
  // passphrase by silence.
  it("treats an unstated SSH passphrase decision as keep", () => {
    const withPassphrase: ConnectionProfile = {
      ...original,
      hasSshPassphrase: true,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    };
    const draft = draftFromProfile(withPassphrase);
    expect(connectionPayload(draft, "keep", "").sshPassphrase).toEqual({
      action: "keep",
    });
    expect(validateConnectionForm(draft, "keep", "", withPassphrase)).toBe("");
    // And an unstated decision is still refused where Keep itself would be:
    // the route changed, so the passphrase has to be decided about.
    draft.ssh!.host = "other-bastion.example.com";
    expect(validateConnectionForm(draft, "forget", "", withPassphrase)).toBe(
      "Replace or forget the saved SSH key passphrase after changing SSH settings",
    );
  });

  it("does not share the SSH settings with the profile it was copied from", () => {
    const tunnelled: ConnectionProfile = {
      ...original,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    };
    const draft = draftFromProfile(tunnelled);
    draft.ssh!.host = "other-bastion.example.com";
    expect(tunnelled.ssh!.host).toBe("bastion.example.com");
    expect(connectionSshTargetChanged(draft, tunnelled)).toBe(true);
    expect(connectionTargetChanged(draft, tunnelled)).toBe(true);
  });

  it.each<Partial<ConnectionDraft>>([
    { engine: "clickhouse" },
    { host: "other-host" },
    { port: 5555 },
    { database: "other-db" },
    { username: "other-user" },
    { tlsMode: "disable" },
    { caCertificatePem: "new-cert" },
    {
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    },
  ])(
    "requires an explicit password decision when target changes: %j",
    (change) => {
      const draft = { ...draftFromProfile(original), ...change };
      expect(validateConnectionForm(draft, "keep", "", original)).toMatch(
        /Replace or forget/,
      );
      expect(
        validateConnectionForm(draft, "replace", "new-secret", original),
      ).toBe("");
      expect(validateConnectionForm(draft, "forget", "", original)).toBe("");
    },
  );

  // The database password is stored against the route as well as the target:
  // `same_target` in Rust includes the SSH settings, so a form that let the
  // password be kept across a bastion change would send it to a host the user
  // never authorized for it and be refused by the store.
  it.each<[string, Partial<ConnectionDraft>]>([
    [
      "a different bastion",
      {
        ssh: {
          host: "other-bastion.example.com",
          port: 22,
          username: "tunnel",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
        },
      },
    ],
    [
      "a different bastion port",
      {
        ssh: {
          host: "bastion.example.com",
          port: 2222,
          username: "tunnel",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
        },
      },
    ],
    [
      "a different bastion user",
      {
        ssh: {
          host: "bastion.example.com",
          port: 22,
          username: "other",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
        },
      },
    ],
    [
      "a different key",
      {
        ssh: {
          host: "bastion.example.com",
          port: 22,
          username: "tunnel",
          privateKeyPath: "/Users/me/.ssh/other_key",
        },
      },
    ],
    ["no tunnel at all", { ssh: null }],
  ])(
    "requires an explicit password decision when the route changes to %s",
    (_label, change) => {
      const tunnelled: ConnectionProfile = {
        ...original,
        ssh: {
          host: "bastion.example.com",
          port: 22,
          username: "tunnel",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
        },
      };
      const draft = { ...draftFromProfile(tunnelled), ...change };
      expect(connectionTargetChanged(draft, tunnelled)).toBe(true);
      expect(
        validateConnectionForm(draft, "keep", "", tunnelled, "forget", ""),
      ).toMatch(/Replace or forget/);
      expect(
        validateConnectionForm(
          draft,
          "replace",
          "new-secret",
          tunnelled,
          "forget",
          "",
        ),
      ).toBe("");
    },
  );

  it("keeps the password when only the profile name changes on a tunnelled profile", () => {
    const tunnelled: ConnectionProfile = {
      ...original,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
      },
    };
    const draft = { ...draftFromProfile(tunnelled), name: "Renamed" };
    expect(connectionTargetChanged(draft, tunnelled)).toBe(false);
    expect(
      validateConnectionForm(draft, "keep", "", tunnelled, "keep", ""),
    ).toBe("");
  });

  // The key is read by its path alone, and Rust refuses anything but an
  // absolute one. Catching it in the form keeps a typed `~` from becoming a
  // save-time refusal.
  it.each(["~/.ssh/id_ed25519", ".ssh/id_ed25519", "id_ed25519"])(
    "refuses the relative SSH key path %s",
    (privateKeyPath) => {
      const draft = {
        ...draftFromProfile(original),
        ssh: {
          host: "bastion.example.com",
          port: 22,
          username: "tunnel",
          privateKeyPath,
        },
      };
      expect(
        validateConnectionForm(draft, "forget", "", original, "forget", ""),
      ).toBe("Choose the SSH private key by its full path");
    },
  );

  it.each([
    ["port", 0],
    ["port", 65536],
    ["port", 1.5],
    ["connectTimeoutSeconds", 0],
    ["connectTimeoutSeconds", 121],
    ["queryTimeoutSeconds", 0],
    ["queryTimeoutSeconds", 3601],
  ] as const)("rejects invalid %s=%s", (field, value) => {
    expect(
      validateConnectionForm(
        { ...draftFromProfile(original), [field]: value },
        "forget",
        "",
        original,
      ),
    ).not.toBe("");
  });

  it("accepts timeout limits and does not trim identity or password values", () => {
    const draft = {
      ...draftFromProfile(original),
      name: "  Warehouse  ",
      connectTimeoutSeconds: 120,
      queryTimeoutSeconds: 3600,
      caCertificatePem: "",
    };
    expect(validateConnectionForm(draft, "replace", " secret ", original)).toBe(
      "",
    );
    const payload = connectionPayload(draft, "replace", " secret ");
    expect(payload.draft.name).toBe("  Warehouse  ");
    expect(payload.draft.caCertificatePem).toBeNull();
    expect(payload.password).toEqual({ action: "replace", value: " secret " });
    expect(validateConnectionForm(draft, "replace", "", original)).toBe(
      "Enter a replacement password",
    );
  });
});
