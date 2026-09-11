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

  constructor(private readonly createState: () => EditorState) {
    this.add();
  }
  get active(): SqlTab {
    return this.tabs.find((tab) => tab.id === this.activeId)!;
  }
  get hasText(): boolean {
    return this.tabs.some((tab) => tab.state.doc.length > 0);
  }

  add(): SqlTab {
    const number = this.nextId++;
    const tab: SqlTab = {
      id: `sql-${number}`,
      title: `Query ${number}`,
      state: this.createState(),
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
