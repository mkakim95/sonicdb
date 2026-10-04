import { invoke } from "@tauri-apps/api/core";
import type { CommandContract } from "./generated/commands";

export type Command = keyof CommandContract;
export type CommandArgs<C extends Command> = CommandContract[C]["args"];
export type CommandResult<C extends Command> = CommandContract[C]["result"];

type Arguments<C extends Command> =
  {} extends CommandArgs<C> ? [args?: CommandArgs<C>] : [args: CommandArgs<C>];

/** Command names, wire arguments and responses come from registered Rust signatures. */
export function invokeCommand<C extends Command>(
  command: C,
  ...args: Arguments<NoInfer<C>>
): Promise<CommandResult<C>> {
  return invoke<CommandResult<C>>(command, args[0]);
}
