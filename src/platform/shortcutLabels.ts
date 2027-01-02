export function macKeyboard() {
  return (
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform)
  );
}
export const shortcutRegistry = {
  palette: { label: "Open command palette", binding: "Mod+K / Shift+Mod+P" },
  settings: { label: "Settings", binding: "Mod+," },
  tabNumber: { label: "Switch to tab 1–9", binding: "Mod+1–9" },
  previousTab: {
    label: "Previous tab",
    binding: "Shift+Mod+[ / Ctrl+Shift+Tab",
  },
  nextTab: { label: "Next tab", binding: "Shift+Mod+] / Ctrl+Tab" },
  toggleTree: { label: "Toggle connections", binding: "Shift+Mod+B" },
  queryHistory: { label: "Query history", binding: "Alt+Mod+Y" },
  savedQueries: { label: "Saved queries", binding: "Alt+Mod+S" },
  newTab: { label: "New tab", binding: "Mod+T" },
  closeTab: { label: "Close tab", binding: "Mod+W" },
  restoreTab: { label: "Reopen closed tab", binding: "Shift+Mod+T" },
  recentTabs: { label: "Recent tabs", binding: "Mod+E" },
  goToTable: { label: "Go to table", binding: "Mod+O" },
  focusSidebarSearch: {
    label: "Search connections and objects",
    binding: "Shift+Mod+F",
  },
  run: { label: "Run query or selection", binding: "Mod+Enter" },
  runAll: { label: "Run entire script", binding: "Shift+Mod+Enter" },
  cancel: { label: "Cancel query", binding: "Mod+. / Mod+F2" },
  format: { label: "Format SQL", binding: "Alt+Mod+L" },
  find: { label: "Find in editor or results", binding: "Mod+F" },
  openFile: { label: "Open SQL file", binding: "Shift+Mod+O" },
  saveFile: { label: "Save SQL file", binding: "Mod+S" },
  saveFileAs: { label: "Save SQL file as", binding: "Shift+Mod+S" },
  openData: { label: "Open table data or referenced row", binding: "Mod+B" },
  documentation: { label: "Quick documentation", binding: "Alt+Space" },
  treeMenu: { label: "Tree row menu", binding: "Shift+F10" },
  applyEdits: {
    label: "Apply table edits from the grid",
    binding: "Mod+Enter",
  },
  toggleComment: { label: "Toggle SQL comment", binding: "Mod+/" },
  complete: { label: "Show SQL completions", binding: "Ctrl+Space" },
  copy: { label: "Copy selected cells", binding: "Mod+C" },
} as const;
export const shortcuts = Object.values(shortcutRegistry).map(
  ({ label, binding }) => [label, binding] as const,
);
export function shortcutLabel(
  command: keyof typeof shortcutRegistry,
  label?: string,
) {
  const binding = keys(shortcutRegistry[command].binding);
  return label ? label + " (" + binding + ")" : binding;
}
export function keys(text: string) {
  return macKeyboard()
    ? text
        .replace(/Mod\+/g, "⌘")
        .replace(/Ctrl\+/g, "⌃")
        .replace(/Shift\+/g, "⇧")
        .replace(/Alt\+/g, "⌥")
    : text.replace(/Mod\+/g, "Ctrl+");
}
export function runningHint() {
  return `Press ${shortcutLabel("cancel").split(" / ")[0]} to stop.`;
}
export function sqlEntryHint() {
  const run = shortcutLabel("run").replace("⌘Enter", "⌘↵");
  const commands = shortcutLabel("palette").split(" / ")[0];
  return `Write SQL… (${run} to run · ${commands} for commands)`;
}
