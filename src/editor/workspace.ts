import { Text, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { parseDiagramTarget, type DiagramTarget } from "../diagram/target";
import {
  restoreTablePage,
  type TableTabSnapshot,
} from "../queries/tableTabSnapshot";
import {
  sqlFileName,
  validSqlFileBinding,
  type SqlFileBinding,
} from "./sqlFiles";

export interface SqlTab {
  privateSession?: boolean;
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
  diagram?: DiagramTarget;
  file?: SqlFileBinding;
  /** null means a restored file whose saved text has not been verified. */
  fileBaseline?: Text | null;
  fileTitleAuto?: boolean;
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
    diagram?: DiagramTarget;
    file?: SqlFileBinding;
    fileTitleAuto?: boolean;
  }[];
}
export interface WorkspaceSnapshot extends WorkspaceSnapshotBase {
  version: 3;
}
interface WorkspaceSnapshotV2 extends Omit<WorkspaceSnapshotBase, "tabs"> {
  version: 2;
  tabs: Omit<WorkspaceSnapshotBase["tabs"][number], "file" | "fileTitleAuto">[];
}
export interface WorkspaceSnapshotV1 extends Omit<
  WorkspaceSnapshotBase,
  "tabs"
> {
  version: 1;
  tabs: Omit<
    WorkspaceSnapshotBase["tabs"][number],
    "table" | "file" | "fileTitleAuto"
  >[];
}

/** What an untitled tab is called before it runs anywhere. */
export const DEFAULT_TITLE = /^Query \d+$/;

export function parseWorkspaceDetailed(raw: string): {
  snapshot: WorkspaceSnapshot;
  discardedTable: boolean;
  discardedFile: boolean;
} | null {
  try {
    return validateWorkspaceSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function validateWorkspaceSnapshot(value: unknown): {
  snapshot: WorkspaceSnapshot;
  discardedTable: boolean;
  discardedFile: boolean;
} | null {
  if (!value || typeof value !== "object") return null;
  const saved = value as
    WorkspaceSnapshot | WorkspaceSnapshotV2 | WorkspaceSnapshotV1;
  if (
    (saved.version !== 1 && saved.version !== 2 && saved.version !== 3) ||
    !Number.isSafeInteger(saved.nextId) ||
    saved.nextId < 1 ||
    !Array.isArray(saved.tabs) ||
    !saved.tabs.length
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
  let discardedFile = false;
  const tabs = saved.tabs.map((tab) => {
    const result: WorkspaceSnapshotBase["tabs"][number] = { ...tab };
    if (
      saved.version >= 2 &&
      "table" in result &&
      !restoreTablePage(result.table, result.doc, result.binding)
    ) {
      discardedTable = true;
      delete result.table;
    }
    if (
      "file" in result &&
      (saved.version !== 3 ||
        !validSqlFileBinding(result.file) ||
        !!result.table ||
        (result.fileTitleAuto !== undefined &&
          typeof result.fileTitleAuto !== "boolean"))
    ) {
      discardedFile = true;
      delete result.file;
      delete result.fileTitleAuto;
    }
    if (
      saved.version !== 3 ||
      result.doc ||
      result.binding ||
      result.file ||
      result.table ||
      !parseDiagramTarget(result.diagram)
    )
      delete result.diagram;
    return result;
  });
  return {
    snapshot: {
      version: 3,
      nextId: saved.nextId,
      activeId: saved.activeId,
      tabs,
    },
    discardedTable,
    discardedFile,
  };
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
  private readonly documentText = new WeakMap<EditorState["doc"], string>();

  constructor(
    private readonly createState: (doc?: string) => EditorState,
    saved?: WorkspaceSnapshot | null,
  ) {
    if (saved) {
      this.nextId = saved.nextId;
      for (const tab of saved.tabs) {
        const state = this.createState(tab.doc);
        if (!tab.doc.includes("\r")) this.documentText.set(state.doc, tab.doc);
        this.tabs.push({
          id: tab.id,
          title: tab.title,
          state,
          binding: tab.binding,
          table: tab.table,
          diagram: tab.diagram,
          file: tab.file,
          fileBaseline: tab.file ? null : undefined,
          fileTitleAuto: tab.fileTitleAuto,
          // Saved before titles followed anything: an untitled tab still
          // carries the name it was given, and that is the one to replace.
          auto: tab.auto ?? DEFAULT_TITLE.test(tab.title),
        });
      }
      this.activeId = saved.activeId;
    } else this.add();
  }
  snapshot(): WorkspaceSnapshot {
    const saved = this.tabs.filter((tab) => !tab.privateSession);
    // Older readers require at least one tab. Never reuse a private title,
    // route, file binding or table filter for the blank replacement.
    if (!saved.length) {
      const id = this.activeId;
      return {
        version: 3,
        nextId: this.nextId,
        activeId: id,
        tabs: [{ id, title: "Query " + id.slice(4), doc: "", auto: true }],
      };
    }
    return {
      version: 3,
      nextId: this.nextId,
      activeId: this.active.privateSession ? saved[0].id : this.activeId,
      tabs: saved.map((tab) => {
        const doc = this.textOf(tab);
        return {
          id: tab.id,
          title: tab.title,
          doc,
          ...(tab.binding ? { binding: tab.binding } : {}),
          ...(tab.table && restoreTablePage(tab.table, doc, tab.binding)
            ? { table: tab.table }
            : {}),
          ...(tab.diagram ? { diagram: tab.diagram } : {}),
          ...(tab.file
            ? { file: tab.file, fileTitleAuto: !!tab.fileTitleAuto }
            : {}),
          auto: !!tab.auto,
        };
      }),
    };
  }
  private textOf(tab: SqlTab): string {
    const doc = tab.state.doc;
    let text = this.documentText.get(doc);
    if (text === undefined) {
      text = doc.toString();
      this.documentText.set(doc, text);
    }
    return text;
  }
  get active(): SqlTab {
    return this.tabs.find((tab) => tab.id === this.activeId)!;
  }
  get hasText(): boolean {
    return this.tabs.some((tab) => tab.state.doc.length > 0);
  }
  fileDirty(id: string): boolean {
    const tab = this.tabs.find((item) => item.id === id);
    return !!tab && this.isFileDirty(tab);
  }

  isFileDirty(tab: SqlTab): boolean {
    return !!tab.file && !tab.fileBaseline?.eq(tab.state.doc);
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
  addFile(doc: string, file: SqlFileBinding): SqlTab {
    const tab = this.add(doc, sqlFileName(file.path), false);
    tab.file = file;
    tab.fileBaseline = tab.state.doc;
    tab.fileTitleAuto = true;
    return tab;
  }
  addDiagram(target: DiagramTarget, title: string): SqlTab {
    const tab = this.add("", title, false);
    tab.diagram = target;
    return tab;
  }
  setFile(id: string, file: SqlFileBinding, savedText: string): boolean {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab || tab.table || tab.diagram) return false;
    const followName = tab.fileTitleAuto ?? !!tab.auto;
    tab.file = file;
    tab.fileBaseline =
      this.textOf(tab) === savedText
        ? tab.state.doc
        : Text.of(savedText.split("\n"));
    tab.fileTitleAuto = followName;
    tab.auto = false;
    if (followName) tab.title = sqlFileName(file.path);
    return true;
  }
  verifyFileBaseline(id: string, text: string, hash: string): boolean {
    const tab = this.tabs.find((item) => item.id === id);
    if (
      !tab?.file ||
      tab.file.savedTextHash !== hash ||
      this.textOf(tab) !== text
    )
      return false;
    tab.fileBaseline = tab.state.doc;
    return true;
  }
  activate(id: string): boolean {
    if (!this.tabs.some((tab) => tab.id === id)) return false;
    this.activeId = id;
    return true;
  }
  update(state: EditorState): void {
    const tab = this.active;
    const changed = tab.state.doc !== state.doc;
    tab.state = state;
    if (changed && tab.table && tab.table.sql !== this.textOf(tab))
      tab.table = undefined;
  }
  setText(id: string, text: string, table?: TableTabSnapshot | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) return;
    if (this.textOf(tab) !== text)
      tab.state = tab.state.update({
        changes: { from: 0, to: tab.state.doc.length, insert: text },
        selection: { anchor: text.length },
      }).state;
    tab.table = !tab.file && table && table.sql === text ? table : undefined;
  }
  setTable(id: string, table: TableTabSnapshot | null): void {
    const tab = this.tabs.find((item) => item.id === id);
    if (tab) tab.table = tab.file ? undefined : (table ?? undefined);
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
    if (tab.file) {
      tab.auto = false;
      tab.fileTitleAuto = !name;
    }
    tab.title = name || (tab.file ? sqlFileName(tab.file.path) : fallback);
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
  forgetDrafts() {
    this.closed = [];
    for (const tab of this.tabs) if (!tab.diagram) tab.privateSession = true;
  }
  restoreClosed(): SqlTab | null {
    const saved = this.closed.pop();
    if (!saved) return null;
    if (
      saved.tab.file &&
      this.tabs.some((tab) => tab.file?.path === saved.tab.file?.path)
    ) {
      const dirty = this.isFileDirty(saved.tab);
      saved.tab.title += dirty ? " (restored draft)" : " (restored copy)";
      saved.tab.auto = false;
      saved.tab.file = undefined;
      saved.tab.fileBaseline = undefined;
      saved.tab.fileTitleAuto = undefined;
    }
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
    if (!this.tabs[index].privateSession)
      this.closed.push({ tab: this.tabs[index], index });
    if (this.closed.length > 20) this.closed.shift();
    this.tabs.splice(index, 1);
    if (!this.tabs.length) this.replacementId = this.add().id;
    else if (this.activeId === id)
      this.activeId = this.tabs[Math.min(index, this.tabs.length - 1)].id;
    return true;
  }
}
