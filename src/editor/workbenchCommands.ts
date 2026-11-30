import type { PaletteCommand } from "../components/CommandPalette.vue";
import type { ConnectionProfile } from "../connections/types";
import { QUERY_HISTORY_VISIBLE } from "../features";
import type { QueryTab } from "../queries/sessions";
import { THEMES, type ThemePreference } from "../settings/preferences";
import type { VerticalMode } from "./useWorkbenchLayout";

interface WorkbenchCommandContext {
  session: Pick<QueryTab, "busy" | "profileId" | "checking" | "closing">;
  profiles: readonly ConnectionProfile[];
  desktop: boolean;
  sidebarHidden: boolean;
  verticalMode: VerticalMode;
  actions: {
    savedQueries: () => void;
    queryHistory: () => void;
    goToTable: () => void;
    recentTabs: () => void;
    addTab: () => void;
    restoreTab: () => void;
    closeTab: () => void;
    openSqlFile: () => void;
    saveSqlFile: () => void;
    saveSqlFileAs: () => void;
    runQuery: (fullDocument: boolean) => void;
    cancelQuery: () => void;
    formatSql: () => void;
    findInResults: () => void;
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
  verticalMode,
  actions,
}: WorkbenchCommandContext): PaletteCommand[] {
  return [
    { label: "Saved Queries", run: actions.savedQueries },
    ...(QUERY_HISTORY_VISIBLE
      ? [{ label: "Query History", run: actions.queryHistory }]
      : []),
    {
      label: "Go to Table",
      keywords: "schema explorer",
      keys: "Mod+O",
      run: actions.goToTable,
    },
    { label: "Recent Tabs", keys: "Mod+E", run: actions.recentTabs },
    { label: "New SQL Tab", keys: "Mod+T", run: actions.addTab },
    {
      label: "Reopen Closed Tab",
      keys: "Shift+Mod+T",
      run: actions.restoreTab,
    },
    {
      label: "Close Tab",
      keys: "Mod+W",
      run: actions.closeTab,
    },
    {
      label: "Open SQL File",
      keys: "Shift+Mod+O",
      run: actions.openSqlFile,
    },
    { label: "Save SQL File", keys: "Mod+S", run: actions.saveSqlFile },
    {
      label: "Save SQL File As",
      keys: "Shift+Mod+S",
      run: actions.saveSqlFileAs,
    },
    {
      label: "Run Query or Selection",
      keys: "Mod+Enter",
      run: () => actions.runQuery(false),
    },
    {
      label: "Run Entire Script",
      keys: "Shift+Mod+Enter",
      run: () => actions.runQuery(true),
    },
    ...(session.busy
      ? [{ label: "Cancel Query", keys: "Mod+.", run: actions.cancelQuery }]
      : []),
    { label: "Format SQL", keys: "Alt+Mod+L", run: actions.formatSql },
    { label: "Find in Results", run: actions.findInResults },
    {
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
    { label: "Settings", run: actions.settings },
    ...THEMES.map((theme) => ({
      label: `Theme · ${themeNames[theme]}`,
      run: () => actions.setTheme(theme),
    })),
    ...profiles.flatMap((profile) => [
      ...(session.profileId !== profile.id &&
      !session.checking &&
      !session.closing
        ? [
            {
              label: `Switch Connection · ${profile.name}`,
              detail: profile.host,
              run: () => actions.chooseConnection(profile.id),
            },
          ]
        : []),
      {
        label: `Session Monitor · ${profile.name}`,
        detail: profile.host,
        run: () => actions.openMonitor(profile),
      },
    ]),
  ];
}
