import {
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  type Ref,
} from "vue";
import type { TabSummary } from "../editor/useWorkspace";
import {
  confirmAppClose,
  confirmAppRestart,
  markEditorReady,
  registerCloseGuard,
  registerSqlFileActions,
  registerWorkbenchActions,
} from "./desktop";
import {
  useWorkbenchShortcuts,
  type WorkbenchShortcutActions,
} from "./useWorkbenchShortcuts";

export type { Shortcut } from "./useWorkbenchShortcuts";
export { shortcutOf } from "./useWorkbenchShortcuts";

export type PendingClose =
  | { kind: "tab" | "file"; id: string; title: string }
  | { kind: "app" | "app-files" };

interface LifecycleOptions {
  tabs: Readonly<Ref<TabSummary[]>>;
  activeId: Readonly<Ref<string>>;
  saveError?: Readonly<Ref<string>>;
  fileError?: Readonly<Ref<string>>;
  fileDirty?: (id: string) => boolean;
  saveFile?: (id: string) => Promise<boolean>;
  persistWorkspace?: () => boolean | Promise<boolean>;
  flushWorkspace?: () => void;
  hasUnsavedDrafts?: () => boolean;
  commitCellEdit: () => void;
  dialog: Readonly<Ref<HTMLDialogElement | null>>;
  keepButton: Readonly<Ref<HTMLButtonElement | null>>;
  closeTab: (id: string, discard?: boolean) => void | Promise<void>;
  pendingEdits?: (id: string) => number;
  pendingTransaction?: (id: string) => boolean;
  submitPending?: (id: string) => Promise<boolean>;
  needsProtection?: (id: string) => boolean;
  closeSessions?: () => Promise<void>;
  focusEditor: () => void;
  shortcuts: Omit<WorkbenchShortcutActions, "closeTab" | "closing">;
}

export function useAppLifecycle(options: LifecycleOptions) {
  const { dialog, keepButton } = options;
  const pendingClose = ref<PendingClose | null>(null);
  const platformFailure = shallowRef<{ text: string; tabId?: string } | null>(
    null,
  );
  const closeError = ref("");
  let closeQueue: string[] = [];
  const fileSkipped = new Set<string>();
  let appFilesResolved = false;
  let restarting = false;
  let checkingWorkspace = false;
  const closingApp = ref(false);
  const fileSaving = ref(false);
  const applyingClose = ref(false);
  let draining = false;
  const nativeCloseReady = ref(false);
  let stopClose: (() => void) | undefined;
  let stopWorkbenchActions: (() => void) | undefined;
  let stopFileActions: (() => void) | undefined;
  let alive = true;
  let editorMounted = false;
  let readySent = false;
  async function showCloseDialog(
    value: NonNullable<typeof pendingClose.value>,
  ) {
    if (pendingClose.value) return;
    closeError.value = "";
    pendingClose.value = value;
    await nextTick();
    dialog.value?.showModal();
    keepButton.value?.focus();
  }
  function requestTabsClose(ids: string[]) {
    if (pendingClose.value) return;
    if (ids.includes(options.activeId.value)) options.commitCellEdit();
    closeQueue = [...new Set(ids)];
    void drainCloseQueue();
  }
  function requestTabClose(id: string) {
    requestTabsClose([id]);
  }
  async function drainCloseQueue() {
    if (draining) return;
    draining = true;
    try {
      while (closeQueue.length && !pendingClose.value) {
        const id = closeQueue.shift()!;
        const tab = options.tabs.value.find((item) => item.id === id);
        if (!tab) continue;
        if (!fileSkipped.delete(id) && options.fileDirty?.(id)) {
          await showCloseDialog({ kind: "file", id, title: tab.title });
          return;
        }
        if (options.needsProtection?.(id)) {
          await showCloseDialog({ kind: "tab", id, title: tab.title });
          return;
        }
        if (!(await finishTabClose(id))) {
          closeQueue = [];
          return;
        }
      }
    } finally {
      draining = false;
    }
  }
  async function requestAppClose() {
    options.commitCellEdit();
    // A document edit may still be waiting for its short autosave timer.
    // Flush before deciding whether quitting needs a warning.
    if (checkingWorkspace || closingApp.value || pendingClose.value) return;
    checkingWorkspace = true;
    try {
      await options.persistWorkspace?.();
    } finally {
      checkingWorkspace = false;
    }
    if (
      !appFilesResolved &&
      options.tabs.value.some((tab) => options.fileDirty?.(tab.id))
    ) {
      await showCloseDialog({ kind: "app-files" });
      return;
    }
    if (
      options.saveError?.value ||
      options.tabs.value.some((tab) => options.needsProtection?.(tab.id))
    )
      await showCloseDialog({ kind: "app" });
    else await finishAppClose();
  }
  async function finishAppClose(discardDrafts = false) {
    if (closingApp.value) return;
    closingApp.value = true;
    try {
      await options.closeSessions?.();
      if (
        !discardDrafts &&
        options.persistWorkspace &&
        !(await options.persistWorkspace())
      ) {
        closingApp.value = false;
        await showCloseDialog({ kind: "app" });
        return;
      }
      if (restarting) await confirmAppRestart();
      else await confirmAppClose();
    } catch (error) {
      platformFailure.value = { text: `Could not close the app: ${error}` };
    } finally {
      closingApp.value = false;
    }
  }
  async function finishTabClose(id: string, discard = false): Promise<boolean> {
    try {
      await options.closeTab(id, discard);
      if (platformFailure.value?.tabId === id) platformFailure.value = null;
      return true;
    } catch {
      platformFailure.value = {
        tabId: id,
        text: "Session cleanup failed. The tab remains open; retry closing.",
      };
      return false;
    }
  }
  function keepEditing() {
    restarting = false;
    closeQueue = [];
    fileSkipped.clear();
    appFilesResolved = false;
    dialog.value?.close();
    pendingClose.value = null;
    closeError.value = "";
    options.focusEditor();
  }
  async function requestAppRestart() {
    if (pendingClose.value) return;
    restarting = true;
    await requestAppClose();
  }
  async function discard() {
    if (applyingClose.value) return;
    const pending = pendingClose.value;
    dialog.value?.close();
    pendingClose.value = null;
    if (pending?.kind === "file") {
      fileSkipped.add(pending.id);
      closeQueue.unshift(pending.id);
      void drainCloseQueue();
      return;
    }
    if (pending?.kind === "tab") {
      if (await finishTabClose(pending.id, true)) void drainCloseQueue();
      else closeQueue = [];
      await nextTick();
      options.focusEditor();
    } else if (pending?.kind === "app") await finishAppClose(true);
  }
  async function saveFileAndClose() {
    const pending = pendingClose.value;
    if (pending?.kind !== "file" || fileSaving.value) return;
    fileSaving.value = true;
    try {
      if (!(await options.saveFile?.(pending.id))) {
        closeError.value =
          options.fileError?.value ||
          "The SQL file was not saved. The tab remains open.";
        return;
      }
      if (options.fileDirty?.(pending.id)) {
        closeError.value =
          "The SQL changed during Save. Save the latest text before closing.";
        return;
      }
      dialog.value?.close();
      pendingClose.value = null;
      closeQueue.unshift(pending.id);
      void drainCloseQueue();
    } finally {
      fileSaving.value = false;
    }
  }
  async function saveFilesAndQuit() {
    if (pendingClose.value?.kind !== "app-files" || fileSaving.value) return;
    fileSaving.value = true;
    try {
      for (const tab of options.tabs.value) {
        if (!options.fileDirty?.(tab.id)) continue;
        if (
          !(await options.saveFile?.(tab.id)) ||
          options.fileDirty?.(tab.id)
        ) {
          closeError.value =
            options.fileError?.value ||
            "The SQL file was not saved. Quit was canceled.";
          return;
        }
      }
      dialog.value?.close();
      pendingClose.value = null;
      await requestAppClose();
    } finally {
      fileSaving.value = false;
    }
  }
  async function keepDraftsAndQuit() {
    const pending = pendingClose.value;
    if (
      pending?.kind !== "app-files" ||
      options.tabs.value.some((tab) => tab.privateSession && tab.fileDirty)
    )
      return;
    const saved = await options.persistWorkspace?.();
    if (pendingClose.value !== pending) return;
    if (!saved) {
      closeError.value =
        options.saveError?.value ||
        "SQL drafts could not be saved to the workspace.";
      return;
    }
    appFilesResolved = true;
    dialog.value?.close();
    pendingClose.value = null;
    await requestAppClose();
  }
  async function submitAndClose() {
    const pending = pendingClose.value;
    if (!pending || applyingClose.value) return;
    const ids =
      pending.kind === "tab"
        ? [pending.id]
        : options.tabs.value.map((tab) => tab.id);
    if (
      ids.some(
        (id) =>
          (options.pendingEdits?.(id) ?? 0) > 0 &&
          options.pendingTransaction?.(id),
      )
    ) {
      closeError.value =
        "Commit or roll back the open transaction before submitting changes and closing.";
      return;
    }
    applyingClose.value = true;
    closeError.value = "";
    try {
      for (const id of ids) {
        if (!(options.pendingEdits?.(id) ?? 0)) continue;
        const submitted = await options.submitPending?.(id);
        if (pendingClose.value !== pending) return;
        if (!submitted) {
          closeError.value =
            "The changes could not be submitted. Keep editing to see the server's reason.";
          return;
        }
      }
    } finally {
      applyingClose.value = false;
    }
    dialog.value?.close();
    pendingClose.value = null;
    if (pending.kind === "tab") {
      if (await finishTabClose(pending.id)) void drainCloseQueue();
      else closeQueue = [];
    } else await finishAppClose();
  }
  const { runFileAction, runNativeCommand } = useWorkbenchShortcuts({
    ...options.shortcuts,
    closeTab: () => requestTabClose(options.activeId.value),
    closing: () => closingApp.value || pendingClose.value !== null,
  });

  function beforeUnload(event: BeforeUnloadEvent) {
    options.flushWorkspace?.();
    if (
      options.saveError?.value ||
      options.hasUnsavedDrafts?.() ||
      (!appFilesResolved &&
        options.tabs.value.some((tab) => options.fileDirty?.(tab.id))) ||
      options.tabs.value.some((tab) => options.needsProtection?.(tab.id))
    ) {
      event.preventDefault();
      event.returnValue = "";
    }
  }
  function editorReady() {
    editorMounted = true;
    void sendReady();
  }
  async function sendReady() {
    if (!editorMounted || !nativeCloseReady.value || readySent) return;
    readySent = true;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    if (!alive) return;
    try {
      await markEditorReady(options.tabs.value.length);
    } catch (error) {
      platformFailure.value = {
        text: `Startup diagnostics unavailable: ${error}`,
      };
    }
  }
  onMounted(async () => {
    window.addEventListener("beforeunload", beforeUnload);
    try {
      const stop = await registerCloseGuard(() => {
        void requestAppClose();
      });
      if (!alive) {
        stop();
        return;
      }
      stopClose = stop;
      const stopFiles = await registerSqlFileActions(runFileAction);
      if (!alive) {
        stopFiles();
        return;
      }
      stopFileActions = stopFiles;
      const stopWorkbench = await registerWorkbenchActions(runNativeCommand);
      if (!alive) {
        stopWorkbench();
        return;
      }
      stopWorkbenchActions = stopWorkbench;
      nativeCloseReady.value = true;
      void sendReady();
    } catch (error) {
      platformFailure.value = {
        text: `Close protection could not be initialized: ${error}`,
      };
    }
  });
  onBeforeUnmount(() => {
    alive = false;
    stopClose?.();
    stopWorkbenchActions?.();
    stopFileActions?.();
    window.removeEventListener("beforeunload", beforeUnload);
  });

  return {
    pendingClose,
    platformFailure,
    closeError,
    requestTabClose,
    requestTabsClose,
    keepEditing,
    discard,
    submitAndClose,
    saveFileAndClose,
    saveFilesAndQuit,
    keepDraftsAndQuit,
    fileSaving,
    applyingClose,
    closingApp,
    editorReady,
    requestAppRestart,
  };
}
