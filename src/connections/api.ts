import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  ConnectionDraft,
  ConnectionProfile,
  ConnectionTestResult,
  DeleteConnectionResult,
  PasswordChange,
  SaveConnectionResult,
} from "./types";

export const connectionsAvailable = () => isTauri();

function desktopOnly(): never {
  throw new Error("Connections are available in the desktop app.");
}

export function listConnections(): Promise<ConnectionProfile[]> {
  if (!isTauri()) return desktopOnly();
  return invoke("list_connections");
}
export function saveConnection(
  draft: ConnectionDraft,
  password: PasswordChange,
  sshPassphrase?: PasswordChange,
): Promise<SaveConnectionResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("save_connection", { draft, password, sshPassphrase });
}
export function deleteConnection(id: string): Promise<DeleteConnectionResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("delete_connection", { id });
}
export function testConnection(
  draft: ConnectionDraft,
  password: PasswordChange,
  sshPassphrase?: PasswordChange,
): Promise<ConnectionTestResult> {
  if (!isTauri()) return desktopOnly();
  return invoke("test_connection", { draft, password, sshPassphrase });
}
