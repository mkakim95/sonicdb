import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  PasswordChange,
  SshSettings,
  TlsMode,
} from "./types";

export type PasswordMode = PasswordChange["action"];

/// The port a fresh profile starts on. ClickHouse answers HTTP and HTTPS on
/// different ports, so the transport picks it rather than the user.
export function defaultPort(engine: Engine, tlsMode: TlsMode): number {
  if (engine === "postgresql") return 5432;
  return tlsMode === "disable" ? 8123 : 8443;
}

/// What a connection is called when the user has not named it: `user@host`,
/// the name DataGrip and psql both use for the same thing.
export function derivedConnectionName(draft: ConnectionDraft): string {
  const host = draft.host.trim();
  const username = draft.username.trim();
  if (!host) return "";
  return username ? `${username}@${host}` : host;
}

/// The name a save would carry. A name the user typed is sent exactly as
/// typed — Rust validates it, and trimming here would hide what it refuses.
export function connectionName(draft: ConnectionDraft): string {
  return draft.name.trim() ? draft.name : derivedConnectionName(draft);
}

export function emptyDraft(engine: Engine): ConnectionDraft {
  return {
    id: null,
    name: "",
    engine,
    host: "",
    port: defaultPort(engine, "disable"),
    database: "",
    username: "",
    // Off, like every other client's default: a profile that needs TLS says
    // so with one tick, and the form says in words when a route is plaintext.
    tlsMode: "disable",
    caCertificatePem: null,
    clientCertificatePath: "",
    clientKeyPath: "",
    clientCertificateAuth: false,
    connectTimeoutSeconds: 10,
    queryTimeoutSeconds: 30,
    ssh: null,
    historyEnabled: true,
    readOnly: false,
    // Empty is every database the account can open: a new profile shows the
    // whole server until its owner narrows it.
    databases: [],
    // Empty is the tree's top level, where an unfiled connection sits.
    folder: "",
  };
}

/**
 * The draft the form opens on: an existing profile as it stands, or an empty
 * one on the engine the New menu was asked for — the data source's engine is
 * picked before the dialog opens, the way DataGrip picks a driver. A menu
 * opened on a folder row passes that folder too, so the new data source is
 * already filed into the folder it was asked for.
 */
export function draftFromProfile(
  profile?: ConnectionProfile,
  engine: Engine = "postgresql",
  folder = "",
): ConnectionDraft {
  return profile
    ? {
        id: profile.id,
        name: profile.name,
        engine: profile.engine,
        host: profile.host,
        port: profile.port,
        database: profile.database,
        username: profile.username,
        tlsMode: profile.tlsMode,
        caCertificatePem: profile.caCertificatePem,
        clientCertificatePath: profile.clientCertificatePath ?? "",
        clientKeyPath: profile.clientKeyPath ?? "",
        clientCertificateAuth: profile.clientCertificateAuth ?? false,
        connectTimeoutSeconds: profile.connectTimeoutSeconds,
        queryTimeoutSeconds: profile.queryTimeoutSeconds,
        // A copy, not the profile's own object: the form edits the draft in
        // place, and a shared object would edit the saved profile with it.
        ssh: profile.ssh ? { ...profile.ssh } : null,
        // A profile saved before the switch existed was recording, and the
        // form must not quietly turn that off by sending a missing field.
        historyEnabled: profile.historyEnabled ?? true,
        readOnly: profile.readOnly ?? false,
        // A copy for the same reason the SSH settings are copied: the form
        // edits the draft in place, and a shared array would edit the saved
        // profile with it.
        databases: [...(profile.databases ?? [])],
        // A profile filed before folders existed has none, which is the top
        // level it is already drawn at.
        folder: profile.folder ?? "",
      }
    : { ...emptyDraft(engine), folder };
}

// The store keeps a saved password against the whole route, not only the
// address: `same_target` in Rust compares the SSH settings too, because
// `db:5432` reached through one bastion and through another can be two
// different servers. The form has to draw the same line, or it would offer to
// keep a password the store will refuse to keep.
export function connectionTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  return (
    (
      [
        "engine",
        "host",
        "port",
        "database",
        "username",
        "tlsMode",
        "caCertificatePem",
      ] as const
    ).some((key) => draft[key] !== previous[key]) ||
    draft.clientCertificatePath !== (previous.clientCertificatePath ?? "") ||
    draft.clientKeyPath !== (previous.clientKeyPath ?? "") ||
    draft.clientCertificateAuth !== (previous.clientCertificateAuth ?? false) ||
    connectionSshTargetChanged(draft, previous)
  );
}

/**
 * What the explorer's tree belongs to: the target above, plus which databases
 * the profile shows. A narrowed tree is a different tree and has to be
 * reloaded — but choosing databases says nothing about which credential the
 * connection uses, so this is deliberately not the line a password is decided
 * against.
 */
export function explorerTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  return (
    connectionTargetChanged(draft, previous) ||
    chosenDatabases(draft).join("\u001f") !==
      chosenDatabases(previous).join("\u001f")
  );
}

/** The chosen databases as the backend keeps them: trimmed, unique, sorted. */
export function chosenDatabases(draft: ConnectionDraft): string[] {
  return [...new Set((draft.databases ?? []).map((name) => name.trim()))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export function connectionSshTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  const previousSsh = previous.ssh ?? null;
  const currentSsh = draft.ssh ?? null;
  if (previousSsh === null || currentSsh === null) {
    return previousSsh !== currentSsh;
  }
  return (
    previousSsh.host !== currentSsh.host ||
    previousSsh.port !== currentSsh.port ||
    previousSsh.username !== currentSsh.username ||
    // A key passphrase is not an account password: changing how the login is
    // made changes what the stored secret would be used for.
    previousSsh.auth !== currentSsh.auth ||
    (previousSsh.auth === "privateKey" ? previousSsh.privateKeyPath : "") !==
      (currentSsh.auth === "privateKey" ? currentSsh.privateKeyPath : "") ||
    (previousSsh.auth === "agent"
      ? (previousSsh.agentSocketPath ?? "")
      : "") !==
      (currentSsh.auth === "agent" ? (currentSsh.agentSocketPath ?? "") : "")
  );
}

export function validateConnectionForm(
  draft: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
  original: ConnectionProfile | null,
  // An unstated decision is Keep, as the IPC contract says: saying nothing
  // about a stored secret must not change it.
  sshPassphraseMode: PasswordMode = "keep",
  sshPassphraseValue: string = "",
): string {
  if (!draft.host.trim()) return "Host is required";
  if (
    !Number.isInteger(Number(draft.port)) ||
    Number(draft.port) < 1 ||
    Number(draft.port) > 65535
  )
    return "Port must be between 1 and 65535";
  if (!draft.database.trim()) return "Database is required";
  if (!draft.username.trim()) return "Username is required";
  if (!connectionName(draft)) return "Name is required";
  if (
    !Number.isInteger(Number(draft.connectTimeoutSeconds)) ||
    Number(draft.connectTimeoutSeconds) < 1 ||
    Number(draft.connectTimeoutSeconds) > 120
  )
    return "Connect timeout must be between 1 and 120 seconds";
  if (
    !Number.isInteger(Number(draft.queryTimeoutSeconds)) ||
    Number(draft.queryTimeoutSeconds) < 1 ||
    Number(draft.queryTimeoutSeconds) > 3600
  )
    return "Query timeout must be between 1 and 3600 seconds";

  const certificate = (draft.clientCertificatePath ?? "").trim();
  const key = (draft.clientKeyPath ?? "").trim();
  if (
    draft.clientCertificateAuth &&
    (draft.engine !== "clickhouse" || !certificate || !key)
  )
    return "Certificate login requires a ClickHouse client identity";
  if (certificate || key) {
    if (!certificate || !key)
      return "Choose both the client certificate and its private key";
    if (!certificate.startsWith("/") || !key.startsWith("/"))
      return "Choose the client certificate and key by their full paths";
    if (draft.tlsMode === "disable") return "A client certificate requires TLS";
  }
  if (draft.ssh) {
    if (!draft.ssh.host.trim()) return "SSH host is required";
    if (
      !Number.isInteger(Number(draft.ssh.port)) ||
      Number(draft.ssh.port) < 1 ||
      Number(draft.ssh.port) > 65535
    )
      return "SSH port must be between 1 and 65535";
    if (!draft.ssh.username.trim()) return "SSH username is required";
    if (draft.ssh.auth === "privateKey") {
      if (!draft.ssh.privateKeyPath.trim())
        return "SSH private key path is required";
      // Rust reads the key by its path alone and refuses anything relative,
      // `~` included, so the form refuses it in the same words.
      if (!draft.ssh.privateKeyPath.trim().startsWith("/"))
        return "Choose the SSH private key by its full path";
    } else if (
      // A password login has one secret and no key, so a profile that has
      // neither stored nor typed one cannot connect and must not be saved as
      // though it could.
      draft.ssh.auth === "password" &&
      !original?.hasSshPassphrase &&
      sshPassphraseMode !== "replace"
    ) {
      return "Enter the SSH password";
    }

    if (
      draft.ssh.auth === "agent" &&
      draft.ssh.agentSocketPath?.trim() &&
      !draft.ssh.agentSocketPath.trim().startsWith("/")
    )
      return "Enter the SSH agent socket by its full path";
    if (
      original?.hasSshPassphrase &&
      connectionSshTargetChanged(draft, original) &&
      sshPassphraseMode === "keep"
    ) {
      return "Enter the SSH passphrase again — the tunnel settings changed";
    }
    if (sshPassphraseMode === "replace" && !sshPassphraseValue)
      return "Enter a replacement SSH passphrase";
  } else if (original?.hasSshPassphrase && sshPassphraseMode !== "forget") {
    return "Forget or replace the saved SSH key passphrase before disabling SSH";
  }

  // Only a password that actually exists has to be decided about: the store
  // checks the target exactly when the profile carries a credential.
  if (
    passwordMode === "keep" &&
    original?.hasPassword &&
    connectionTargetChanged(draft, original)
  )
    return "Enter the password again — the connection target changed";
  if (passwordMode === "replace" && !passwordValue)
    return "Enter a replacement password";
  return "";
}

export function connectionPayload(
  draft: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
  // An unstated decision is Keep, as the IPC contract says: saying nothing
  // about a stored secret must not change it.
  sshPassphraseMode: PasswordMode = "keep",
  sshPassphraseValue: string = "",
): {
  draft: ConnectionDraft;
  password: PasswordChange;
  sshPassphrase: PasswordChange;
} {
  const ssh = draft.ssh
    ? ({
        ...draft.ssh,
        port: Number(draft.ssh.port),
        host: draft.ssh.host.trim(),
        username: draft.ssh.username.trim(),
        // Rust refuses a key path a password login would not use, and the form
        // keeps one aside while the other method is selected.
        privateKeyPath:
          draft.ssh.auth === "privateKey"
            ? draft.ssh.privateKeyPath.trim()
            : "",
        agentSocketPath:
          draft.ssh.auth === "agent"
            ? (draft.ssh.agentSocketPath ?? "").trim()
            : "",
      } as SshSettings)
    : null;

  return {
    draft: {
      ...draft,
      name: connectionName(draft),
      databases: chosenDatabases(draft),
      // Trimmed rather than sent as typed: a folder is only a name in the
      // tree, and " mock-server" beside "mock-server" would read as one
      // folder and group as two.
      folder: (draft.folder ?? "").trim(),
      ssh,
      port: Number(draft.port),
      caCertificatePem: draft.caCertificatePem || null,
      clientCertificatePath: (draft.clientCertificatePath ?? "").trim(),
      clientKeyPath: (draft.clientKeyPath ?? "").trim(),
      clientCertificateAuth: draft.clientCertificateAuth ?? false,
      connectTimeoutSeconds: Number(draft.connectTimeoutSeconds),
      queryTimeoutSeconds: Number(draft.queryTimeoutSeconds),
    },
    password:
      passwordMode === "replace"
        ? { action: "replace", value: passwordValue }
        : { action: passwordMode },
    sshPassphrase:
      draft.ssh?.auth === "agent"
        ? { action: "forget" }
        : sshPassphraseMode === "replace"
          ? { action: "replace", value: sshPassphraseValue }
          : { action: sshPassphraseMode },
  };
}
