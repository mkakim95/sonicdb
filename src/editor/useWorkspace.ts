import {
  computed,
  getCurrentScope,
  onScopeDispose,
  ref,
  shallowRef,
  triggerRef,
} from "vue";
import type { EditorState } from "@codemirror/state";
import type { DiagramTarget } from "../diagram/target";
import { Workspace, type ConsoleBinding, type SqlTab } from "./workspace";
import type { TableTabSnapshot } from "../queries/tableTabSnapshot";
import { hashSqlText, type SqlFileBinding } from "./sqlFiles";

import {
  LEGACY_WORKSPACE_KEY,
  clearLegacyDrafts,
  readLegacyWorkspace,
  WorkspaceConflict,
  WORKSPACE_SAVE_ERROR,
  type WorkspaceStorage,
} from "./workspaceStorage";

// A normal pause saves a draft; a long continuous edit is saved as well.
const AUTOSAVE_IDLE_MS = 250;
const AUTOSAVE_MAX_MS = 1_500;

export interface TabSummary {
  privateSession?: boolean;
  id: string;
  title: string;
  hasText: boolean;
  /** The title still follows the tab's connection. */
  auto: boolean;
  file?: SqlFileBinding;
  fileDirty: boolean;
  table?: boolean;
  diagram?: DiagramTarget;
}

/** Keep CodeMirror state raw and publish editor and tab changes independently. */
export function useWorkspace(
  createState: (doc?: string) => EditorState,
  storage?: Pick<Storage, "getItem" | "setItem"> | WorkspaceStorage,
) {
  const indexed = storage && "snapshot" in storage ? storage : undefined;
  const legacy = storage && "getItem" in storage ? storage : undefined;
  const prior = readLegacyWorkspace(legacy);
  const initialError = indexed?.error ?? prior.error;
  const saveFailure = shallowRef(initialError ? { text: initialError } : null);
  const saveError = computed(() => saveFailure.value?.text ?? "");
  const saved = indexed?.snapshot ?? prior.snapshot;
  const recoveryNotice = indexed?.recoveryNotice ?? prior.recoveryNotice ?? "";
  const canOverwrite = indexed ? !!indexed.write : !prior.error;
  let lastSaved = prior.key === LEGACY_WORKSPACE_KEY ? (prior.raw ?? "") : "";
  let backupBeforeSave = recoveryNotice && lastSaved ? lastSaved : null;
  const needsSave =
    indexed?.needsSave ??
    (!!prior.key && (prior.key !== LEGACY_WORKSPACE_KEY || !!recoveryNotice));
  // The app supplies the restored snapshot once. The model and writer own
  // the initial documents from here, so startup state does not pin old text.
  if (indexed) indexed.snapshot = null;
  const model = shallowRef(new Workspace(createState, saved));
  const tabs = computed<TabSummary[]>(() =>
    model.value.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      ...(tab.privateSession && { privateSession: true }),
      hasText: tab.state.doc.length > 0,
      auto: !!tab.auto,
      file: tab.file,
      ...(tab.table ? { table: true } : {}),
      ...(tab.diagram ? { diagram: tab.diagram } : {}),
      fileDirty: model.value.isFileDirty(tab),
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
  const editorState = shallowRef(model.value.active.state);
  // Only external workspace changes send a state back to the mounted editor.
  // CodeMirror already owns the state from its own transactions.
  const editorTab = computed(() => ({ ...model.value.active }));
  const activeTab = computed(() => ({
    ...editorTab.value,
    state: editorState.value,
  }));
  const activeId = computed(() => editorTab.value.id);
  const hasText = computed(() => model.value.hasText);
  const activeDocument = computed(() => editorState.value.doc);
  const hasSql = computed(() => {
    for (const part of activeDocument.value.iter()) {
      if (/\S/.test(part)) return true;
    }
    return false;
  });
  const hasSelection = computed(() => !editorState.value.selection.main.empty);
  const cursor = computed(() => {
    const state = editorState.value;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    return `Ln ${line.number}, Col ${pos - line.from + 1}`;
  });

  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSince: number | null = null;
  let revision = needsSave ? 1 : 0;
  let savedRevision = 0;
  let saving: Promise<boolean> | undefined;
  let autosaveBlocked = false;
  const write = indexed?.write;

  function clearAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = undefined;
    pendingSince = null;
  }

  function scheduleAutosave(immediate = false) {
    if (!storage || !canOverwrite || (write && autosaveBlocked)) return;
    const now = Date.now();
    pendingSince ??= now;
    const remaining = AUTOSAVE_MAX_MS - (now - pendingSince);
    if (remaining <= 0 && !write) {
      persist(false);
      return;
    }
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(
      () => void persist(false),
      immediate ? 0 : Math.max(0, Math.min(AUTOSAVE_IDLE_MS, remaining)),
    );
  }

  function persist(force = true): boolean | Promise<boolean> {
    clearAutosave();
    if (!canOverwrite) return false;
    if (!storage) return true;
    if (write) {
      if (saving) {
        return force
          ? saving.then((ok) =>
              ok && revision !== savedRevision ? persist() : ok,
            )
          : saving;
      }
      if (savedRevision === revision) return true;
      if (!force && autosaveBlocked) return false;
      const current = revision;
      saving = write(model.value.snapshot())
        .then(
          () => {
            savedRevision = current;
            autosaveBlocked = false;
            saveFailure.value = null;
            return true;
          },
          (error: unknown) => {
            autosaveBlocked = true;
            saveFailure.value = {
              text:
                error instanceof WorkspaceConflict
                  ? error.message
                  : WORKSPACE_SAVE_ERROR,
            };
            return false;
          },
        )
        .finally(() => {
          saving = undefined;
          if (
            savedRevision !== revision &&
            !autosaveBlocked &&
            autosaveTimer === undefined
          )
            scheduleAutosave();
        });
      return saving;
    }

    if (!legacy) return true;
    try {
      const next = JSON.stringify(model.value.snapshot());
      if (next !== lastSaved) {
        if (backupBeforeSave !== null) {
          legacy.setItem(`${LEGACY_WORKSPACE_KEY}.recovery`, backupBeforeSave);
          backupBeforeSave = null;
        }
        legacy.setItem(LEGACY_WORKSPACE_KEY, next);
        lastSaved = next;
      }
      saveFailure.value = null;
      return true;
    } catch {
      saveFailure.value = {
        text: "SQL text could not be saved to local storage. Keep the app open and free storage space.",
      };
      return false;
    }
  }

  function changed(save: true | "defer") {
    revision++;
    if (save === "defer" || write) scheduleAutosave(save === true);
    else persist();
  }
  function mutate<T>(
    action: (workspace: Workspace) => T,
    save: boolean | "defer" = true,
  ): T {
    const result = action(model.value);
    editorState.value = model.value.active.state;
    triggerRef(model);
    if (save) changed(save);
    return result;
  }

  if (needsSave) {
    if (write) scheduleAutosave(true);
    else persist();
  }

  // Native Quit waits for the pending transaction. Browser events also start
  // a flush while the page is still available.
  function flushPending() {
    if (write) {
      if (!autosaveBlocked && revision !== savedRevision) void persist(false);
    } else if (pendingSince !== null || (canOverwrite && saveError.value)) {
      persist();
    }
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
      clearTimeout(baselineTimer);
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
        doc: tab.state.doc,
        revision: tab.file!.diskRevision,
      }));
    await Promise.all(
      pending.map(async ({ id, doc, revision }) => {
        try {
          const text = doc.toString();
          const hash = await hashSqlText(text);
          if (token !== baselineToken) return;
          const tab = model.value.tabs.find((item) => item.id === id);
          if (
            tab?.file?.diskRevision === revision &&
            tab.state.doc === doc &&
            model.value.verifyFileBaseline(id, text, hash)
          )
            triggerRef(model);
        } catch {
          // Keep the restored draft marked dirty when a hash is unavailable.
        }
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
    activeDocument,
    documents: computed(
      () => new Map(model.value.tabs.map((tab) => [tab.id, tab.state.doc])),
    ),
    activeTab,
    editorTab,
    activeId,
    hasSql,
    hasSelection,
    hasText,
    saveError,
    saveFailure,
    canRetrySave: computed(
      () => !!write && saveError.value === WORKSPACE_SAVE_ERROR,
    ),
    recoveryNotice,
    persist,
    flushPending,
    hasUnsavedDrafts: () => !!write && revision !== savedRevision,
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
    addDiagram: (target: DiagramTarget, title: string) =>
      mutate((workspace) => {
        const tab = workspace.addDiagram(target, title);
        visit(tab.id);
        return tab;
      }),
    setFile: (id: string, file: SqlFileBinding, savedText: string) =>
      mutate((workspace) => workspace.setFile(id, file, savedText)),
    clearDrafts: async () => {
      if (!write || !canOverwrite) return false;
      mutate((workspace) => workspace.forgetDrafts());
      if (!(await persist())) return false;
      clearLegacyDrafts();
      return true;
    },
    makePrivate: (id: string) => {
      const tab = model.value.tabs.find((item) => item.id === id);
      if (tab && !tab.privateSession && !tab.diagram)
        mutate(() => {
          tab.privateSession = true;
        });
    },
    isPrivate: (id: string) =>
      !!model.value.tabs.find((tab) => tab.id === id)?.privateSession,
    add: (
      doc?: string,
      title?: string,
      auto?: boolean,
      privateSession = false,
    ) =>
      mutate((workspace) => {
        const tab = workspace.add(doc, title, auto);
        if (privateSession) tab.privateSession = true;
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
      const workspace = model.value;
      const tab = workspace.active;
      if (state === tab.state) return;
      const previous = tab.state.doc;
      const dirty = state.doc !== previous && workspace.isFileDirty(tab);
      const table = tab.table;
      workspace.update(state);
      editorState.value = state;
      if (state.doc === previous) return;
      if (
        !!state.doc.length !== !!previous.length ||
        dirty !== workspace.isFileDirty(tab) ||
        table !== tab.table
      )
        triggerRef(model);
      changed("defer");
      scheduleFileBaselineCheck();
    },
    // Scroll is read only when switching editors, not rendered by Vue.
    saveScroll: (scroll: SqlTab["scroll"]) => {
      model.value.active.scroll = scroll;
    },
  };
}
