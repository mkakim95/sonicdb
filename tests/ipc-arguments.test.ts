import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { invokeCommand } from "../src/ipc/commands";
import type { CommandArgs, CommandResult } from "../src/ipc/commands";
import type { NativeMockHandlers } from "./ui/nativeMock";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// These calls are compiled, never executed. Removing the argument/result
// constraint makes an @ts-expect-error unused and fails typecheck:tests.
function rejectedContracts() {
  // @ts-expect-error The command name is registered in Rust.
  invokeCommand("missing_command");
  // @ts-expect-error Required arguments cannot be omitted.
  invokeCommand("result_descriptor");
  // @ts-expect-error Wire arguments use camelCase.
  invokeCommand("result_descriptor", { result_id: "result" });
  // @ts-expect-error A result identifier is a string.
  invokeCommand("result_descriptor", { resultId: 1 });
  // @ts-expect-error No-argument commands do not accept invented fields.
  invokeCommand("list_connections", { profileId: "profile" });
  // @ts-expect-error Null is not allowed for a required tab identifier.
  invokeCommand("session_snapshot", { tabId: null });
  invokeCommand("result_row_version", {
    tabId: "tab",
    resultId: "result",
    nodeId: "node",
    // @ts-expect-error Row indexes are JSON numbers, not exact-value strings.
    row: "0",
  });
  invokeCommand("metadata_object_sql", {
    profileId: "fixture",
    nodeId: "fixture-node",
    // @ts-expect-error An action is create, edit or drop.
    action: "execute",
    createKind: null,
  });
  // @ts-expect-error A script request always names its action.
  invokeCommand("metadata_object_sql", { profileId: "p", nodeId: "n" });
  const handlers: NativeMockHandlers = {
    // @ts-expect-error A response fixture must include every wire field.
    result_progress: () => ({ resultId: "result" }),
  };
  // @ts-expect-error Rust serializes exact row counts as text.
  const rowsSeen: CommandResult<"execute_query">["rowsSeen"] = 12;
  void handlers;
  void rowsSeen;
}
void rejectedContracts;

describe("typed IPC arguments", () => {
  it("preserves omitted optional parameters and explicit nulls", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    await invokeCommand("query_history_page", { filter: null, before: null });
    expect(invoke).toHaveBeenLastCalledWith("query_history_page", {
      filter: null,
      before: null,
    });
    await invokeCommand("list_connections");
    expect(invoke).toHaveBeenLastCalledWith("list_connections", undefined);
  });
  it("types an object action independently of execution", async () => {
    const args: CommandArgs<"metadata_object_sql"> = {
      profileId: "fixture",
      nodeId: "fixture-node",
      action: "drop",
      createKind: null,
    };
    expect(args.action).toBe("drop");
    expectTypeOf<CommandResult<"metadata_object_sql">>().toEqualTypeOf<{
      sql: string;
      title: string;
      database: string;
    }>();
    expectTypeOf<CommandResult<"metadata_object_definition">>().toEqualTypeOf<
      CommandResult<"metadata_object_sql">
    >();
    vi.mocked(invoke).mockResolvedValue({ sql: "", title: "", database: "" });
    await invokeCommand("metadata_object_sql", args);
    expect(invoke).toHaveBeenLastCalledWith("metadata_object_sql", args);
    // Existing search arguments keep their names and gain the new flag.
    await invokeCommand("metadata_search", {
      profileId: "fixture",
      term: "lo",
      relationsOnly: true,
    });
    expect(invoke).toHaveBeenLastCalledWith("metadata_search", {
      profileId: "fixture",
      term: "lo",
      relationsOnly: true,
    });
  });
  it("keeps command-specific response and numeric argument types", () => {
    expectTypeOf<CommandArgs<"query_history_sql">>().toEqualTypeOf<{
      id: number;
    }>();
    expectTypeOf<CommandResult<"query_history_sql">>().toEqualTypeOf<string>();
    expectTypeOf<CommandResult<"session_snapshot">>().toBeNullable();
  });
});
