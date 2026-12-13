import { shortcutRegistry } from "../platform/shortcutLabels";
import type { PaletteCommand } from "../components/CommandPalette.vue";
import { connectionAddress } from "../connections/kube";
import type { ConnectionProfile } from "../connections/types";
import { QUERY_HISTORY_VISIBLE } from "../features";
import type { QueryTab } from "../queries/sessions";
import { THEMES, type ThemePreference } from "../settings/preferences";
import type { VerticalMode } from "./useWorkbenchLayout";

interface WorkbenchCommandContext {
  session: Pick<QueryTab, "busy" | "profileId" | "checking" | "closing">;
  profiles: readonly ConnectionProfile[];
  desktop: boolean;
  theme: ThemePreference;
  sidebarHidden: boolean;
  verticalMode: VerticalMode;
  lineWrapping: boolean;
  actions: {
    savedQueries: () => void;
    queryHistory: () => void;
    goToTable: () => void;
    focusSidebarSearch: () => void;
    recentTabs: () => void;
    addTab: () => void;
    newConsole?: () => void;
    restoreTab: () => void;
    closeTab: () => void;
    duplicateTab: () => void;
    renameTab: () => void;
    openSqlFile: () => void;
    saveSqlFile: () => void;
    saveSqlFileAs: () => void;
    runQuery: (fullDocument: boolean) => void;
    cancelQuery: () => void;
    expandWildcard?: () => void;
    formatSql: () => void;
    findInResults: () => void;
    exportResults?: () => void;
    commitTransaction?: () => void;
    rollBackTransaction?: () => void;
    switchDatabase?: () => void;
    toggleWrap: () => void;
    toggleTree: () => void;
    toggleVertical: (panel: Exclude<VerticalMode, "split">) => void;
    transferProfiles: (action: "import" | "export") => void;
    settings: () => void;
    setTheme: (theme: ThemePreference) => void;
    chooseConnection: (id: string) => void;
    openMonitor: (profile: ConnectionProfile) => void;
  };
}

const themeNames: Record<ThemePreference, string> = {
  dark: "Dark",
  light: "Light",
  umber: "Umber",
  system: "System",
};
export function workbenchCommands({
  session,
  profiles,
  desktop,
  sidebarHidden,
  theme: selectedTheme,
  verticalMode,
  lineWrapping,
  actions,
}: WorkbenchCommandContext): PaletteCommand[] {
  const inGroup = (group: string, commands: PaletteCommand[]) =>
    commands.map((command) => ({ ...command, group }));
  return [
    ...inGroup("Navigate", [
      {
        label: "Saved queries",
        keys: shortcutRegistry.savedQueries.binding,
        run: actions.savedQueries,
      },
      ...(QUERY_HISTORY_VISIBLE
        ? [
            {
              label: "Query history",
              keys: shortcutRegistry.queryHistory.binding,
              run: actions.queryHistory,
            },
          ]
        : []),
      {
        label: "Go to table",
        keywords: "schema explorer",
        keys: shortcutRegistry.goToTable.binding,
        run: actions.goToTable,
      },
      {
        label: shortcutRegistry.focusSidebarSearch.label,
        keywords: "sidebar schema objects",
        keys: shortcutRegistry.focusSidebarSearch.binding,
        run: actions.focusSidebarSearch,
      },
      {
        label: "Recent tabs",
        keys: shortcutRegistry.recentTabs.binding,
        run: actions.recentTabs,
      },
    ]),
    ...inGroup("Tabs and files", [
      {
        label: "New SQL tab",
        keys: shortcutRegistry.newTab.binding,
        run: actions.addTab,
      },
      ...(actions.newConsole
        ? [
            {
              label: "New console on current connection",
              run: actions.newConsole,
            },
          ]
        : []),
      {
        label: "Reopen closed tab",
        keys: shortcutRegistry.restoreTab.binding,
        run: actions.restoreTab,
      },
      {
        label: "Close tab",
        keys: shortcutRegistry.closeTab.binding,
        run: actions.closeTab,
      },
      { label: "Duplicate tab", run: actions.duplicateTab },
      { label: "Rename tab", run: actions.renameTab },
      {
        label: "Open SQL file",
        keys: shortcutRegistry.openFile.binding,
        run: actions.openSqlFile,
      },
      {
        label: "Save SQL file",
        keys: shortcutRegistry.saveFile.binding,
        run: actions.saveSqlFile,
      },
      {
        label: "Save SQL file as",
        keys: shortcutRegistry.saveFileAs.binding,
        run: actions.saveSqlFileAs,
      },
    ]),
    ...inGroup("Query", [
      {
        label: "Run query or selection",
        keys: shortcutRegistry.run.binding,
        run: () => actions.runQuery(false),
      },
      {
        label: "Run entire script",
        keys: shortcutRegistry.runAll.binding,
        run: () => actions.runQuery(true),
      },
      ...(session.busy
        ? [
            {
              label: "Cancel query",
              keys: shortcutRegistry.cancel.binding,
              run: actions.cancelQuery,
            },
          ]
        : []),
      {
        label: "Format SQL",
        keys: shortcutRegistry.format.binding,
        run: actions.formatSql,
      },
      ...(actions.expandWildcard
        ? [
            {
              label: "Expand wildcard",
              keywords: "projection visible columns",
              run: actions.expandWildcard,
            },
          ]
        : []),
      { label: "Find in results", run: actions.findInResults },
      ...(actions.exportResults
        ? [
            {
              label: "Export",
              keywords: "query results loaded rows csv json",
              run: actions.exportResults,
            },
          ]
        : []),
      ...(actions.commitTransaction
        ? [{ label: "Commit transaction", run: actions.commitTransaction }]
        : []),
      ...(actions.rollBackTransaction
        ? [
            {
              label: "Roll back transaction",
              keywords: "rollback",
              run: actions.rollBackTransaction,
            },
          ]
        : []),
    ]),
    ...inGroup("View", [
      {
        keys: shortcutRegistry.toggleTree.binding,
        label: sidebarHidden ? "Show connections" : "Hide connections",
        keywords: "connection tree database explorer",
        run: actions.toggleTree,
      },
      {
        label: verticalMode === "editor" ? "Restore editor" : "Expand editor",
        keywords: "editor panel",
        run: () => actions.toggleVertical("editor"),
      },
      {
        label:
          verticalMode === "results" ? "Restore results" : "Expand results",
        keywords: "results panel",
        run: () => actions.toggleVertical("results"),
      },
      {
        label: "Toggle wrap",
        keywords: "editor line wrapping word wrap",
        detail: lineWrapping ? "Line wrapping is on" : "Line wrapping is off",
        run: actions.toggleWrap,
      },
    ]),
    ...inGroup("Connections", [
      ...(actions.switchDatabase
        ? [
            {
              label: "Switch database",
              keywords: "choose database",
              run: actions.switchDatabase,
            },
          ]
        : []),
      ...(desktop
        ? [
            {
              label: "Import connection profiles",
              run: () => actions.transferProfiles("import"),
            },
          ]
        : []),
      ...(profiles.length
        ? [
            {
              label: "Export connection profiles",
              run: () => actions.transferProfiles("export"),
            },
          ]
        : []),
    ]),
    ...inGroup("Appearance", [
      {
        label: "Settings",
        keys: shortcutRegistry.settings.binding,
        run: actions.settings,
      },
      ...THEMES.map((theme) => ({
        label: `Theme · ${themeNames[theme]}`,
        current: theme === selectedTheme,
        run: () => actions.setTheme(theme),
      })),
    ]),
    ...inGroup(
      "Profiles",
      profiles.flatMap((profile) => [
        ...(session.profileId !== profile.id &&
        !session.checking &&
        !session.closing
          ? [
              {
                label: `Switch connection · ${profile.name}`,
                detail: connectionAddress(profile),
                run: () => actions.chooseConnection(profile.id),
              },
            ]
          : []),
        {
          label: `Session monitor · ${profile.name}`,
          keywords: "database monitor",
          detail: connectionAddress(profile),
          run: () => actions.openMonitor(profile),
        },
      ]),
    ),
  ];
}
