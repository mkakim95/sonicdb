import type {
  ConnectionDraft,
  ConnectionProfile,
  Engine,
  PasswordChange,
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
      }
    : emptyDraft("postgresql");
}

export function connectionTargetChanged(
  draft: ConnectionDraft,
  previous: ConnectionProfile | null,
): boolean {
  if (!previous) return false;
  return (
    [
      "engine",
      "host",
      "port",
      "database",
      "username",
      "tlsMode",
      "caCertificatePem",
    ] as const
  ).some((key) => draft[key] !== previous[key]);
}

export function validateConnectionForm(
  draft: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
  original: ConnectionProfile | null,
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
  if (passwordMode === "keep" && connectionTargetChanged(draft, original))
    return "Replace or forget the saved password after changing the connection target";
  if (passwordMode === "replace" && !passwordValue)
    return "Enter a replacement password";
  return "";
}

export function connectionPayload(
  draft: ConnectionDraft,
  passwordMode: PasswordMode,
  passwordValue: string,
): { draft: ConnectionDraft; password: PasswordChange } {
  return {
    draft: {
      ...draft,
      port: Number(draft.port),
      caCertificatePem: draft.caCertificatePem || null,
      connectTimeoutSeconds: Number(draft.connectTimeoutSeconds),
      queryTimeoutSeconds: Number(draft.queryTimeoutSeconds),
    },
    password:
      passwordMode === "replace"
        ? { action: "replace", value: passwordValue }
        : { action: passwordMode },
  };
}
