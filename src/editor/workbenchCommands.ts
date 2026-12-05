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
    restoreTab: () => void;
    closeTab: () => void;
    duplicateTab: () => void;
    renameTab: () => void;
    openSqlFile: () => void;
    saveSqlFile: () => void;
    saveSqlFileAs: () => void;
    runQuery: (fullDocument: boolean) => void;
    cancelQuery: () => void;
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
        label: "Saved Queries",
        keys: shortcutRegistry.savedQueries.binding,
        run: actions.savedQueries,
      },
      ...(QUERY_HISTORY_VISIBLE
        ? [
            {
              label: "Query History",
              keys: shortcutRegistry.queryHistory.binding,
              run: actions.queryHistory,
            },
          ]
        : []),
      {
        label: "Go to Table",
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
        label: "Recent Tabs",
        keys: shortcutRegistry.recentTabs.binding,
        run: actions.recentTabs,
      },
    ]),
    ...inGroup("Tabs and files", [
      {
        label: "New SQL Tab",
        keys: shortcutRegistry.newTab.binding,
        run: actions.addTab,
      },
      {
        label: "Reopen Closed Tab",
        keys: shortcutRegistry.restoreTab.binding,
        run: actions.restoreTab,
      },
      {
        label: "Close Tab",
        keys: shortcutRegistry.closeTab.binding,
        run: actions.closeTab,
      },
      { label: "Duplicate Tab", run: actions.duplicateTab },
      { label: "Rename Tab", run: actions.renameTab },
      {
        label: "Open SQL File",
        keys: shortcutRegistry.openFile.binding,
        run: actions.openSqlFile,
      },
      {
        label: "Save SQL File",
        keys: shortcutRegistry.saveFile.binding,
        run: actions.saveSqlFile,
      },
      {
        label: "Save SQL File As",
        keys: shortcutRegistry.saveFileAs.binding,
        run: actions.saveSqlFileAs,
      },
    ]),
    ...inGroup("Query", [
      {
        label: "Run Query or Selection",
        keys: shortcutRegistry.run.binding,
        run: () => actions.runQuery(false),
      },
      {
        label: "Run Entire Script",
        keys: shortcutRegistry.runAll.binding,
        run: () => actions.runQuery(true),
      },
      ...(session.busy
        ? [
            {
              label: "Cancel Query",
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
      { label: "Find in Results", run: actions.findInResults },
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
        ? [{ label: "Commit Transaction", run: actions.commitTransaction }]
        : []),
      ...(actions.rollBackTransaction
        ? [
            {
              label: "Roll Back Transaction",
              keywords: "rollback",
              run: actions.rollBackTransaction,
            },
          ]
        : []),
    ]),
    ...inGroup("View", [
      {
        keys: shortcutRegistry.toggleTree.binding,
        label: sidebarHidden ? "Show Connection Tree" : "Hide Connection Tree",
        run: actions.toggleTree,
      },
      {
        label:
          verticalMode === "editor"
            ? "Restore Editor Panel"
            : "Expand Editor Panel",
        run: () => actions.toggleVertical("editor"),
      },
      {
        label:
          verticalMode === "results"
            ? "Restore Results Panel"
            : "Expand Results Panel",
        run: () => actions.toggleVertical("results"),
      },
      {
        label: "Toggle Wrap",
        keywords: "editor line wrapping word wrap",
        detail: lineWrapping ? "Line wrapping is on" : "Line wrapping is off",
        run: actions.toggleWrap,
      },
    ]),
    ...inGroup("Connections", [
      ...(actions.switchDatabase
        ? [
            {
              label: "Switch Database",
              keywords: "choose database",
              run: actions.switchDatabase,
            },
          ]
        : []),
      ...(desktop
        ? [
            {
              label: "Import Connection Profiles",
              run: () => actions.transferProfiles("import"),
            },
          ]
        : []),
      ...(profiles.length
        ? [
            {
              label: "Export Connection Profiles",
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
                label: `Switch Connection · ${profile.name}`,
                detail: connectionAddress(profile),
                run: () => actions.chooseConnection(profile.id),
              },
            ]
          : []),
        {
          label: `Session Monitor · ${profile.name}`,
          detail: connectionAddress(profile),
          run: () => actions.openMonitor(profile),
        },
      ]),
    ),
  ];
}
