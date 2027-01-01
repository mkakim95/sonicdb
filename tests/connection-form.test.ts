import { describe, expect, it } from "vitest";
import { applyAwsDatabase } from "../src/connections/aws";
import {
  connectionPayload,
  connectionFieldIssue,
  connectionSshTargetChanged,
  connectionTargetChanged,
  explorerTargetChanged,
  defaultPort,
  derivedConnectionName,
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
  it.each(["redshiftProvisioned", "redshiftServerless"] as const)(
    "gives a new %s profile a 60-second connect timeout",
    (preset) => {
      expect(
        connectionPayload(emptyDraft(preset), "forget", "").draft,
      ).toMatchObject({ connectTimeoutSeconds: 60, queryTimeoutSeconds: 30 });
    },
  );

  it("preserves a saved Redshift profile's connect timeout", () => {
    const profile = {
      ...original,
      engine: "redshift" as const,
      connectTimeoutSeconds: 18,
    };
    expect(
      connectionPayload(draftFromProfile(profile), "keep", "").draft,
    ).toMatchObject({ connectTimeoutSeconds: 18 });
  });

  it("keeps read-only when editing a production profile and sends it on save", () => {
    const profile = { ...original, readOnly: true };
    const draft = draftFromProfile(profile);
    expect(draft.readOnly).toBe(true);
    expect(connectionPayload(draft, "keep", "").draft.readOnly).toBe(true);
    expect(emptyDraft("postgresql").readOnly).toBe(false);
  });
  it("keeps the route address separate from the IAM endpoint when editing", () => {
    const profile = {
      ...original,
      ...emptyDraft("auroraPostgres"),
      id: original.id,
      host: "localhost",
      port: 15432,
      endpointHostname: "warehouse.cluster-abc.us-east-1.rds.amazonaws.com",
      iamEndpointPort: 5432,
      database: "analytics",
      username: "analyst",
      hasPassword: false,
    };
    profile.aws!.auth = "iam";
    const draft = draftFromProfile(profile);
    expect(validateConnectionForm(draft, "forget", "", profile)).toBe("");
    expect(connectionPayload(draft, "forget", "").draft).toMatchObject({
      host: "localhost",
      port: 15432,
      endpointHostname: "warehouse.cluster-abc.us-east-1.rds.amazonaws.com",
      iamEndpointPort: 5432,
    });
    expect(connectionTargetChanged(draft, profile)).toBe(false);
    expect(
      connectionTargetChanged({ ...draft, iamEndpointPort: 5433 }, profile),
    ).toBe(true);
    expect(
      connectionFieldIssue(
        { ...draft, endpointHostname: "db.example.test:5432" },
        "forget",
        "",
        profile,
      )?.field,
    ).toBe("endpointHostname");
    expect(
      connectionFieldIssue(
        { ...draft, iamEndpointPort: Number.NaN },
        "forget",
        "",
        profile,
      )?.field,
    ).toBe("iamEndpointPort");
  });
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
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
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
      auth: "privateKey",
      privateKeyPath: "",
      agentSocketPath: "",
    };
    expect(
      validateConnectionForm(edited, "keep", "", withPassphrase, "forget", ""),
    ).toBe("SSH host is required");
  });

  it("requires passphrase action when SSH settings are disabled or changed", () => {
    const tunnel = {
      host: "bastion.example.com",
      port: 22,
      username: "tunnel",
      auth: "privateKey" as const,
      privateKeyPath: "/Users/me/.ssh/id_ed25519",
      agentSocketPath: "",
    };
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
      ssh: tunnel,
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
        ...tunnel,
        host: "other-bastion.example.com",
      },
    };
    expect(
      validateConnectionForm(changed, "keep", "", withPassphrase, "keep", ""),
    ).toBe("Enter the SSH passphrase again — the tunnel settings changed");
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
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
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
      "Enter the SSH passphrase again — the tunnel settings changed",
    );
  });

  it("does not share the SSH settings with the profile it was copied from", () => {
    const tunnelled: ConnectionProfile = {
      ...original,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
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
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
      },
    },
  ])(
    "requires an explicit password decision when target changes: %j",
    (change) => {
      const draft = { ...draftFromProfile(original), ...change };
      expect(validateConnectionForm(draft, "keep", "", original)).toMatch(
        /Enter the password again/,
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
          auth: "privateKey",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
          agentSocketPath: "",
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
          auth: "privateKey",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
          agentSocketPath: "",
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
          auth: "privateKey",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
          agentSocketPath: "",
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
          auth: "privateKey",
          privateKeyPath: "/Users/me/.ssh/other_key",
          agentSocketPath: "",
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
          auth: "privateKey",
          privateKeyPath: "/Users/me/.ssh/id_ed25519",
          agentSocketPath: "",
        },
      };
      const draft = { ...draftFromProfile(tunnelled), ...change };
      expect(connectionTargetChanged(draft, tunnelled)).toBe(true);
      expect(
        validateConnectionForm(draft, "keep", "", tunnelled, "forget", ""),
      ).toMatch(/Enter the password again/);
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
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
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
          auth: "privateKey" as const,
          privateKeyPath,
          agentSocketPath: "",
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

  it("names an unnamed connection after the route, and sends a typed name as typed", () => {
    const draft = { ...draftFromProfile(original), name: "   " };
    expect(derivedConnectionName(draft)).toBe("me@localhost");
    expect(validateConnectionForm(draft, "forget", "", original)).toBe("");
    expect(connectionPayload(draft, "forget", "").draft.name).toBe(
      "me@localhost",
    );
    // Without a username there is still a host to name it after.
    const anonymous = { ...draft, username: "" };
    expect(derivedConnectionName(anonymous)).toBe("localhost");
    // And a host is what the form asks for first, before it can name anything.
    expect(
      validateConnectionForm({ ...draft, host: "  " }, "forget", "", original),
    ).toBe("Host is required");
  });

  // The key path is the only field of the two methods that is not shared, and
  // Rust refuses one a password login would not use.
  it("validates an SSH login by the method it was configured with", () => {
    const withPassword: ConnectionProfile = {
      ...emptyDraft("postgresql"),
      id: "profile-pw",
      name: "Through a bastion",
      host: "db.internal.test",
      database: "app",
      username: "me",
      hasPassword: false,
      hasSshPassphrase: true,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "root",
        auth: "password",
        privateKeyPath: "",
        agentSocketPath: "",
      },
    };
    const draft = draftFromProfile(withPassword);
    // No key is asked for, and the saved password is enough to save with.
    expect(validateConnectionForm(draft, "forget", "", withPassword)).toBe("");
    expect(
      connectionPayload(draft, "forget", "").draft.ssh?.privateKeyPath,
    ).toBe("");

    // A profile with neither a stored nor a typed password cannot connect.
    const fresh = { ...draft, id: null };
    expect(
      validateConnectionForm(fresh, "forget", "", null, "forget", ""),
    ).toBe("Enter the SSH password");
    expect(
      validateConnectionForm(fresh, "forget", "", null, "replace", "hunter2"),
    ).toBe("");

    // A key path that survived a switch is dropped rather than sent.
    const stale = {
      ...draft,
      ssh: { ...draft.ssh!, privateKeyPath: "/Users/me/.ssh/id_ed25519" },
    };
    expect(
      connectionPayload(stale, "forget", "").draft.ssh?.privateKeyPath,
    ).toBe("");
  });

  // The store binds the SSH secret to the settings it was entered for, and a
  // passphrase must never be offered to a server as an account password.
  it("treats a change of SSH method as a change of route", () => {
    const withKey: ConnectionProfile = {
      ...emptyDraft("postgresql"),
      id: "profile-key",
      name: "Through a bastion",
      host: "db.internal.test",
      database: "app",
      username: "me",
      hasPassword: true,
      hasSshPassphrase: true,
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        auth: "privateKey",
        privateKeyPath: "/Users/me/.ssh/id_ed25519",
        agentSocketPath: "",
      },
    };
    const switched = {
      ...draftFromProfile(withKey),
      ssh: {
        host: "bastion.example.com",
        port: 22,
        username: "tunnel",
        auth: "password" as const,
        privateKeyPath: "",
        agentSocketPath: "",
      },
    };
    expect(connectionSshTargetChanged(switched, withKey)).toBe(true);
    expect(connectionTargetChanged(switched, withKey)).toBe(true);
    expect(
      validateConnectionForm(switched, "keep", "", withKey, "keep", ""),
    ).toBe("Enter the SSH passphrase again — the tunnel settings changed");
  });

  it("sends the chosen databases trimmed, unique and sorted", () => {
    const draft = draftFromProfile(original);
    draft.databases = [" kcell-zoo ", "analytics", "kcell-zoo", "  "];
    expect(connectionPayload(draft, "keep", "").draft.databases).toEqual([
      "analytics",
      "kcell-zoo",
    ]);
    // A profile saved before the picker existed has no field at all, and that
    // means every database rather than none.
    const legacy = draftFromProfile({
      ...original,
      databases: undefined as unknown as string[],
    });
    expect(legacy.databases).toEqual([]);
    expect(connectionPayload(legacy, "keep", "").draft.databases).toEqual([]);
  });

  it("separates the tree a choice of databases belongs to from the password's target", () => {
    const narrowed = draftFromProfile(original);
    narrowed.databases = ["analytics"];
    // The explorer must reload: it is showing databases this profile no
    // longer asks for.
    expect(explorerTargetChanged(narrowed, original)).toBe(true);
    // The credential is untouched, so the form must not ask for it again.
    expect(connectionTargetChanged(narrowed, original)).toBe(false);
    expect(validateConnectionForm(narrowed, "keep", "", original)).toBe("");

    // The same choice written another way is the same tree.
    const reordered = draftFromProfile({ ...original, databases: ["b", "a"] });
    expect(
      explorerTargetChanged(reordered, { ...original, databases: ["a", "b"] }),
    ).toBe(false);
    // And a moved target still reloads it, chosen databases or not.
    const elsewhere = draftFromProfile(original);
    elsewhere.host = "elsewhere";
    expect(explorerTargetChanged(elsewhere, original)).toBe(true);
  });

  it("starts new profiles with verified TLS on the engine port", () => {
    expect(emptyDraft("postgresql")).toMatchObject({
      tlsMode: "verify-full",
      port: 5432,
    });
    expect(emptyDraft("clickhouse")).toMatchObject({
      tlsMode: "verify-full",
      port: 8443,
    });
    expect(defaultPort("clickhouse", "verify-full")).toBe(8443);
    expect(defaultPort("postgresql", "verify-full")).toBe(5432);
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

it("uses HTTPS ports for every encrypted ClickHouse mode", () => {
  expect(defaultPort("clickhouse", "verify-ca")).toBe(8443);
  expect(defaultPort("clickhouse", "require")).toBe(8443);
});

it("validates paired client identity paths and includes them in the connection target", () => {
  const draft = emptyDraft("postgresql");
  Object.assign(draft, {
    host: "db.test",
    database: "app",
    username: "app",
    tlsMode: "verify-full",
    clientCertificatePath: "/tmp/client.crt",
  });
  expect(validateConnectionForm(draft, "forget", "", null)).toBe(
    "Choose both the client certificate and its private key",
  );
  draft.clientKeyPath = "/tmp/client.key";
  expect(validateConnectionForm(draft, "forget", "", null)).toBe("");
  expect(
    connectionTargetChanged(draft, {
      ...draft,
      id: "profile",
      hasPassword: false,
      clientKeyPath: "/tmp/other.key",
    }),
  ).toBe(true);
  draft.clientKeyPath = "relative.key";
  expect(validateConnectionForm(draft, "forget", "", null)).toBe(
    "Choose the client certificate and key by their full paths",
  );
});

describe("AWS credentials and discovery", () => {
  it("keeps only the secret reference and allows the secret to supply the username", () => {
    const draft = {
      ...emptyDraft("rdsPostgres"),
      host: "orders.abc.us-east-1.rds.amazonaws.com",
      database: "orders",
    };
    draft.aws = {
      ...draft.aws!,
      auth: "secretsManager",
      secretId: "  production/orders  ",
    };
    expect(connectionFieldIssue(draft, "forget", "", null)).toBeNull();
    const payload = connectionPayload(draft, "replace", "local-password");
    expect(payload.password).toEqual({ action: "forget" });
    expect(payload.draft.aws?.secretId).toBe("production/orders");
    draft.aws.secretId = "";
    expect(connectionFieldIssue(draft, "forget", "", null)?.field).toBe(
      "awsSecret",
    );
  });

  it.each([
    ["external", null],
    [
      "Kubernetes",
      {
        context: "staging",
        namespace: "data",
        target: "svc/proxy",
        kubeconfig: "",
        kubectlPath: "",
      },
    ],
  ])(
    "preserves the %s forward when selecting a database endpoint",
    (_route, kube) => {
      const draft = {
        kube,
        ...emptyDraft("auroraPostgres"),
        host: "localhost",
        port: 15432,
        endpointHostname: "previous.example",
      };
      applyAwsDatabase(draft, {
        identifier: "orders",
        host: "orders.cluster-ro-abc.us-east-1.rds.amazonaws.com",
        port: 5432,
        role: "Reader",
        region: "us-east-1",
      });
      expect(draft).toMatchObject({
        host: "localhost",
        port: 15432,
        endpointHostname: "orders.cluster-ro-abc.us-east-1.rds.amazonaws.com",
        iamEndpointPort: 5432,
        readOnly: true,
        aws: { region: "us-east-1" },
      });
    },
  );
});
