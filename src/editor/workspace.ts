import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export interface SqlTab {
  id: string;
  title: string;
  state: EditorState;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
  binding?: ConsoleBinding;
}

export interface ConsoleBinding {
  profileId: string;
  database: string;
  targetKey: string;
}

export interface WorkspaceSnapshot {
  version: 1;
  nextId: number;
  activeId: string;
  tabs: { id: string; title: string; doc: string; binding?: ConsoleBinding }[];
}

export function parseWorkspace(raw: string): WorkspaceSnapshot | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const saved = value as WorkspaceSnapshot;
    if (
      saved.version !== 1 ||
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
    return ids.has(saved.activeId) ? saved : null;
  } catch {
    return null;
  }
}

/** Owns in-memory documents. Keep this object outside Vue's deep reactivity. */
export class Workspace {
  readonly tabs: SqlTab[] = [];
  private nextId = 1;
  private activeId = "";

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
        })),
      );
      this.activeId = saved.activeId;
    } else this.add();
  }
  snapshot(): WorkspaceSnapshot {
    return {
      version: 1,
      nextId: this.nextId,
      activeId: this.activeId,
      tabs: this.tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        doc: tab.state.doc.toString(),
        ...(tab.binding ? { binding: tab.binding } : {}),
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
  add(doc = "", title = ""): SqlTab {
    const number = this.nextId++;
    const tab: SqlTab = {
      id: `sql-${number}`,
      title: title || `Query ${number}`,
      state: this.createState(doc),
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
  }
  setBinding(id: string, binding: ConsoleBinding | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (tab) tab.binding = binding ?? undefined;
  }
  close(id: string, discard = false): boolean {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0 || (this.tabs[index].state.doc.length > 0 && !discard))
      return false;
    this.tabs.splice(index, 1);
    if (!this.tabs.length) this.add();
    else if (this.activeId === id)
      this.activeId = this.tabs[Math.min(index, this.tabs.length - 1)].id;
    return true;
  }
}
