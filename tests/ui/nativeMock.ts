import type { Page } from "@playwright/test";
import type { Channel } from "@tauri-apps/api/core";
import type { EventTarget } from "@tauri-apps/api/event";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import type { ConnectionProfile } from "../../src/ipc/generated/ConnectionProfile";
import type {
  Command,
  CommandArgs,
  CommandResult,
} from "../../src/ipc/commands";

export type NativeMockHandlers = {
  [C in Command]?: (
    args: CommandArgs<C>,
  ) => CommandResult<C> | Promise<CommandResult<C>>;
};

// Tauri invokes these plugins directly, outside the app's Rust command registry.
interface NativePluginContract {
  "plugin:event|listen": {
    args: { event: string; target: EventTarget; handler: number };
    result: number;
  };
  "plugin:event|unlisten": {
    args: { event: string; eventId: number };
    result: void;
  };
  "plugin:updater|check": {
    args: {
      headers?: [string, string][];
      timeout?: number;
      proxy?: string;
      target?: string;
    };
    result: ConstructorParameters<typeof Update>[0] | null;
  };
  "plugin:updater|download": {
    args: {
      rid: number;
      onEvent: Channel<DownloadEvent>;
      headers?: [string, string][];
      timeout?: number;
    };
    result: number;
  };
  "plugin:updater|install": {
    args: {
      updateRid: number;
      bytesRid: number;
      restartAfterInstall?: boolean;
    };
    result: void;
  };
}

type NativePlugin = keyof NativePluginContract;
type NativePluginHandlers = {
  [C in NativePlugin]?: (
    args: NativePluginContract[C]["args"],
  ) =>
    | NativePluginContract[C]["result"]
    | Promise<NativePluginContract[C]["result"]>;
};

export type NativeInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

interface NativeMockOptions {
  plugins?: NativePluginHandlers;
  onInvoke?: (command: string, args: Record<string, unknown>) => void;
  fallback?: NativeInvoke;
}

export const nativeProfileDefaults = {
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  databases: [] as string[],
  folder: "",
  hasPassword: false,
  hasSshPassphrase: false,
  historyEnabled: true,
  readOnly: false,
  ssh: null,
  targetKey: "",
} satisfies Partial<ConnectionProfile>;

/** The untyped Tauri bridge is contained here; fixture handlers stay command-specific. */
function createNativeInvoke(
  handlers: NativeMockHandlers,
  { plugins, onInvoke, fallback }: NativeMockOptions = {},
): NativeInvoke {
  const diagnostics = ({
    tabCount,
  }: CommandArgs<"editor_ready">): CommandResult<"editor_ready"> => ({
    pid: 1,
    windowShownMs: 0,
    editorReadyMs: null,
    mainRssBytes: 0,
    mainFootprintBytes: null,
    helperRssBytes: null,
    helperFootprintBytes: null,
    helperProcesses: null,
    memoryNote: "",
    tabCount,
    diagnosticEnabled: false,
    nativeElapsedMs: 0,
    nativeStartedAtUnixMs: 0,
    windowShownAtUnixMs: null,
    editorReadyAtUnixMs: null,
    processSpawnToNativeMainMs: null,
    processSpawnToWindowShownMs: null,
    processSpawnToEditorReadyMs: null,
    startupTimeOrigin: "",
    platform: "macos",
    architecture: "aarch64",
    appVersion: "",
  });
  const defaults: NativeMockHandlers = {
    editor_ready: diagnostics,
    diagnostics_snapshot: diagnostics,
    app_updates_enabled: () => false,
    query_history_retention: ({ days }) => days ?? 90,
    set_result_limits: () => {},
    close_session: () => {},
    close_session_keep_results: () => {},
    close_all_sessions: () => {},
    set_result_active: () => {},
    release_result: () => {},
  };
  return async (command, args = {}) => {
    onInvoke?.(command, args);
    const isPlugin = command.startsWith("plugin:");
    const handler = isPlugin
      ? plugins?.[command as NativePlugin]
      : (handlers[command as Command] ??
        (fallback ? undefined : defaults[command as Command]));
    // Runtime dispatch loses the name/argument correlation; the mapped type
    // checks that correlation when each fixture handler is authored.
    if (handler)
      return (handler as (args: Record<string, unknown>) => unknown)(args);
    if (fallback) return fallback(command, args);
    if (isPlugin) return null;
    throw new Error(`Missing native mock handler: ${command}`);
  };
}

declare global {
  interface Window {
    __createNativeInvoke: typeof createNativeInvoke;
    __nativeProfileDefaults: typeof nativeProfileDefaults;
  }
}

/** Install the bridge and its fixture together so setup order is deterministic. */
export async function installNativeMock<Args extends [] | [unknown]>(
  page: Page,
  fixture: (...args: Args) => void,
  ...args: Args
): Promise<void> {
  await page.addInitScript({
    content: `window.__createNativeInvoke = ${createNativeInvoke.toString()};
     window.__nativeProfileDefaults = ${JSON.stringify(nativeProfileDefaults)};
     (${fixture.toString()})(...${JSON.stringify(args)});`,
  });
}
