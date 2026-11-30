import { nextTick, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import type { TabSummary } from "../editor/useWorkspace";
import {
  confirmAppClose,
  confirmAppRestart,
  markEditorReady,
  registerCloseGuard,
  registerSqlFileActions,
  type SqlFileAction,
} from "./desktop";

interface LifecycleOptions {
  tabs: Readonly<Ref<TabSummary[]>>;
  activeId: Readonly<Ref<string>>;
  saveError?: Readonly<Ref<string>>;
  fileError?: Readonly<Ref<string>>;
  fileDirty?: (id: string) => boolean;
  saveFile?: (id: string) => Promise<boolean>;
  persistWorkspace?: () => boolean;
  dialog: Readonly<Ref<HTMLDialogElement | null>>;
  keepButton: Readonly<Ref<HTMLButtonElement | null>>;
  addTab: () => void;
  restoreTab?: () => void;
  closeTab: (id: string, discard?: boolean) => void | Promise<void>;
  /** Submit the tab in front, for ⌘/Ctrl+Enter. The caller decides whether
   *  the statement may run at all; the shortcut only asks. */
  runQuery?: (fullDocument: boolean) => void;
  submitEdits?: (target: HTMLElement | null) => boolean;
  pendingEdits?: (id: string) => number;
  pendingTransaction?: (id: string) => boolean;
  submitPending?: (id: string) => Promise<boolean>;
  needsProtection?: (id: string) => boolean;
  needsTabProtection?: (id: string) => boolean;
  closeSessions?: () => Promise<void>;
  focusEditor: () => void;
  /** ⌘O: find a table in every database open in the tree. */
  goToTable?: () => void;
  /** ⌘E: the tabs most recently in front. */
  recentTabs?: () => void;
  commandPalette?: () => void;
  /** ⌘. or ⌘F2: cancel what the tab in front is running. */
  cancelQuery?: () => void;
  /** ⌥⌘L: format the selection, or the whole statement text. */
  formatSql?: () => void;
  /**
   * ⌘F inside the results: find in the grid. Returns false when there is no
   * grid to search, and the key keeps its usual meaning.
   */
  findInResults?: (target: HTMLElement | null) => boolean;
  openSqlFile?: () => void;
  saveSqlFile?: () => void;
  saveSqlFileAs?: () => void;
}

/**
 * The shortcut a key event asks for. Letters are read by their position on
 * the keyboard rather than the character they type, so ⌘T is ⌘T in a Russian
 * layout too, and ⌥ does not turn ⌥⌘L into ⌘¬.
 */
export type Shortcut =
  | "newTab"
  | "closeTab"
  | "restoreTab"
  | "run"
  | "runAll"
  | "goToTable"
  | "recentTabs"
  | "palette"
  | "cancel"
  | "format"
  | "find"
  | "openSqlFile"
  | "saveSqlFile"
  | "saveSqlFileAs";
export function shortcutOf(
  event: Pick<
    KeyboardEvent,
    "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
  >,
  mac: boolean,
): Shortcut | null {
  if (!(mac ? event.metaKey : event.ctrlKey)) return null;
  const code = event.code || "";
  const key = event.key.toLowerCase();
  const is = (letter: string) =>
    code === `Key${letter.toUpperCase()}` || (!code && key === letter);
  if (event.altKey) return is("l") && !event.shiftKey ? "format" : null;
  if (code === "Enter" || code === "NumpadEnter" || key === "enter")
    return event.shiftKey ? "runAll" : "run";
  if (event.shiftKey) {
    if (is("p")) return "palette";
    if (is("t")) return "restoreTab";
    if (is("o")) return "openSqlFile";
    if (is("s")) return "saveSqlFileAs";
    return null;
  }
  if (is("k")) return "palette";
  if (is("t")) return "newTab";
  if (is("w")) return "closeTab";
  if (is("o")) return "goToTable";
  if (is("s")) return "saveSqlFile";
  if (is("e")) return "recentTabs";
  if (is("f")) return "find";
  if (code === "Period" || code === "F2" || key === "f2") return "cancel";
  return null;
}

export function useAppLifecycle(options: LifecycleOptions) {
  const { dialog, keepButton } = options;
  const pendingClose = ref<
    | { kind: "tab" | "file"; id: string; title: string }
    | { kind: "app" | "app-files" }
    | null
  >(null);
  const platformError = ref("");
  const closeError = ref("");
  let closeQueue: string[] = [];
  const fileSkipped = new Set<string>();
  let appFilesResolved = false;
  let restarting = false;
  const fileSaving = ref(false);
  let draining = false;
  const nativeCloseReady = ref(false);
  let stopClose: (() => void) | undefined;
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
        if ((options.needsTabProtection ?? options.needsProtection)?.(id)) {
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
    // A document edit may still be waiting for its short autosave timer.
    // Flush before deciding whether quitting needs a warning.
    options.persistWorkspace?.();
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
  async function finishAppClose() {
    try {
      await options.closeSessions?.();
      if (restarting) await confirmAppRestart();
      else await confirmAppClose();
    } catch (error) {
      platformError.value = `Could not close the app: ${error}`;
    }
  }
  async function finishTabClose(id: string, discard = false): Promise<boolean> {
    try {
      await options.closeTab(id, discard);
      return true;
    } catch {
      platformError.value =
        "Session cleanup failed. The tab remains open; retry closing.";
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
    } else if (pending?.kind === "app") await finishAppClose();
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
            "The SQL file was not saved. Quit was cancelled.";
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
    if (pendingClose.value?.kind !== "app-files") return;
    if (!options.persistWorkspace?.()) {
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
    if (!pending) return;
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
    for (const id of ids) {
      if (
        (options.pendingEdits?.(id) ?? 0) > 0 &&
        !(await options.submitPending?.(id))
      ) {
        closeError.value =
          "The changes could not be submitted. Keep editing to see the server's reason.";
        return;
      }
    }
    dialog.value?.close();
    pendingClose.value = null;
    if (pending.kind === "tab") {
      if (await finishTabClose(pending.id)) void drainCloseQueue();
      else closeQueue = [];
    } else await finishAppClose();
  }
  function shortcuts(event: KeyboardEvent) {
    if (event.isComposing) return;
    if ((event.target as HTMLElement | null)?.closest("dialog[open]")) return;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const shortcut = shortcutOf(event, mac);
    if (!shortcut) return;
    const target = event.target as HTMLElement | null;
    if (
      (shortcut === "openSqlFile" ||
        shortcut === "saveSqlFile" ||
        shortcut === "saveSqlFileAs") &&
      (target?.closest("input, textarea, select") ||
        (target?.isContentEditable && !target.closest(".cm-editor")))
    )
      return;
    // A field that submits on Enter keeps its own: the clause boxes over the
    // grid run the relation they filter, not whatever the editor holds. The
    // editor itself is a `contenteditable` rather than a field, so the
    // shortcut still reaches it where it is meant to.
    if (
      (shortcut === "run" || shortcut === "runAll") &&
      target?.closest("input, textarea, select")
    )
      return;
    if (shortcut === "run" && options.submitEdits?.(target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // ⌘F belongs to the editor, which searches its text, everywhere but
    // the results.
    if (shortcut === "find" && !options.findInResults?.(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (pendingClose.value || shortcut === "find") return;
    if (shortcut === "openSqlFile") return runFileAction("open");
    if (shortcut === "saveSqlFile") return runFileAction("save");
    if (shortcut === "saveSqlFileAs") return runFileAction("saveAs");
    if (shortcut === "newTab") options.addTab();
    else if (shortcut === "restoreTab") options.restoreTab?.();
    else if (shortcut === "run" || shortcut === "runAll")
      options.runQuery?.(shortcut === "runAll");
    else if (shortcut === "closeTab") requestTabClose(options.activeId.value);
    else if (shortcut === "goToTable") options.goToTable?.();
    else if (shortcut === "recentTabs") options.recentTabs?.();
    else if (shortcut === "palette") options.commandPalette?.();
    else if (shortcut === "cancel") options.cancelQuery?.();
    else if (shortcut === "format") options.formatSql?.();
  }
  let lastFileAction = "";
  let lastFileActionAt = 0;
  function runFileAction(action: SqlFileAction) {
    if (pendingClose.value || document.querySelector("dialog[open]")) return;
    const focused = document.activeElement as HTMLElement | null;
    if (
      focused?.closest("input, textarea, select") ||
      (focused?.isContentEditable && !focused.closest(".cm-editor"))
    )
      return;
    const now = performance.now();
    if (lastFileAction === action && now - lastFileActionAt < 250) return;
    lastFileAction = action;
    lastFileActionAt = now;
    if (action === "open") options.openSqlFile?.();
    else if (action === "save") options.saveSqlFile?.();
    else options.saveSqlFileAs?.();
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    options.persistWorkspace?.();
    if (
      options.saveError?.value ||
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
      platformError.value = `Startup diagnostics unavailable: ${error}`;
    }
  }
  onMounted(async () => {
    window.addEventListener("keydown", shortcuts, true);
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
      stopFileActions = await registerSqlFileActions(runFileAction);
      nativeCloseReady.value = true;
      void sendReady();
    } catch (error) {
      platformError.value = `Close protection could not be initialized: ${error}`;
    }
  });
  onBeforeUnmount(() => {
    alive = false;
    stopClose?.();
    stopFileActions?.();
    window.removeEventListener("keydown", shortcuts, true);
    window.removeEventListener("beforeunload", beforeUnload);
  });

  return {
    pendingClose,
    platformError,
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
    editorReady,
    requestAppRestart,
  };
}
