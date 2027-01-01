import type { InjectionKey } from "vue";
import {
  parseWorkspaceDetailed,
  validateWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "./workspace";

export const LEGACY_WORKSPACE_KEY = "sonicdb.sql-workspace.v3";
const LEGACY_KEYS = [
  LEGACY_WORKSPACE_KEY,
  "sonicdb.sql-workspace.v2",
  "sonicdb.sql-workspace.v1",
];
export function clearLegacyDrafts() {
  for (const key of LEGACY_KEYS) {
    window.localStorage.removeItem(key);
    window.localStorage.removeItem(key + ".recovery");
  }
}
const DATABASE = "sonicdb.sql-workspace";
const STATE = "workspace";
const TABS = "tabs";
const ACTIVE = "current";
const READ_ERROR =
  "Saved SQL workspace could not be restored. Its stored text has been left untouched.";
export const WORKSPACE_SAVE_ERROR =
  "SQL text could not be saved to workspace storage. Keep the app open and free storage space.";
const CONFLICT =
  "The workspace was saved in another window. Keep this window open and save any unsaved SQL to a file.";

type StoredTab = WorkspaceSnapshot["tabs"][number];
type Layout = Omit<WorkspaceSnapshot, "tabs"> & {
  order: string[];
  revision?: number;
};
type LegacyReader = Pick<Storage, "getItem">;

export interface WorkspaceStorage {
  snapshot: WorkspaceSnapshot | null;
  recoveryNotice?: string;
  error?: string;
  needsSave?: boolean;
  write?: (snapshot: WorkspaceSnapshot) => Promise<void>;
}

export const workspaceStorageKey: InjectionKey<WorkspaceStorage> =
  Symbol("workspace storage");

export class WorkspaceConflict extends Error {
  constructor() {
    super(CONFLICT);
  }
}

function recoveryNotice(discardedFile: boolean, discardedTable: boolean) {
  if (discardedFile)
    return "A saved file binding was invalid. Its SQL was restored as a draft.";
  if (discardedTable)
    return "A saved table context was invalid. Its SQL was restored as a draft.";
}

export function readLegacyWorkspace(storage?: LegacyReader) {
  try {
    for (const key of LEGACY_KEYS) {
      const raw = storage?.getItem(key);
      if (raw == null) continue;
      const parsed = parseWorkspaceDetailed(raw);
      if (!parsed) return { snapshot: null, error: READ_ERROR };
      return {
        snapshot: parsed.snapshot,
        key,
        raw,
        recoveryNotice: recoveryNotice(
          parsed.discardedFile,
          parsed.discardedTable,
        ),
      };
    }
    return { snapshot: null };
  } catch {
    return {
      snapshot: null,
      error: "SQL text could not be read from local storage.",
    };
  }
}

function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function sameTab(previous: StoredTab | undefined, next: StoredTab): boolean {
  return (
    !!previous &&
    previous.title === next.title &&
    previous.doc === next.doc &&
    previous.binding === next.binding &&
    previous.auto === next.auto &&
    previous.table === next.table &&
    previous.diagram === next.diagram &&
    previous.file === next.file &&
    previous.fileTitleAuto === next.fileTitleAuto
  );
}

function layoutOf({
  version,
  nextId,
  activeId,
  tabs,
}: WorkspaceSnapshot): Layout {
  return { version, nextId, activeId, order: tabs.map(({ id }) => id) };
}

function writer(
  db: IDBDatabase,
  stored: WorkspaceSnapshot | null,
  revision: number | null,
) {
  let layout = stored ? layoutOf(stored) : null;
  let tabs = new Map(stored?.tabs.map((tab) => [tab.id, tab]));
  return async (snapshot: WorkspaceSnapshot) => {
    const nextLayout = layoutOf(snapshot);
    const nextTabs = new Map(snapshot.tabs.map((tab) => [tab.id, tab]));
    const layoutChanged =
      !layout ||
      layout.nextId !== nextLayout.nextId ||
      layout.activeId !== nextLayout.activeId ||
      layout.order.length !== nextLayout.order.length ||
      layout.order.some((id, index) => id !== nextLayout.order[index]);
    const changed = snapshot.tabs.filter(
      (tab) => !sameTab(tabs.get(tab.id), tab),
    );
    const removed = [...tabs.keys()].filter((id) => !nextTabs.has(id));
    if (!layoutChanged && !changed.length && !removed.length) return;

    // Tab payloads and their order commit together. A failed update leaves
    // the previous complete workspace available on restart.
    const nextRevision = (revision ?? 0) + 1;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STATE, TABS], "readwrite");
      let failure: unknown;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error);
      const state = tx.objectStore(STATE);
      const current = state.get(ACTIVE);
      current.onsuccess = () => {
        try {
          const saved = current.result as Layout | undefined;
          // Another window could have saved from its own snapshot while this
          // writer was idle. Its layout and rows must remain intact.
          if ((saved ? (saved.revision ?? 0) : null) !== revision)
            throw new WorkspaceConflict();
          state.put({ ...nextLayout, revision: nextRevision }, ACTIVE);
          const documents = tx.objectStore(TABS);
          for (const tab of changed) documents.put(tab);
          for (const id of removed) documents.delete(id);
          tx.commit?.();
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
    revision = nextRevision;
    layout = nextLayout;
    tabs = nextTabs;
  };
}

function browserLegacy() {
  try {
    return readLegacyWorkspace(window.localStorage);
  } catch {
    return {
      snapshot: null,
      error: "SQL text could not be read from local storage.",
    };
  }
}

export async function openWorkspaceStorage(): Promise<WorkspaceStorage> {
  let database: IDBDatabase | undefined;
  try {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STATE);
      request.result.createObjectStore(TABS, { keyPath: "id" });
    };
    database = await read(request);
    const db = database;
    db.onversionchange = () => db.close();
    const tx = db.transaction([STATE, TABS], "readonly");
    const [layout, tabs] = await Promise.all([
      read(tx.objectStore(STATE).get(ACTIVE)) as Promise<Layout | undefined>,
      read(tx.objectStore(TABS).getAll()) as Promise<StoredTab[]>,
    ]);

    if (!layout && !tabs.length) {
      const legacy = browserLegacy();
      return {
        snapshot: legacy.snapshot,
        recoveryNotice: legacy.recoveryNotice,
        error: legacy.error,
        needsSave: legacy.snapshot !== null,
        write: legacy.error ? undefined : writer(db, null, null),
      };
    }
    const byId = new Map(tabs.map((tab) => [tab.id, tab]));
    const parsed =
      layout?.version === 3 &&
      Array.isArray(layout.order) &&
      layout.order.length === byId.size
        ? validateWorkspaceSnapshot({
            ...layout,
            tabs: layout.order.map((id) => byId.get(id)),
          })
        : null;
    if (!parsed) {
      db.close();
      return { snapshot: null, error: READ_ERROR };
    }
    const notice = recoveryNotice(parsed.discardedFile, parsed.discardedTable);
    // Keep damaged fields stored until an atomic replacement succeeds.
    return {
      snapshot: parsed.snapshot,
      recoveryNotice: notice,
      needsSave: !!notice,
      write: writer(
        db,
        { ...parsed.snapshot, tabs: layout!.order.map((id) => byId.get(id)!) },
        layout!.revision ?? 0,
      ),
    };
  } catch {
    database?.close();
    const legacy = browserLegacy();
    return {
      snapshot: legacy.snapshot,
      recoveryNotice: legacy.recoveryNotice,
      error:
        "Workspace storage is unavailable. Keep the app open to save your SQL files.",
    };
  }
}
