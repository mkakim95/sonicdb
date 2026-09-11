import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export interface DiagnosticSnapshot {
  pid: number;
  windowShownMs: number | null;
  editorReadyMs: number | null;
  mainRssBytes: number;
  webviewRssBytes: number | null;
  memoryNote: string;
  tabCount: number;
  diagnosticEnabled: boolean;
  nativeElapsedMs: number;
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
export async function confirmAppClose(): Promise<void> {
  if (isTauri()) await invoke("confirm_app_close");
}
export async function markEditorReady(tabCount: number): Promise<void> {
  if (isTauri()) await invoke("editor_ready", { tabCount });
}
export async function getDiagnostics(
  tabCount: number,
): Promise<DiagnosticSnapshot | null> {
  return isTauri() ? invoke("diagnostics_snapshot", { tabCount }) : null;
}
