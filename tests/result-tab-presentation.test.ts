import { describe, expect, it } from "vitest";
import { resultTabPresentation } from "../src/queries/resultTabPresentation";
import type { ResultTab } from "../src/queries/sessions";

function tab(sql: string, overrides: Partial<ResultTab> = {}): ResultTab {
  return {
    outcome: {
      queryId: "q1",
      status: "completed",
      elapsedMs: 7,
      rowsSeen: "14",
      message: "Query completed.",
      session: {
        profileId: "p",
        engine: "postgresql",
        activity: "idle",
        transaction: "none",
        affinity: "clean",
        connected: true,
        queryId: null,
        transactionStartedAt: null,
        capabilities: [],
      },
      result: {
        resultId: "q1",
        status: "completed",
        sets: [{ columns: [], rowCount: 14 }],
        rowsRetained: 14,
        retainedBytes: 0,
        limitReason: null,
      },
      messages: [],
      messagesTruncated: false,
    },
    setIndex: 0,
    ordinal: 1,
    pinned: false,
    sql,
    startedAt: new Date(2026, 8, 27, 14, 32).getTime(),
    ...overrides,
  };
}

describe("result tab presentation", () => {
  it("reuses a pinned tab's presentation until displayed data changes", () => {
    const result = tab("SELECT * FROM users", { pinned: true });
    const before = resultTabPresentation(result);
    expect(resultTabPresentation(result)).toBe(before);
    result.outcome.result.sets[0]!.rowCount++;
    const after = resultTabPresentation(result);
    expect(after).toMatchObject({ name: "users", rows: "15 rows" });
    expect(resultTabPresentation(result)).toBe(after);
  });

  it("names a table query and shows its own rows, run time, and SQL tooltip", () => {
    const sql = 'SELECT * FROM "public"."users" WHERE active = true';
    expect(resultTabPresentation(tab(sql))).toMatchObject({
      name: "users",
      time: "14:32",
      rows: "14 rows",
      duration: "7 ms",
      partial: false,
      title: sql,
    });
  });

  it("uses a short SQL excerpt when there is no relation name", () => {
    expect(resultTabPresentation(tab("SELECT 1 + 2")).name).toBe(
      "SELECT 1 + 2",
    );
  });

  it("ignores relation words in literal text and keeps quoted relation names", () => {
    expect(
      resultTabPresentation(tab(`SELECT 'FROM fake' FROM "user's"`)).name,
    ).toBe("user's");
    expect(
      resultTabPresentation(tab("SELECT $$FROM fake$$ FROM users")).name,
    ).toBe("users");
    const clickhouse = tab(String.raw`SELECT 'it\'s FROM fake' FROM events`);
    clickhouse.outcome.session.engine = "clickhouse";
    expect(resultTabPresentation(clickhouse).name).toBe("events");
  });

  it("shows the selected set count and marks limited results as partial", () => {
    const first = tab("SELECT * FROM users; SELECT * FROM orders", {
      setIndex: 1,
      outcome: {
        ...tab("SELECT 1").outcome,
        status: "truncated",
        result: {
          ...tab("SELECT 1").outcome.result,
          status: "truncated",
          limitReason: "row_limit",
          sets: [
            { columns: [], rowCount: 14 },
            { columns: [], rowCount: 2 },
          ],
        },
      },
    });
    expect(resultTabPresentation(first)).toMatchObject({
      rows: "2 rows",
      partial: true,
    });
  });
});
