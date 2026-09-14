import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  PasswordChange,
  SshSettings,
} from "./types";

export type PasswordMode = PasswordChange["action"];

export function emptyDraft(engine: Engine): ConnectionDraft {
  return {
    id: null,
    name: "",
    engine,
    host: "",
    port: engine === "postgresql" ? 5432 : 8443,
    database: "",
    username: "",
    tlsMode: "verify-full",
    caCertificatePem: null,
    connectTimeoutSeconds: 10,
    queryTimeoutSeconds: 30,
    ssh: null,
    historyEnabled: true,
  };
}

export function draftFromProfile(profile?: ConnectionProfile): ConnectionDraft {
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
        connectTimeoutSeconds: profile.connectTimeoutSeconds,
        queryTimeoutSeconds: profile.queryTimeoutSeconds,
        // A copy, not the profile's own object: the form edits the draft in
        // place, and a shared object would edit the saved profile with it.
        ssh: profile.ssh ? { ...profile.ssh } : null,
        // A profile saved before the switch existed was recording, and the
        // form must not quietly turn that off by sending a missing field.
        historyEnabled: profile.historyEnabled ?? true,
      }
    : emptyDraft("postgresql");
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
    connectionSshTargetChanged(draft, previous)
  );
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
    previousSsh.privateKeyPath !== currentSsh.privateKeyPath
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
  if (!draft.name.trim()) return "Name is required";
  if (!draft.host.trim()) return "Host is required";
  if (
    !Number.isInteger(Number(draft.port)) ||
    Number(draft.port) < 1 ||
    Number(draft.port) > 65535
  )
    return "Port must be between 1 and 65535";
  if (!draft.database.trim()) return "Database is required";
  if (!draft.username.trim()) return "Username is required";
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

  if (draft.ssh) {
    if (!draft.ssh.host.trim()) return "SSH host is required";
    if (
      !Number.isInteger(Number(draft.ssh.port)) ||
      Number(draft.ssh.port) < 1 ||
      Number(draft.ssh.port) > 65535
    )
      return "SSH port must be between 1 and 65535";
    if (!draft.ssh.username.trim()) return "SSH username is required";
    if (!draft.ssh.privateKeyPath.trim())
      return "SSH private key path is required";
    // Rust reads the key by its path alone and refuses anything relative,
    // `~` included, so the form refuses it in the same words.
    if (!draft.ssh.privateKeyPath.trim().startsWith("/"))
      return "Choose the SSH private key by its full path";

    if (
      original?.hasSshPassphrase &&
      connectionSshTargetChanged(draft, original) &&
      sshPassphraseMode === "keep"
    ) {
      return "Replace or forget the saved SSH key passphrase after changing SSH settings";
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
    return "Replace or forget the saved password after changing the connection target";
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
        privateKeyPath: draft.ssh.privateKeyPath.trim(),
      } as SshSettings)
    : null;

  return {
    draft: {
      ...draft,
      ssh,
      port: Number(draft.port),
      caCertificatePem: draft.caCertificatePem || null,
      connectTimeoutSeconds: Number(draft.connectTimeoutSeconds),
      queryTimeoutSeconds: Number(draft.queryTimeoutSeconds),
    },
    password:
      passwordMode === "replace"
        ? { action: "replace", value: passwordValue }
        : { action: passwordMode },
    sshPassphrase:
      sshPassphraseMode === "replace"
        ? { action: "replace", value: sshPassphraseValue }
        : { action: sshPassphraseMode },
  };
}
