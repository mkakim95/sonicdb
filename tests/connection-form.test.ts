import { describe, expect, it } from "vitest";
import {
  connectionPayload,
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
      action: "forget",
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
    ).toBe("Forget or replace the saved SSH key passphrase before disabling SSH");
    expect(
      validateConnectionForm(disabled, "keep", "", withPassphrase, "forget", ""),
    ).toBe("");

    const changed = {
      ...draftFromProfile(withPassphrase),
      ssh: {
        ...withPassphrase.ssh,
        host: "other-bastion.example.com",
      },
    };
    expect(
      validateConnectionForm(
        changed,
        "keep",
        "",
        withPassphrase,
        "keep",
        "",
      ),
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

  it.each<Partial<ConnectionDraft>>([
    { engine: "clickhouse" },
    { host: "other-host" },
    { port: 5555 },
    { database: "other-db" },
    { username: "other-user" },
    { tlsMode: "disable" },
    { caCertificatePem: "new-cert" },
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
