import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import type {
  AwsService,
  ConnectionDraft,
  ConnectionProfile,
  ConnectionProfilePayload,
  ConnectionTestResult,
  DeleteConnectionResult,
  PasswordChange,
  SaveConnectionResult,
} from "./types";

export const connectionsAvailable = () => isTauri();

function desktopOnly(): never {
  throw new Error("Connections are available in the desktop app.");
}

function savedProfile(profile: ConnectionProfilePayload): ConnectionProfile {
  if (typeof profile.id !== "string" || !profile.id)
    throw new Error("The saved connection has no identifier.");
  return { ...profile, id: profile.id };
}

function savedResult(
  result: Omit<SaveConnectionResult, "profile"> & {
    profile: ConnectionProfilePayload;
  },
): SaveConnectionResult {
  return { ...result, profile: savedProfile(result.profile) };
}

export function listConnections(): Promise<ConnectionProfile[]> {
  if (!isTauri()) return desktopOnly();
  return invoke("list_connections").then((profiles) =>
    profiles.map(savedProfile),
  );
}
export function saveConnection(
  draft: ConnectionDraft,
  password: PasswordChange,
  sshPassphrase?: PasswordChange,
): Promise<SaveConnectionResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("save_connection", {
    draft,
    password,
    sshPassphrase,
  }).then(savedResult);
}
export function deleteConnection(id: string): Promise<DeleteConnectionResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("delete_connection", { id });
}
/** A copy of a saved profile, its secrets copied in the Keychain. */
export function duplicateConnection(id: string): Promise<SaveConnectionResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("duplicate_connection", {
    id,
  }).then(savedResult);
}
// The private key is named by its path, and only the native panel can report
// one: a web file input hands over a name and bytes, never a location.
export function chooseSshPrivateKey(): Promise<string | null> {
  if (!isTauri()) return desktopOnly();
  return invoke("choose_ssh_private_key");
}
export function chooseClientTlsFile(): Promise<string | null> {
  if (!isTauri()) return desktopOnly();
  return invoke("choose_client_tls_file");
}
export type ConnectionPathKind =
  "kubeconfig" | "kubectl" | "sessionManagerPlugin" | "sshAgentSocket";

export function chooseConnectionPath(
  kind: ConnectionPathKind,
): Promise<string | null> {
  if (!isTauri()) return desktopOnly();
  return invoke("choose_connection_path", { kind });
}
/**
 * The databases a draft's server offers. It connects, so it takes the same
 * secret decisions a test does; the reply is what the explorer's root would
 * list if nothing were chosen.
 */
export function listDatabases(
  draft: ConnectionDraft,
  password: PasswordChange,
  sshPassphrase?: PasswordChange,
): Promise<string[]> {
  if (!isTauri()) return desktopOnly();
  return invoke("list_databases", { draft, password, sshPassphrase });
}
export function cancelConnectionTest(probeId: string) {
  return invoke("cancel_connection_test", { probeId });
}
export function testConnection(
  draft: ConnectionDraft,
  password: PasswordChange,
  sshPassphrase?: PasswordChange,
  probeId?: string,
): Promise<ConnectionTestResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("test_connection", { draft, password, sshPassphrase, probeId });
}

export function listAwsProfiles() {
  if (!isTauri()) return desktopOnly();
  return invoke("list_aws_profiles");
}

export function listKubeContexts(kubeconfig: string, kubectlPath: string) {
  if (!isTauri()) return desktopOnly();
  return invoke("list_kube_contexts", { kubeconfig, kubectlPath });
}

export function readCaCertificateFile() {
  if (!isTauri()) return desktopOnly();
  return invoke("read_ca_certificate_file");
}

export function awsSsoStatus(profile: string) {
  if (!isTauri()) return desktopOnly();
  return invoke("aws_sso_status", { profile });
}

export function signInAwsSso(profile: string) {
  if (!isTauri()) return desktopOnly();
  return invoke("sign_in_aws_sso", { profile });
}

export function discoverAwsDatabases(
  profile: string,
  region: string,
  service: AwsService,
) {
  if (!isTauri()) return desktopOnly();
  return invoke("discover_aws_databases", { profile, region, service });
}

export function discoverSsmNodes(profile: string, region: string) {
  if (!isTauri()) return desktopOnly();
  return invoke("discover_ssm_nodes", { profile, region });
}
