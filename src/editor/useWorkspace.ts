import { computed, ref, shallowRef, triggerRef } from "vue";
import type { EditorState } from "@codemirror/state";
import {
  Workspace,
  parseWorkspaceDetailed,
  type ConsoleBinding,
  type SqlTab,
  type WorkspaceSnapshot,
} from "./workspace";
import type { TableTabSnapshot } from "../queries/tableTabSnapshot";

const STORAGE_KEY = "sonicdb.sql-workspace.v2";
const OLD_STORAGE_KEY = "sonicdb.sql-workspace.v1";

export interface TabSummary {
  id: string;
  title: string;
  hasText: boolean;
  /** The title still follows the tab's connection. */
  auto: boolean;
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
        if (parsed?.discardedTable) {
          canOverwrite = false;
          saveError.value =
            "Saved table context was invalid. SQL was restored; the stored workspace has been left untouched.";
        }
      } else {
        canOverwrite = false;
        saveError.value =
          "Saved SQL workspace could not be restored. Its stored text has been left untouched.";
      }
    } else {
      const old = storage?.getItem(OLD_STORAGE_KEY);
      if (old !== null && old !== undefined) {
        saved = parseWorkspaceDetailed(old)?.snapshot ?? null;
        if (saved) migrated = true;
        else {
          canOverwrite = false;
          saveError.value =
            "Saved SQL workspace could not be restored. Its stored text has been left untouched.";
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

  function mutate<T>(action: (workspace: Workspace) => T, save = true): T {
    const result = action(model.value);
    triggerRef(model);
    if (save) persist();
    return result;
  }

  function persist(): boolean {
    if (!canOverwrite) return false;
    if (!storage) return true;
    const next = JSON.stringify(model.value.snapshot());
    if (next === lastSaved) return true;
    try {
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

  return {
    tabs,
    activeTab,
    activeId,
    hasText,
    saveError,
    persist,
    cursor,
    recent,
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
    setText: (id: string, text: string) =>
      mutate((workspace) => {
        const tab = workspace.tabs.find((tab) => tab.id === id);
        if (!tab || tab.state.doc.toString() === text) return;
        workspace.setText(id, text, null);
      }),
    update: (state: EditorState) =>
      mutate(
        (workspace) => workspace.update(state),
        state.doc !== model.value.active.state.doc,
      ),
    // Scroll is read only when switching editors, not rendered by Vue.
    saveScroll: (scroll: SqlTab["scroll"]) => {
      model.value.active.scroll = scroll;
    },
  };
}
