export type Engine = "postgresql" | "clickhouse";
export type TlsMode = "verify-full" | "disable";

export interface ConnectionDraft {
  id: string | null;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  database: string;
  username: string;
  tlsMode: TlsMode;
  caCertificatePem: string | null;
  connectTimeoutSeconds: number;
  queryTimeoutSeconds: number;
}

export interface ConnectionProfile extends ConnectionDraft {
  id: string;
  hasPassword: boolean;
}

export type PasswordChange =
  | { action: "keep" }
  | { action: "replace"; value: string }
  | { action: "forget" };

export interface SaveConnectionResult {
  profile: ConnectionProfile;
  warning: string | null;
}
export interface DeleteConnectionResult {
  warning: string | null;
}
export interface ConnectionTestResult {
  elapsedMs: number;
  message: string;
}
