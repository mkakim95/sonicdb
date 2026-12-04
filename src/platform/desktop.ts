import type { Shortcut } from "./useWorkbenchShortcuts";
import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export interface HelperProcess {
  pid: number;
  name: string;
  rssBytes: number;
  footprintBytes: number;
}

export interface DiagnosticSnapshot {
  pid: number;
  windowShownMs: number | null;
  editorReadyMs: number | null;
  mainRssBytes: number;
  mainFootprintBytes: number | null;
  helperRssBytes: number | null;
  helperFootprintBytes: number | null;
  helperProcesses: HelperProcess[] | null;
  memoryNote: string;
  tabCount: number;
  diagnosticEnabled: boolean;
  nativeElapsedMs: number;
}

// Null is unavailable, never zero, so a missing part makes the total unknown.
export function totalAttributedBytes(
  main: number | null,
  helpers: number | null,
): number | null {
  return main === null || helpers === null ? null : main + helpers;
}

export async function registerCloseGuard(
  requestClose: () => void,
): Promise<() => void> {
  if (!isTauri()) return () => {};
  const stopWindow = await getCurrentWindow().onCloseRequested((event) => {
    event.preventDefault();
    requestClose();
  });
  try {
    const stopQuit = await listen("request-app-close", requestClose);
    return () => {
      stopWindow();
      stopQuit();
    };
  } catch (error) {
    stopWindow();
    throw error;
  }
}

export type SqlFileAction = "open" | "save" | "saveAs";
export async function registerSqlFileActions(
  action: (value: SqlFileAction) => void,
): Promise<() => void> {
  if (!isTauri()) return () => {};
  return listen<SqlFileAction>("sql-file-action", (event) =>
    action(event.payload),
  );
}
export async function registerWorkbenchActions(
  action: (command: Shortcut) => void,
) {
  if (!isTauri()) return () => {};
  return listen<Shortcut>("workbench-action", (event) => action(event.payload));
}
async function updateNativeTitle(title: string) {
  try {
    await getCurrentWindow().setTitle(title);
  } catch {
    // Window metadata can be unavailable while the native bridge initializes.
    // Keep the document title and allow the workbench to start.
  }
}
export function setWorkbenchTitle(title: string) {
  document.title = title;
  if (isTauri()) void updateNativeTitle(title);
}
export async function confirmAppClose(): Promise<void> {
  if (isTauri()) await invoke("confirm_app_close");
}
export async function confirmAppRestart(): Promise<void> {
  if (isTauri()) await invoke("confirm_app_restart");
}
export async function markEditorReady(tabCount: number): Promise<void> {
  if (isTauri()) await invoke("editor_ready", { tabCount });
}
export async function getDiagnostics(
  tabCount: number,
): Promise<DiagnosticSnapshot | null> {
  return isTauri() ? invoke("diagnostics_snapshot", { tabCount }) : null;
}
