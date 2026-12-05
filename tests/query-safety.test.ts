import { warningText } from "../src/queries/safety";
import { describe, expect, it, vi } from "vitest";
import { QuerySessions, type QueryApi } from "../src/queries/sessions";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture() {
  const approval = deferred<"safe" | "confirmed" | false>();
  const authorize = vi.fn(() => approval.promise);
  const statements: { sql: string; confirmed?: boolean }[] = [];
  const api: QueryApi = {
    execute: async (
      _tab,
      profileId,
      queryId,
      sql,
      _database,
      _read,
      confirmed,
    ) => {
      statements.push({ sql, confirmed });
      return {
        queryId,
        status: "completed",
        elapsedMs: 1,
        rowsSeen: "0",
        message: "Query completed.",
        messages: [],
        messagesTruncated: false,
        session: {
          profileId,
          engine: "postgresql",
          activity: "idle",
          transaction: sql === "BEGIN" ? "active" : "none",
          affinity: "clean",
          connected: true,
          queryId: null,
          transactionStartedAt: null,
          capabilities: [],
        },
        result: {
          resultId: queryId,
          status: "completed",
          sets: [],
          rowsRetained: 0,
          retainedBytes: 0,
          limitReason: null,
        },
      };
    },
    cancel: async () => {},
    snapshot: async () => null,
    reconnect: async () => {
      throw new Error("No lost session");
    },
    close: async () => {},
    closeAll: async () => {},
    resultDescriptor: async () => {
      throw new Error("No results");
    },
    setResultActive: async () => {},
  };
  let sequence = 0;
  const sessions = new QuerySessions(
    api,
    () => `query-${++sequence}`,
    authorize,
  );
  sessions.select("tab", "profile", "app");
  return { sessions, approval, authorize, statements };
}

describe("dangerous query confirmation", () => {
  it("waits before BEGIN and leaves the session untouched when cancelled", async () => {
    const { sessions, approval, statements } = fixture();
    sessions.setTransactionMode("tab", "manual");
    const run = sessions.run("tab", "DELETE FROM users");
    expect(statements).toEqual([]);
    approval.resolve(false);
    await run;
    expect(statements).toEqual([]);
    expect(sessions.get("tab").bound).toBe(false);
    expect(sessions.get("tab").error).toBe("");
  });

  it("approves only the captured SQL once, including in manual mode", async () => {
    const { sessions, approval, authorize, statements } = fixture();
    sessions.setTransactionMode("tab", "manual");
    const run = sessions.run("tab", "TRUNCATE users");
    await sessions.run("tab", "DROP TABLE users");
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(statements).toEqual([]);
    approval.resolve("confirmed");
    await run;
    expect(statements).toEqual([
      { sql: "BEGIN", confirmed: undefined },
      { sql: "TRUNCATE users", confirmed: true },
    ]);
  });

  it.each(["commit", "rollback"] as const)(
    "blocks %s while a statement is awaiting approval",
    async (action) => {
      const { sessions, approval, authorize, statements } = fixture();
      authorize.mockResolvedValueOnce("safe");
      await sessions.run("tab", "BEGIN");
      const run = sessions.run("tab", "DELETE FROM users");
      expect(await sessions.transaction("tab", action)).toBe(false);
      approval.resolve(false);
      await run;
      expect(statements.map(({ sql }) => sql)).toEqual(["BEGIN"]);
      expect(sessions.get("tab").snapshot?.transaction).toBe("active");
    },
  );

  it.each(["close", "rebind"])(
    "discards approval after a tab %s",
    async (action) => {
      const { sessions, approval, statements } = fixture();
      const run = sessions.run("tab", "DROP TABLE users");
      if (action === "close") await sessions.close("tab");
      else await sessions.rebind("tab", "other", "other_db");
      approval.resolve("confirmed");
      await run;
      expect(statements).toEqual([]);
      if (action === "close") expect(sessions.states.tab).toBeUndefined();
    },
  );

  it("does not run when the safety check fails", async () => {
    const { sessions, authorize, statements } = fixture();
    authorize.mockRejectedValueOnce(new Error("Safety check unavailable"));
    await sessions.run("tab", "DELETE FROM users");
    expect(statements).toEqual([]);
    expect(sessions.get("tab").error).toContain("Nothing was run");
  });

  it("never reuses an earlier approval for the next run", async () => {
    const { sessions, approval, authorize, statements } = fixture();
    approval.resolve("confirmed");
    await sessions.run("tab", "DROP TABLE users");
    authorize.mockResolvedValueOnce(false);
    await sessions.run("tab", "DELETE FROM accounts");
    expect(statements).toEqual([{ sql: "DROP TABLE users", confirmed: true }]);
  });

  it("returns no outcome on refusal while keeping the previous result visible", async () => {
    const { sessions, approval, authorize } = fixture();
    approval.resolve("safe");
    const previous = await sessions.run("tab", "SELECT 1");
    expect(previous?.status).toBe("completed");
    authorize.mockRejectedValueOnce(new Error("Unavailable"));
    expect(await sessions.run("tab", "DELETE FROM users")).toBeUndefined();
    expect(sessions.get("tab").latestExecution).toBe(previous);
  });
});

it("names a dropped column or partition in words", () => {
  expect(warningText.alterDrop).toBe(
    "ALTER TABLE … DROP deletes a column or partition together with its data.",
  );
});
