import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { historyApi } from "../src/queries/history";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));
const entry = {
  id: 1,
  profileId: "profile",
  database: "analytics",
  targetKey: null,
  sqlPreview: "SELECT 1",
  sqlTruncated: false,
  startedAtMs: 1000,
  durationMs: 2,
  status: "completed",
  rowsSeen: "9007199254740993",
  errorSummary: null,
};

describe("history IPC boundary", () => {
  it("preserves numeric cursors, nullable fields and exact textual row counts", async () => {
    const payload = { entries: [entry], nextCursor: 1 };
    vi.mocked(invoke).mockResolvedValue(payload);
    expect(await historyApi.page(null, "", null)).toEqual(payload);
  });
  it("rejects a stored status outside the accepted frontend domain", async () => {
    vi.mocked(invoke).mockResolvedValue({
      entries: [{ ...entry, status: "paused" }],
      nextCursor: null,
    });
    await expect(historyApi.page(null, "", null)).rejects.toThrow(
      "Query history returned an invalid status.",
    );
  });
});
