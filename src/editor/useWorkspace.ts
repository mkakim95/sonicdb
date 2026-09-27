import {
  computed,
  getCurrentScope,
  onScopeDispose,
  ref,
  shallowRef,
  triggerRef,
} from "vue";
import type { EditorState } from "@codemirror/state";
import {
  Workspace,
  parseWorkspaceDetailed,
  type ConsoleBinding,
  type SqlTab,
  type WorkspaceSnapshot,
} from "./workspace";
import type { TableTabSnapshot } from "../queries/tableTabSnapshot";
import { hashSqlText, type SqlFileBinding } from "./sqlFiles";

const STORAGE_KEY = "sonicdb.sql-workspace.v3";
const OLD_STORAGE_KEYS = [
  "sonicdb.sql-workspace.v2",
  "sonicdb.sql-workspace.v1",
];
// A normal pause saves a draft; a long continuous edit is saved as well.
const AUTOSAVE_IDLE_MS = 250;
const AUTOSAVE_MAX_MS = 1_500;

export interface TabSummary {
  id: string;
  title: string;
  hasText: boolean;
  /** The title still follows the tab's connection. */
  auto: boolean;
  file?: SqlFileBinding;
  fileDirty: boolean;
}

/** The model and CodeMirror states stay raw; every model edit notifies Vue here. */
export function useWorkspace(
  createState: (doc?: string) => EditorState,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = typeof window ===
  "undefined"
    ? undefined
    : window.localStorage,
) {
  const saveError = ref("");
  let saved: WorkspaceSnapshot | null = null;
  let lastSaved = "";
  let canOverwrite = true;
  let migrated = false;
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (raw !== null && raw !== undefined) {
      const parsed = parseWorkspaceDetailed(raw);
      saved = parsed?.snapshot ?? null;
      if (saved) {
        lastSaved = raw;
        if (parsed?.discardedTable || parsed?.discardedFile) {
          canOverwrite = false;
          saveError.value = parsed.discardedFile
            ? "Saved file binding was invalid. SQL was restored; the stored workspace has been left untouched."
            : "Saved table context was invalid. SQL was restored; the stored workspace has been left untouched.";
        }
      } else {
        canOverwrite = false;
        saveError.value =
          "Saved SQL workspace could not be restored. Its stored text has been left untouched.";
      }
    } else {
      const old = OLD_STORAGE_KEYS.map((key) => storage?.getItem(key)).find(
        (item) => item != null,
      );
      if (old !== null && old !== undefined) {
        const parsed = parseWorkspaceDetailed(old);
        saved = parsed?.snapshot ?? null;
        if (saved && !parsed?.discardedTable && !parsed?.discardedFile)
          migrated = true;
        if (!saved) {
          canOverwrite = false;
          saveError.value =
            "Saved SQL workspace could not be restored. Its stored text has been left untouched.";
        } else if (parsed?.discardedTable || parsed?.discardedFile) {
          canOverwrite = false;
          saveError.value = parsed.discardedFile
            ? "Saved file binding was invalid. SQL was restored; the stored workspace has been left untouched."
            : "Saved table context was invalid. SQL was restored; the stored workspace has been left untouched.";
        }
      }
    }
  } catch {
    canOverwrite = false;
    saveError.value = "SQL text could not be read from local storage.";
  }
  const model = shallowRef(new Workspace(createState, saved));
  const tabs = computed<TabSummary[]>(() =>
    model.value.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      hasText: tab.state.doc.length > 0,
      auto: !!tab.auto,
      file: tab.file,
      fileDirty: model.value.fileDirty(tab.id),
    })),
  );
  /**
   * Tabs by when they were last in front, most recent first: what ⌘E lists.
   * Kept for this window only; a restart starts from the tab it restores.
   */
  const visited = ref<string[]>([model.value.active.id]);
  function visit(id: string) {
    visited.value = [id, ...visited.value.filter((item) => item !== id)];
  }
  const recent = computed(() => {
    const open = new Set(tabs.value.map((tab) => tab.id));
    const seen = visited.value.filter((id) => open.has(id));
    const rest = tabs.value
      .map((tab) => tab.id)
      .filter((id) => !seen.includes(id))
      .reverse();
    return [...seen, ...rest];
  });
  // A fresh shallow snapshot also invalidates derived values when the same
  // tab receives a new EditorState. The EditorState itself is never proxied.
  const activeTab = computed(() => ({ ...model.value.active }));
  const activeId = computed(() => activeTab.value.id);
  const hasText = computed(() => model.value.hasText);
  const cursor = computed(() => {
    const state = activeTab.value.state;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    return `Ln ${line.number}, Col ${pos - line.from + 1}`;
  });

  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSince: number | null = null;
  function clearAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = undefined;
    pendingSince = null;
  }
  function scheduleAutosave() {
    if (!storage || !canOverwrite) return;
    const now = Date.now();
    pendingSince ??= now;
    const remaining = AUTOSAVE_MAX_MS - (now - pendingSince);
    if (remaining <= 0) {
      persist();
      return;
    }
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(persist, Math.min(AUTOSAVE_IDLE_MS, remaining));
  }

  function mutate<T>(
    action: (workspace: Workspace) => T,
    save: boolean | "defer" = true,
  ): T {
    const result = action(model.value);
    triggerRef(model);
    if (save === "defer") scheduleAutosave();
    else if (save) persist();
    return result;
  }

  function persist(): boolean {
    clearAutosave();
    if (!canOverwrite) return false;
    if (!storage) return true;
    try {
      const next = JSON.stringify(model.value.snapshot());
      if (next === lastSaved) {
        saveError.value = "";
        return true;
      }
      storage.setItem(STORAGE_KEY, next);
      lastSaved = next;
      saveError.value = "";
      return true;
    } catch {
      saveError.value =
        "SQL text could not be saved to local storage. Keep the app open and free storage space.";
      return false;
    }
  }
  if (migrated) persist();

  // The native close guard calls persist explicitly. These events also cover
  // ordinary browser navigation, minimization, and switching applications.
  function flushPending() {
    if (pendingSince !== null || (canOverwrite && saveError.value)) persist();
  }
  function flushWhenHidden() {
    if (document.visibilityState === "hidden") flushPending();
  }
  if (typeof window !== "undefined" && getCurrentScope()) {
    window.addEventListener("blur", flushPending);
    window.addEventListener("pagehide", flushPending);
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", flushWhenHidden);
    onScopeDispose(() => {
      flushPending();
      window.removeEventListener("blur", flushPending);
      window.removeEventListener("pagehide", flushPending);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", flushWhenHidden);
    });
  }
  let baselineToken = 0;
  let baselineTimer: ReturnType<typeof setTimeout> | undefined;
  async function checkFileBaselines(): Promise<void> {
    const token = ++baselineToken;
    const pending = model.value.tabs
      .filter((tab) => tab.file && tab.fileBaseline === null)
      .map((tab) => ({
        id: tab.id,
        text: tab.state.doc.toString(),
        revision: tab.file!.diskRevision,
      }));
    await Promise.all(
      pending.map(async ({ id, text, revision }) => {
        const hash = await hashSqlText(text);
        if (token !== baselineToken) return;
        const tab = model.value.tabs.find((item) => item.id === id);
        if (tab?.file?.diskRevision === revision)
          mutate(
            (workspace) => workspace.verifyFileBaseline(id, text, hash),
            false,
          );
      }),
    );
  }
  if (model.value.tabs.some((tab) => tab.file)) void checkFileBaselines();
  function scheduleFileBaselineCheck() {
    if (!model.value.tabs.some((tab) => tab.file && tab.fileBaseline === null))
      return;
    clearTimeout(baselineTimer);
    baselineTimer = setTimeout(() => void checkFileBaselines(), 120);
  }

  return {
    tabs,
    activeTab,
    activeId,
    hasText,
    saveError,
    persist,
    cursor,
    recent,
    checkFileBaselines,
    getFile: (id: string) =>
      model.value.tabs.find((tab) => tab.id === id)?.file,
    fileDirty: (id: string) => model.value.fileDirty(id),
    addFile: (doc: string, file: SqlFileBinding) =>
      mutate((workspace) => {
        const tab = workspace.addFile(doc, file);
        visit(tab.id);
        return tab;
      }),
    setFile: (id: string, file: SqlFileBinding, savedText: string) =>
      mutate((workspace) => workspace.setFile(id, file, savedText)),
    add: (doc?: string, title?: string, auto?: boolean) =>
      mutate((workspace) => {
        const tab = workspace.add(doc, title, auto);
        visit(tab.id);
        return tab;
      }),
    activate: (id: string) =>
      mutate((workspace) => {
        const activated = workspace.activate(id);
        if (activated) visit(id);
        return activated;
      }),
    close: (id: string, discard = false) =>
      mutate((workspace) => {
        const closed = workspace.close(id, discard);
        if (closed) {
          visited.value = visited.value.filter((item) => item !== id);
          visit(workspace.active.id);
        }
        return closed;
      }),
    move: (id: string, beforeId: string, after = false) =>
      mutate((workspace) => workspace.move(id, beforeId, after)),
    restoreClosed: () =>
      mutate((workspace) => {
        const restored = workspace.restoreClosed();
        if (restored) visit(restored.id);
        return restored;
      }),
    rename: (id: string, title: string, fallback: string) =>
      mutate((workspace) => workspace.rename(id, title, fallback)),
    retitle: (id: string, title: string) => {
      const tab = model.value.tabs.find((item) => item.id === id);
      if (tab?.auto && tab.title !== title)
        mutate((workspace) => workspace.retitle(id, title));
    },
    getState: (id: string) =>
      model.value.tabs.find((tab) => tab.id === id)?.state,
    getBinding: (id: string) =>
      model.value.tabs.find((tab) => tab.id === id)?.binding,
    getTable: (id: string) =>
      model.value.tabs.find((tab) => tab.id === id)?.table,
    setTable: (id: string, table: TableTabSnapshot | null) =>
      mutate((workspace) => workspace.setTable(id, table)),
    setPage: (id: string, sql: string, table: TableTabSnapshot) =>
      mutate((workspace) => workspace.setText(id, sql, table)),
    setBinding: (id: string, binding: ConsoleBinding | null) => {
      const current = model.value.tabs.find((tab) => tab.id === id)?.binding;
      if (
        current?.profileId === binding?.profileId &&
        current?.database === binding?.database &&
        current?.targetKey === binding?.targetKey
      )
        return;
      mutate((workspace) => workspace.setBinding(id, binding));
    },
    setText: (id: string, text: string) => {
      mutate((workspace) => {
        const tab = workspace.tabs.find((tab) => tab.id === id);
        if (!tab || tab.state.doc.toString() === text) return;
        workspace.setText(id, text, null);
      });
      scheduleFileBaselineCheck();
    },
    update: (state: EditorState) => {
      const changed = state.doc !== model.value.active.state.doc;
      mutate((workspace) => workspace.update(state), changed ? "defer" : false);
      if (changed) scheduleFileBaselineCheck();
    },
    // Scroll is read only when switching editors, not rendered by Vue.
    saveScroll: (scroll: SqlTab["scroll"]) => {
      model.value.active.scroll = scroll;
    },
  };
}
