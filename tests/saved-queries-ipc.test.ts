import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  savedQueriesApi,
  type SavedQueryDraft,
  type SavedQuerySummary,
} from "../src/queries/savedQueries";
import type { CommandArgs, CommandResult } from "../src/ipc/commands";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
const draft: SavedQueryDraft = {
  id: null,
  name: "Daily count",
  sql: "SELECT 1;",
  profileId: null,
  targetKey: null,
  database: "",
};
const saved: SavedQuerySummary = {
  id: "saved-id",
  name: "Daily count",
  profileId: null,
  targetKey: null,
  database: "",
  sqlPreview: "SELECT 1;",
  sqlTruncated: false,
  createdAtMs: 1000,
  updatedAtMs: 1000,
};
beforeEach(() => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockReset();
});
describe("saved queries IPC boundary", () => {
  it("passes list scope and literal search text and returns nullable target metadata", async () => {
    vi.mocked(invoke).mockResolvedValue([saved]);
    expect(await savedQueriesApi.list(null, "100%_count")).toEqual([saved]);
    expect(invoke).toHaveBeenCalledWith("saved_query_list", {
      profileId: null,
      filter: "100%_count",
    });
  });
  it("sends the original route and SQL unchanged when saving", async () => {
    vi.mocked(invoke).mockResolvedValue(saved);
    expect(await savedQueriesApi.save(draft)).toEqual(saved);
    expect(invoke).toHaveBeenCalledWith("saved_query_save", { draft });
  });
  it("retrieves full SQL and deletes by saved query identifier", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce("SELECT full_text;")
      .mockResolvedValueOnce(null);
    expect(await savedQueriesApi.sql("saved-id")).toBe("SELECT full_text;");
    await savedQueriesApi.delete("saved-id");
    expect(invoke).toHaveBeenNthCalledWith(1, "saved_query_sql", {
      id: "saved-id",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "saved_query_delete", {
      id: "saved-id",
    });
  });
  it("refuses every operation outside the desktop application", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    for (const operation of [
      () => savedQueriesApi.list(null, ""),
      () => savedQueriesApi.sql("id"),
      () => savedQueriesApi.save(draft),
      () => savedQueriesApi.delete("id"),
    ]) {
      await expect(operation()).rejects.toThrow(
        "Saved queries are available in the desktop app.",
      );
    }
    expect(invoke).not.toHaveBeenCalled();
  });
  it("keeps handwritten fields aligned with the registered Rust contract", () => {
    expectTypeOf<CommandResult<"saved_query_list">>().toEqualTypeOf<
      SavedQuerySummary[]
    >();
    expectTypeOf<SavedQueryDraft>().toEqualTypeOf<
      CommandArgs<"saved_query_save">["draft"]
    >();
  });
});
