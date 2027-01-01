export type Engine = "postgresql" | "clickhouse" | "redshift";
export type AwsService =
  | "rdsPostgres"
  | "auroraPostgres"
  | "redshiftProvisioned"
  | "redshiftServerless";
export type ConnectionPreset = Exclude<Engine, "redshift"> | AwsService;
export type AwsAuthMode = "password" | "iam" | "secretsManager";
export type AwsCaBundle = "none" | "awsRds" | "awsRedshift";

export interface AwsSettings {
  service: AwsService;
  auth: AwsAuthMode;
  region: string;
  profile: string;
  clusterIdentifier: string;
  workgroupName: string;
  autoCreateUser: boolean;
  dbGroups: string;
  secretId?: string | null;
}
export interface SsmSettings {
  target: string;
  region: string;
  awsProfile: string;
  pluginPath: string;
}
/**
 * A `kubectl port-forward` route. The draft's port is the remote port; its
 * host names the server for TLS and display.
 */
export interface KubeSettings {
  /** Empty uses the kubeconfig's current context. */
  context: string;
  /** Empty uses the context's namespace, or `default`. */
  namespace: string;
  /** `svc/name`, `pod/name`, `deployment/name`, or a label selector. */
  target: string;
  /** Empty uses `KUBECONFIG` or `~/.kube/config`. */
  kubeconfig: string;
  /** Empty searches the usual install locations. */
  kubectlPath: string;
}
export interface KubeContextSummary {
  name: string;
  namespace: string | null;
  cluster: string | null;
  current: boolean;
}
export interface AwsProfileSummary {
  name: string;
  region: string | null;
  isSso: boolean;
  hasRoleArn: boolean;
  ssoSession: string | null;
}
export type TlsMode = "verify-full" | "verify-ca" | "require" | "disable";

export type SshAuth = "privateKey" | "password" | "agent";

export interface SshSettings {
  host: string;
  port: number;
  username: string;
  /** Absent in profiles saved before password logins existed, which use keys. */
  auth: SshAuth;
  /** Empty for a password login; Rust refuses a path it would not use. */
  privateKeyPath: string;
  /** Empty uses SSH_AUTH_SOCK. */
  agentSocketPath: string;
}

export interface ConnectionDraft {
  id: string | null;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  /** PostgreSQL-wire TLS and AWS IAM hostname, defaulting to host. */
  endpointHostname?: string | null;
  /** RDS or Aurora IAM port, defaulting to port. */
  iamEndpointPort?: number | null;
  database: string;
  username: string;
  tlsMode: TlsMode;
  caCertificatePem: string | null;
  awsCaBundle?: AwsCaBundle | null;
  aws?: AwsSettings | null;
  ssm?: SsmSettings | null;
  kube?: KubeSettings | null;
  redshiftDataApi?: boolean | null;
  /** Identity files are read on connect and are never copied into a profile. */
  clientCertificatePath: string;
  clientKeyPath: string;
  /** ClickHouse certificate login, distinct from a transport identity. */
  clientCertificateAuth: boolean;
  connectTimeoutSeconds: number;
  queryTimeoutSeconds: number;
  ssh: SshSettings | null;
  /** Absent in profiles saved before M2.3, which recorded history. */
  historyEnabled: boolean;
  privateSession?: boolean | null;
  /** Protect this profile from SQL writes and table edits. */
  readOnly: boolean;
  /**
   * The databases the explorer shows, empty for every one the account can
   * open. Absent in profiles saved before the picker existed, which is the
   * same thing: the whole server.
   */
  databases: string[];
  /**
   * The sidebar folder this connection is filed under, empty for the tree's
   * top level. Absent in profiles saved before folders existed, which is the
   * top level they were already drawn at.
   */
  folder: string;
}

/** Rust flattens a draft, whose identifier may still be null on the wire. */
export interface ConnectionProfilePayload extends ConnectionDraft {
  /** Non-secret identity of the full database route, computed by Rust. */
  targetKey?: string;
  hasPassword: boolean;
  hasSshPassphrase?: boolean;
}

/** The desktop boundary validates the identifier before exposing a saved profile. */
export interface ConnectionProfile extends ConnectionProfilePayload {
  id: string;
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
