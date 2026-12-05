import { onBeforeUnmount, onMounted } from "vue";
import { macKeyboard } from "./shortcutLabels";
import type { SqlFileAction } from "./desktop";

export interface WorkbenchShortcutActions {
  addTab: () => void;
  settings?: () => void;
  toggleTree?: () => void;
  queryHistory?: () => void;
  savedQueries?: () => void;
  stepTab?: (step: number) => void;
  selectTab?: (index: number) => void;
  restoreTab?: () => void;
  closeTab: () => void;
  closing: () => boolean;
  /** Submit the tab in front, for ⌘/Ctrl+Enter. The caller decides whether
   *  the statement may run at all; the shortcut only asks. */
  runQuery?: (fullDocument: boolean) => void;
  submitEdits?: (target: HTMLElement | null) => boolean;
  goToTable?: () => void;
  focusSidebarSearch?: () => void;
  /** ⌘E: the tabs most recently in front. */
  recentTabs?: () => void;
  commandPalette?: () => void;
  /** ⌘. or ⌘F2: cancel what the tab in front is running. */
  cancelQuery?: () => void;
  /** ⌥⌘L: format the selection, or the whole statement text. */
  formatSql?: () => void;
  /**
   * ⌘F inside the results: find in the grid. Returns false when there is no
   * grid to search, and the key keeps its usual meaning.
   */
  findInResults?: (target: HTMLElement | null) => boolean;
  openSqlFile?: () => void;
  saveSqlFile?: () => void;
  saveSqlFileAs?: () => void;
}

/**
 * The shortcut a key event asks for. Letters are read by their position on
 * the keyboard rather than the character they type, so ⌘T is ⌘T in a Russian
 * layout too, and ⌥ does not turn ⌥⌘L into ⌘¬.
 */
export type Shortcut =
  | "settings"
  | "toggleTree"
  | "queryHistory"
  | "savedQueries"
  | "nextTab"
  | "previousTab"
  | `tab${number}`
  | "newTab"
  | "closeTab"
  | "restoreTab"
  | "run"
  | "runAll"
  | "goToTable"
  | "focusSidebarSearch"
  | "recentTabs"
  | "palette"
  | "cancel"
  | "format"
  | "find"
  | "openSqlFile"
  | "saveSqlFile"
  | "saveSqlFileAs";
export function shortcutOf(
  event: Pick<
    KeyboardEvent,
    "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
  >,
  mac: boolean,
): Shortcut | null {
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    (event.code === "Tab" || event.key === "Tab")
  )
    return event.shiftKey ? "previousTab" : "nextTab";
  if (!(mac ? event.metaKey : event.ctrlKey)) return null;
  const code = event.code || "";
  const key = event.key.toLowerCase();
  const is = (letter: string) =>
    code === `Key${letter.toUpperCase()}` || (!code && key === letter);
  if (event.altKey) {
    if (event.shiftKey) return null;
    return is("l")
      ? "format"
      : is("y")
        ? "queryHistory"
        : is("s")
          ? "savedQueries"
          : null;
  }
  if (code === "Enter" || code === "NumpadEnter" || key === "enter")
    return event.shiftKey ? "runAll" : "run";
  if (event.shiftKey) {
    if (code === "BracketRight" || (!code && key === "]")) return "nextTab";
    if (code === "BracketLeft" || (!code && key === "[")) return "previousTab";
    if (is("b")) return "toggleTree";
    if (is("f")) return "focusSidebarSearch";
    if (is("p")) return "palette";
    if (is("t")) return "restoreTab";
    if (is("o")) return "openSqlFile";
    if (is("s")) return "saveSqlFileAs";
    return null;
  }
  if (code === "Comma" || key === ",") return "settings";
  const digit = (code || key).match(/^(?:Digit)?([1-9])$/);
  if (digit) return `tab${Number(digit[1])}`;
  if (is("k")) return "palette";
  if (is("t")) return "newTab";
  if (is("w")) return "closeTab";
  if (is("o")) return "goToTable";
  if (is("s")) return "saveSqlFile";
  if (is("e")) return "recentTabs";
  if (is("f")) return "find";
  if (code === "Period" || code === "F2" || key === "f2") return "cancel";
  return null;
}

export function useWorkbenchShortcuts(options: WorkbenchShortcutActions) {
  function shortcuts(event: KeyboardEvent) {
    if (event.isComposing) return;
    if ((event.target as HTMLElement | null)?.closest("dialog[open]")) return;
    const mac = macKeyboard();
    const shortcut = shortcutOf(event, mac);
    if (!shortcut) return;
    const target = event.target as HTMLElement | null;
    if (
      (shortcut === "openSqlFile" ||
        shortcut === "saveSqlFile" ||
        shortcut === "saveSqlFileAs") &&
      (target?.closest("input, textarea, select") ||
        (target?.isContentEditable && !target.closest(".cm-editor")))
    )
      return;
    // A field that submits on Enter keeps its own: the clause boxes over the
    // grid run the relation they filter, not whatever the editor holds. The
    // editor itself is a `contenteditable` rather than a field, so the
    // shortcut still reaches it where it is meant to.
    if (
      (shortcut === "run" || shortcut === "runAll") &&
      target?.closest("input, textarea, select")
    )
      return;
    if (shortcut === "run" && options.submitEdits?.(target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // ⌘F belongs to the editor, which searches its text, everywhere but
    // the results.
    if (shortcut === "find" && !options.findInResults?.(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (options.closing() || shortcut === "find") return;
    if (shortcut === "openSqlFile") return runFileAction("open");
    if (shortcut === "saveSqlFile") return runFileAction("save");
    if (shortcut === "saveSqlFileAs") return runFileAction("saveAs");
    dispatchCommand(shortcut, "keyboard");
  }
  let last: { action: Shortcut; source: string; time: number } | undefined;
  function dispatchCommand(shortcut: Shortcut, source: "native" | "keyboard") {
    if (options.closing() || document.querySelector("dialog[open]")) return;
    const time = performance.now();
    if (
      last?.action === shortcut &&
      last.source !== source &&
      time - last.time < 200
    ) {
      last = undefined;
      return;
    }
    last = { action: shortcut, source, time };
    if (shortcut === "settings") options.settings?.();
    else if (shortcut === "queryHistory") options.queryHistory?.();
    else if (shortcut === "savedQueries") options.savedQueries?.();
    else if (shortcut === "toggleTree") options.toggleTree?.();
    else if (shortcut === "nextTab" || shortcut === "previousTab")
      options.stepTab?.(shortcut === "nextTab" ? 1 : -1);
    else if (/^tab[1-9]$/.test(shortcut))
      options.selectTab?.(Number(shortcut.slice(3)) - 1);
    else if (shortcut === "newTab") options.addTab();
    else if (shortcut === "restoreTab") options.restoreTab?.();
    else if (shortcut === "run" || shortcut === "runAll")
      options.runQuery?.(shortcut === "runAll");
    else if (shortcut === "closeTab") options.closeTab();
    else if (shortcut === "goToTable") options.goToTable?.();
    else if (shortcut === "focusSidebarSearch") options.focusSidebarSearch?.();
    else if (shortcut === "recentTabs") options.recentTabs?.();
    else if (shortcut === "palette") options.commandPalette?.();
    else if (shortcut === "cancel") options.cancelQuery?.();
    else if (shortcut === "format") options.formatSql?.();
  }
  let lastFileAction = "";
  let lastFileActionAt = 0;
  function runFileAction(action: SqlFileAction) {
    if (options.closing() || document.querySelector("dialog[open]")) return;
    const focused = document.activeElement as HTMLElement | null;
    if (
      focused?.closest("input, textarea, select") ||
      (focused?.isContentEditable && !focused.closest(".cm-editor"))
    )
      return;
    const now = performance.now();
    if (lastFileAction === action && now - lastFileActionAt < 250) return;
    lastFileAction = action;
    lastFileActionAt = now;
    if (action === "open") options.openSqlFile?.();
    else if (action === "save") options.saveSqlFile?.();
    else options.saveSqlFileAs?.();
  }

  onMounted(() => window.addEventListener("keydown", shortcuts, true));
  onBeforeUnmount(() => window.removeEventListener("keydown", shortcuts, true));
  return {
    runFileAction,
    runNativeCommand: (command: Shortcut) => dispatchCommand(command, "native"),
  };
}
