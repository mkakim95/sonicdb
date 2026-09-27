import { describe, expect, it, vi } from "vitest";
import {
  profileHasHistory,
  QueryHistory,
  type HistoryApi,
  type HistoryEntry,
  type HistoryPage,
} from "../src/queries/history";

const entry = (id: number, sql: string): HistoryEntry => ({
  id,
  profileId: "p",
  database: "app",
  sqlPreview: sql,
  sqlTruncated: false,
  startedAtMs: 1_757_000_000_000 + id,
  durationMs: 4,
  status: "completed",
  rowsSeen: "1",
  errorSummary: null,
});

function api(pages: HistoryPage[]): HistoryApi & {
  page: ReturnType<typeof vi.fn>;
  sql: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
} {
  const queue = [...pages];
  return {
    page: vi.fn(async () => queue.shift() ?? { entries: [], nextCursor: null }),
    sql: vi.fn(async (id: number) => `SELECT full text of ${id}`),
    clear: vi.fn(async () => 2),
  };
}

describe("the query history a dialog shows", () => {
  it("keeps the order it was given and asks for the next page with the cursor", async () => {
    const source = api([
      { entries: [entry(9, "SELECT 9"), entry(8, "SELECT 8")], nextCursor: 8 },
      { entries: [entry(7, "SELECT 7")], nextCursor: null },
    ]);
    const history = new QueryHistory(source);

    await history.load("p", "");
    expect(source.page).toHaveBeenCalledWith("p", "", null);
    expect(history.state.entries.map((e) => e.id)).toEqual([9, 8]);
    expect(history.state.nextCursor).toBe(8);
    expect(history.state.loading).toBe(false);

    await history.more();
    // The same scope, continued from the cursor the first page returned.
    expect(source.page).toHaveBeenLastCalledWith("p", "", 8);
    expect(history.state.entries.map((e) => e.id)).toEqual([9, 8, 7]);
    expect(history.state.nextCursor).toBeNull();

    // Nothing more to ask for: the button that calls this is gone, and a
    // stray call must not refetch the first page on top of the list.
    await history.more();
    expect(source.page).toHaveBeenCalledTimes(2);
  });

  it("replaces the list when the scope changes rather than appending to it", async () => {
    const source = api([
      { entries: [entry(9, "SELECT 9")], nextCursor: 9 },
      { entries: [entry(4, "SELECT äpfel")], nextCursor: null },
    ]);
    const history = new QueryHistory(source);
    await history.load(null, "");
    await history.load("p", "äpfel");
    expect(source.page).toHaveBeenLastCalledWith("p", "äpfel", null);
    expect(history.state.entries.map((e) => e.id)).toEqual([4]);
    expect(history.state.scope).toEqual({ profileId: "p", filter: "äpfel" });
  });

  it("drops a superseded response instead of showing it under a newer filter", async () => {
    const slow: HistoryPage = {
      entries: [entry(1, "SELECT stale")],
      nextCursor: 1,
    };
    const fresh: HistoryPage = {
      entries: [entry(2, "SELECT fresh")],
      nextCursor: null,
    };
    let release = (_: HistoryPage) => {};
    const source: HistoryApi = {
      page: vi
        .fn()
        .mockImplementationOnce(
          () => new Promise<HistoryPage>((resolve) => (release = resolve)),
        )
        .mockResolvedValueOnce(fresh),
      sql: vi.fn(),
      clear: vi.fn(),
    };
    const history = new QueryHistory(source);

    const first = history.load("p", "sta");
    const second = history.load("p", "fre");
    release(slow);
    await Promise.all([first, second]);

    expect(history.state.entries.map((e) => e.sqlPreview)).toEqual([
      "SELECT fresh",
    ]);
    expect(history.state.nextCursor).toBeNull();
    expect(history.state.loading).toBe(false);
  });

  it("reports a storage failure instead of an empty history", async () => {
    const source: HistoryApi = {
      page: vi.fn().mockRejectedValue("Query history is unavailable."),
      sql: vi.fn(),
      clear: vi.fn(),
    };
    const history = new QueryHistory(source);
    await history.load(null, "");
    expect(history.state.error).toBe("Query history is unavailable.");
    expect(history.state.entries).toEqual([]);
    expect(history.state.loading).toBe(false);

    // A later load that works clears the message rather than stacking under it.
    (source.page as ReturnType<typeof vi.fn>).mockResolvedValue({
      entries: [entry(3, "SELECT 3")],
      nextCursor: null,
    });
    await history.load(null, "");
    expect(history.state.error).toBe("");
    expect(history.state.entries).toHaveLength(1);
  });

  it("clears a scope and shows what is left, not what was there", async () => {
    const source = api([
      { entries: [entry(9, "SELECT 9")], nextCursor: null },
      { entries: [], nextCursor: null },
    ]);
    const history = new QueryHistory(source);
    await history.load("p", "");
    await history.clear("p");
    expect(source.clear).toHaveBeenCalledWith("p");
    expect(history.state.entries).toEqual([]);
    expect(source.page).toHaveBeenCalledTimes(2);
  });

  it("fetches the full statement by id, never the preview", async () => {
    const source = api([
      { entries: [entry(9, "SELECT 9…")], nextCursor: null },
    ]);
    const history = new QueryHistory(source);
    await history.load("p", "");
    expect(await history.sql(9)).toBe("SELECT full text of 9");
    expect(source.sql).toHaveBeenCalledWith(9);
  });

  it("asks whether a profile has anything before offering to clear it", async () => {
    const empty = api([{ entries: [], nextCursor: null }]);
    expect(await profileHasHistory(empty, "p")).toBe(false);
    const filled = api([{ entries: [entry(1, "SELECT 1")], nextCursor: null }]);
    expect(await profileHasHistory(filled, "p")).toBe(true);
    expect(filled.page).toHaveBeenCalledWith("p", "", null);
  });
});
