import type { Page } from "@playwright/test";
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

/** The untyped Tauri bridge is contained here; fixture handlers stay command-specific. */
function createNativeInvoke(handlers: NativeMockHandlers) {
  return async (
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> => {
    // Tauri's window/event plugins have their own protocol, outside the app's
    // Rust generate_handler registry. UI tests do not emulate native windows.
    if (command.startsWith("plugin:")) return null;
    const handler = handlers[command as Command];
    if (!handler) throw new Error(`Missing native mock handler: ${command}`);
    // Runtime dispatch loses the name/argument correlation; the mapped type
    // checks that correlation when each fixture handler is authored.
    return (handler as (args: Record<string, unknown>) => unknown)(args);
  };
}

declare global {
  interface Window {
    __createNativeInvoke: typeof createNativeInvoke;
  }
}

/** Install before a spec's init script, whose typed handlers may close over its state. */
export async function installNativeMock(page: Page): Promise<void> {
  await page.addInitScript(
    `window.__createNativeInvoke = ${createNativeInvoke.toString()};`,
  );
}
