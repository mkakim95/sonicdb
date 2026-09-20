import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export interface SqlTab {
  id: string;
  title: string;
  state: EditorState;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
}

/** Owns in-memory documents. Keep this object outside Vue's deep reactivity. */
export class Workspace {
  readonly tabs: SqlTab[] = [];
  private nextId = 1;
  private activeId = "";

  constructor(private readonly createState: (doc?: string) => EditorState) {
    this.add();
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
