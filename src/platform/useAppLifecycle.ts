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
  closeTab: (id: string, discard?: boolean) => void | Promise<void>;
  /** Submit the tab in front, for ⌘/Ctrl+Enter. The caller decides whether
   *  the statement may run at all; the shortcut only asks. */
  runQuery?: (fullDocument: boolean) => void;
  needsProtection?: (id: string) => boolean;
  closeSessions?: () => Promise<void>;
  focusEditor: () => void;
}

export function useAppLifecycle(options: LifecycleOptions) {
  const { dialog, keepButton } = options;
  const pendingClose = ref<
    { kind: "tab"; id: string; title: string } | { kind: "app" } | null
  >(null);
  const platformError = ref("");
  const nativeCloseReady = ref(false);
  let stopClose: (() => void) | undefined;
  let alive = true;
  let editorMounted = false;
  let readySent = false;
  async function showCloseDialog(
    value: NonNullable<typeof pendingClose.value>,
  ) {
    if (pendingClose.value) return;
    pendingClose.value = value;
    await nextTick();
    dialog.value?.showModal();
    keepButton.value?.focus();
  }
  function requestTabClose(id: string) {
    const tab = options.tabs.value.find((item) => item.id === id);
    if (!tab) return;
    if (tab.hasText || options.needsProtection?.(id))
      void showCloseDialog({ kind: "tab", id, title: tab.title });
    else {
      void finishTabClose(id);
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
  async function finishTabClose(id: string, discard = false) {
    try {
      await options.closeTab(id, discard);
    } catch {
      platformError.value =
        "Session cleanup failed. The tab remains open; retry closing.";
    }
  }
  function keepEditing() {
    dialog.value?.close();
    pendingClose.value = null;
    options.focusEditor();
  }
  async function discard() {
    const pending = pendingClose.value;
    dialog.value?.close();
    pendingClose.value = null;
    if (pending?.kind === "tab") {
      await finishTabClose(pending.id, true);
      await nextTick();
      options.focusEditor();
    } else if (pending?.kind === "app") await finishAppClose();
  }
  function shortcuts(event: KeyboardEvent) {
    if (event.isComposing || event.altKey) return;
    if ((event.target as HTMLElement | null)?.closest("dialog[open]")) return;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    if (!(mac ? event.metaKey : event.ctrlKey)) return;
    const key = event.key.toLowerCase();
    if (key !== "t" && key !== "w" && key !== "enter") return;
    if (event.shiftKey && key !== "enter") return;
    // A field that submits on Enter keeps its own: the clause boxes over the
    // grid run the relation they filter, not whatever the editor holds. The
    // editor itself is a `contenteditable` rather than a field, so the
    // shortcut still reaches it where it is meant to.
    if (
      key === "enter" &&
      (event.target as HTMLElement | null)?.closest("input, textarea, select")
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (pendingClose.value) return;
    if (key === "t") options.addTab();
    else if (key === "enter") options.runQuery?.(event.shiftKey);
    else requestTabClose(options.activeId.value);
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
    requestTabClose,
    keepEditing,
    discard,
    editorReady,
  };
}
