import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  restoreTablePage,
  type TableTabSnapshot,
} from "../queries/tableTabSnapshot";

export interface SqlTab {
  id: string;
  title: string;
  /**
   * The title follows the connection and database the tab runs in, until
   * the user names the tab themselves. A table's tab is named for the table
   * and never follows anything.
   */
  auto?: boolean;
  state: EditorState;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
  binding?: ConsoleBinding;
  table?: TableTabSnapshot;
}

export interface ConsoleBinding {
  profileId: string;
  database: string;
  targetKey: string;
}

interface WorkspaceSnapshotBase {
  nextId: number;
  activeId: string;
  tabs: {
    id: string;
    title: string;
    doc: string;
    binding?: ConsoleBinding;
    auto?: boolean;
    table?: TableTabSnapshot;
  }[];
}
export interface WorkspaceSnapshot extends WorkspaceSnapshotBase {
  version: 2;
}
export interface WorkspaceSnapshotV1 extends Omit<
  WorkspaceSnapshotBase,
  "tabs"
> {
  version: 1;
  tabs: Omit<WorkspaceSnapshotBase["tabs"][number], "table">[];
}

/** What an untitled tab is called before it runs anywhere. */
export const DEFAULT_TITLE = /^Query \d+$/;

export function parseWorkspaceDetailed(
  raw: string,
): { snapshot: WorkspaceSnapshot; discardedTable: boolean } | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const saved = value as WorkspaceSnapshot | WorkspaceSnapshotV1;
    if (
      (saved.version !== 1 && saved.version !== 2) ||
      !Number.isSafeInteger(saved.nextId) ||
      saved.nextId < 1 ||
      !Array.isArray(saved.tabs) ||
      !saved.tabs.length ||
      saved.tabs.length > 1000
    )
      return null;
    const ids = new Set<string>();
    for (const tab of saved.tabs) {
      if (
        !tab ||
        typeof tab.id !== "string" ||
        !/^sql-[1-9]\d*$/.test(tab.id) ||
        ids.has(tab.id) ||
        Number(tab.id.slice(4)) >= saved.nextId ||
        typeof tab.title !== "string" ||
        typeof tab.doc !== "string" ||
        (tab.auto !== undefined && typeof tab.auto !== "boolean") ||
        (tab.binding !== undefined &&
          (!tab.binding ||
            typeof tab.binding.profileId !== "string" ||
            typeof tab.binding.database !== "string" ||
            typeof tab.binding.targetKey !== "string" ||
            !tab.binding.profileId ||
            !tab.binding.targetKey))
      )
        return null;
      ids.add(tab.id);
    }
    if (!ids.has(saved.activeId)) return null;
    let discardedTable = false;
    const tabs = saved.tabs.map((tab) => {
      if (saved.version !== 2 || !("table" in tab)) return { ...tab };
      if (restoreTablePage(tab.table, tab.doc, tab.binding)) return { ...tab };
      discardedTable = true;
      const { table: _table, ...sqlTab } = tab;
      return sqlTab;
    });
    return {
      snapshot: {
        version: 2,
        nextId: saved.nextId,
        activeId: saved.activeId,
        tabs,
      },
      discardedTable,
    };
  } catch {
    return null;
  }
}
export function parseWorkspace(raw: string): WorkspaceSnapshot | null {
  return parseWorkspaceDetailed(raw)?.snapshot ?? null;
}

/** Owns in-memory documents. Keep this object outside Vue's deep reactivity. */
export class Workspace {
  readonly tabs: SqlTab[] = [];
  private nextId = 1;
  private activeId = "";
  private closed: { tab: SqlTab; index: number }[] = [];
  private replacementId = "";

  constructor(
    private readonly createState: (doc?: string) => EditorState,
    saved?: WorkspaceSnapshot | null,
  ) {
    if (saved) {
      this.nextId = saved.nextId;
      this.tabs.push(
        ...saved.tabs.map((tab) => ({
          id: tab.id,
          title: tab.title,
          state: this.createState(tab.doc),
          binding: tab.binding,
          table: tab.table,
          // Saved before titles followed anything: an untitled tab still
          // carries the name it was given, and that is the one to replace.
          auto: tab.auto ?? DEFAULT_TITLE.test(tab.title),
        })),
      );
      this.activeId = saved.activeId;
    } else this.add();
  }
  snapshot(): WorkspaceSnapshot {
    return {
      version: 2,
      nextId: this.nextId,
      activeId: this.activeId,
      tabs: this.tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        doc: tab.state.doc.toString(),
        ...(tab.binding ? { binding: tab.binding } : {}),
        ...(tab.table &&
        restoreTablePage(tab.table, tab.state.doc.toString(), tab.binding)
          ? { table: tab.table }
          : {}),
        auto: !!tab.auto,
      })),
    };
  }
  get active(): SqlTab {
    return this.tabs.find((tab) => tab.id === this.activeId)!;
  }
  get hasText(): boolean {
    return this.tabs.some((tab) => tab.state.doc.length > 0);
  }

  /** `doc` opens the tab on text the user did not type, such as a recalled
   *  statement. It is a new document, never an edit of the active one.
   *  `title` names a tab that stands for an object rather than for a query
   *  the user is about to write; numbering still advances, so the next
   *  untitled tab never reuses a number. */
  add(doc = "", title = "", auto = !title): SqlTab {
    const number = this.nextId++;
    const tab: SqlTab = {
      id: `sql-${number}`,
      title: title || `Query ${number}`,
      state: this.createState(doc),
      auto,
    };
    this.tabs.push(tab);
    this.activeId = tab.id;
    return tab;
  }
  activate(id: string): boolean {
    if (!this.tabs.some((tab) => tab.id === id)) return false;
    this.activeId = id;
    return true;
  }
  update(state: EditorState): void {
    this.active.state = state;
    if (this.active.table?.sql !== state.doc.toString())
      this.active.table = undefined;
  }
  setText(id: string, text: string, table?: TableTabSnapshot | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) return;
    if (tab.state.doc.toString() !== text)
      tab.state = tab.state.update({
        changes: { from: 0, to: tab.state.doc.length, insert: text },
        selection: { anchor: text.length },
      }).state;
    tab.table = table && table.sql === text ? table : undefined;
  }
  setTable(id: string, table: TableTabSnapshot | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (tab) tab.table = table ?? undefined;
  }
  /**
   * The user's own name for a tab, which nothing replaces afterwards. An
   * empty one gives the tab back to its connection; `fallback` is what it is
   * called until the workbench names it again.
   */
  rename(id: string, title: string, fallback: string): boolean {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) return false;
    const name = title.trim().slice(0, 200);
    tab.auto = !name;
    tab.title = name || fallback;
    return true;
  }
  /** The name a tab takes from where it runs, if it still takes one. */
  retitle(id: string, title: string): boolean {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab?.auto || !title || tab.title === title) return false;
    tab.title = title;
    return true;
  }
  setBinding(id: string, binding: ConsoleBinding | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (tab) tab.binding = binding ?? undefined;
  }
  move(id: string, beforeId: string, after = false): boolean {
    const from = this.tabs.findIndex((tab) => tab.id === id);
    const to = this.tabs.findIndex((tab) => tab.id === beforeId);
    if (from < 0 || to < 0 || from === to) return false;
    const [tab] = this.tabs.splice(from, 1);
    this.tabs.splice(
      this.tabs.findIndex((item) => item.id === beforeId) + Number(after),
      0,
      tab,
    );
    return true;
  }
  restoreClosed(): SqlTab | null {
    const saved = this.closed.pop();
    if (!saved) return null;
    if (
      this.tabs.length === 1 &&
      this.tabs[0].id === this.replacementId &&
      !this.tabs[0].state.doc.length
    )
      this.tabs.splice(0, 1);
    this.replacementId = "";
    this.tabs.splice(Math.min(saved.index, this.tabs.length), 0, saved.tab);
    this.activeId = saved.tab.id;
    return saved.tab;
  }
  close(id: string, _discard = false): boolean {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return false;
    this.closed.push({ tab: this.tabs[index], index });
    if (this.closed.length > 20) this.closed.shift();
    this.tabs.splice(index, 1);
    if (!this.tabs.length) this.replacementId = this.add().id;
    else if (this.activeId === id)
      this.activeId = this.tabs[Math.min(index, this.tabs.length - 1)].id;
    return true;
  }
}
