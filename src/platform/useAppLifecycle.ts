import { nextTick, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import type { TabSummary } from "../editor/useWorkspace";
import {
  confirmAppClose,
  markEditorReady,
  registerCloseGuard,
} from "./desktop";

interface LifecycleOptions {
  tabs: Readonly<Ref<TabSummary[]>>;
  activeId: Readonly<Ref<string>>;
  saveError?: Readonly<Ref<string>>;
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
  /** ⌘. or ⌘F2: cancel what the tab in front is running. */
  cancelQuery?: () => void;
  /** ⌥⌘L: format the selection, or the whole statement text. */
  formatSql?: () => void;
  /**
   * ⌘F inside the results: find in the grid. Returns false when there is no
   * grid to search, and the key keeps its usual meaning.
   */
  findInResults?: (target: HTMLElement | null) => boolean;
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
  | "cancel"
  | "format"
  | "find";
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
  if (event.shiftKey) return is("t") ? "restoreTab" : null;
  if (is("t")) return "newTab";
  if (is("w")) return "closeTab";
  if (is("o")) return "goToTable";
  if (is("e")) return "recentTabs";
  if (is("f")) return "find";
  if (code === "Period" || code === "F2" || key === "f2") return "cancel";
  return null;
}

export function useAppLifecycle(options: LifecycleOptions) {
  const { dialog, keepButton } = options;
  const pendingClose = ref<
    { kind: "tab"; id: string; title: string } | { kind: "app" } | null
  >(null);
  const platformError = ref("");
  const closeError = ref("");
  let closeQueue: string[] = [];
  let draining = false;
  const nativeCloseReady = ref(false);
  let stopClose: (() => void) | undefined;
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
      await confirmAppClose();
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
    closeQueue = [];
    dialog.value?.close();
    pendingClose.value = null;
    closeError.value = "";
    options.focusEditor();
  }
  async function discard() {
    const pending = pendingClose.value;
    dialog.value?.close();
    pendingClose.value = null;
    if (pending?.kind === "tab") {
      if (await finishTabClose(pending.id, true)) void drainCloseQueue();
      else closeQueue = [];
      await nextTick();
      options.focusEditor();
    } else if (pending?.kind === "app") await finishAppClose();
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
    if (shortcut === "newTab") options.addTab();
    else if (shortcut === "restoreTab") options.restoreTab?.();
    else if (shortcut === "run" || shortcut === "runAll")
      options.runQuery?.(shortcut === "runAll");
    else if (shortcut === "closeTab") requestTabClose(options.activeId.value);
    else if (shortcut === "goToTable") options.goToTable?.();
    else if (shortcut === "recentTabs") options.recentTabs?.();
    else if (shortcut === "cancel") options.cancelQuery?.();
    else if (shortcut === "format") options.formatSql?.();
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (
      options.saveError?.value ||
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
      nativeCloseReady.value = true;
      void sendReady();
    } catch (error) {
      platformError.value = `Close protection could not be initialized: ${error}`;
    }
  });
  onBeforeUnmount(() => {
    alive = false;
    stopClose?.();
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
    editorReady,
  };
}
