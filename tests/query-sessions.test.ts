import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { QuerySessions, selectedSql } from "../src/queries/sessions";
const snapshot = {
  profileId: "p",
  engine: "postgresql",
  activity: "idle",
  transaction: "active",
  affinity: "dirty",
  connected: true,
  queryId: null,
  transactionStartedAt: 1,
  capabilities: [],
} as const;
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const execution = deferred<any>();
  const api = {
    execute: vi.fn(() => execution.promise),
    cancel: vi.fn(async () => {}),
    snapshot: vi.fn(async () => snapshot),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
    resultDescriptor: vi.fn(async (_id: string) => null as any),
    setResultActive: vi.fn(async (_id: string, _active: boolean) => {}),
    releaseResult: vi.fn(async (_id: string) => {}),
    closeKeepingResults: vi.fn(async (_id: string) => {}),
  };
  let sequence = 0;
  return {
    execution,
    api,
    sessions: new QuerySessions(api, () => `query-${++sequence}`),
  };
}
describe("query session ownership", () => {
  it("runs manual statements inside BEGIN and keeps the visible result on Commit", async () => {
    const { sessions, api } = fixture();
    let transaction: "none" | "active" = "none";
    api.execute.mockImplementation(async (_tab, _profile, queryId, sql) => {
      if (sql === "BEGIN") transaction = "active";
      if (sql === "COMMIT") transaction = "none";
      return {
        queryId,
        status: "completed",
        session: { ...snapshot, transaction },
        result: {
          resultId: queryId,
          status: "completed",
          sets: sql.startsWith("select") ? [{ columns: [], rowCount: 1 }] : [],
        },
      };
    });
    sessions.select("a", "p");
    expect(sessions.setTransactionMode("a", "manual")).toBe(true);
    await sessions.run("a", "select 1");
    expect(api.execute.mock.calls.map((call) => call[3])).toEqual([
      "BEGIN",
      "select 1",
    ]);
    const visible = sessions.get("a").outcome;
    expect(await sessions.transaction("a", "commit")).toBe(true);
    expect(sessions.get("a").outcome).toBe(visible);
    expect(sessions.get("a").transactionMode).toBe("manual");
    await sessions.run("a", "select 2");
    expect(api.execute.mock.calls.map((call) => call[3])).toEqual([
      "BEGIN",
      "select 1",
      "COMMIT",
      "BEGIN",
      "select 2",
    ]);
  });

  it("requires settling an open transaction before selecting Auto", async () => {
    const { sessions } = fixture();
    sessions.select("a", "p");
    sessions.get("a").snapshot = snapshot;
    expect(sessions.setTransactionMode("a", "auto")).toBe(false);
    expect(sessions.get("a").error).toMatch(/Commit or roll back/);
  });
  it("executes selection exactly, otherwise only the statement under the cursor", () => {
    expect(
      selectedSql(
        EditorState.create({
          doc: "select 1; select 2",
          selection: { anchor: 10, head: 18 },
        }),
      ),
    ).toBe("select 2");
    expect(
      selectedSql(
        EditorState.create({
          doc: "SELECT 1;\nDELETE FROM important;",
          selection: { anchor: 3 },
        }),
      ),
    ).toBe("SELECT 1;");
  });
  it("binds only on run and prevents profile switch and overlapping run", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    expect(sessions.needsProtection("a")).toBe(false);
    const run = sessions.run("a", "select 1");
    sessions.select("a", "other");
    void sessions.run("a", "select 2");
    expect(sessions.get("a").profileId).toBe("p");
    expect(api.execute).toHaveBeenCalledTimes(1);
    expect(sessions.get("b").busy).toBe(false);
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
    });
    await run;
    expect(sessions.needsProtection("a")).toBe(true);
  });
  it("retries early cancellation after reservation and waits before removing a tab", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    const run = sessions.run("a", "begin");
    const closing = sessions.close("a");
    await Promise.resolve();
    expect(api.cancel).toHaveBeenCalledWith("a", "query-1");
    expect(api.close).not.toHaveBeenCalled();
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    await sessions.poll("a");
    expect(api.cancel).toHaveBeenCalledTimes(2);
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
    });
    await run;
    await closing;
    expect(api.close).toHaveBeenCalledWith("a");
    expect(sessions.needsProtection("a")).toBe(false);
  });
  it("duplicate close requests await the same cleanup", async () => {
    const { sessions, api } = fixture();
    const cleanup = deferred<void>();
    api.close.mockReturnValue(cleanup.promise);
    sessions.select("a", "p");
    const first = sessions.close("a");
    let finished = false;
    const second = sessions.close("a").then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);
    cleanup.resolve();
    await Promise.all([first, second]);
    expect(api.close).toHaveBeenCalledTimes(1);
  });
  it("late cancellation failure cannot overwrite the next query", async () => {
    const { sessions, api, execution } = fixture();
    const cancellation = deferred<void>();
    api.cancel.mockReturnValue(cancellation.promise);
    sessions.select("a", "p");
    const first = sessions.run("a", "select 1");
    const cancel = sessions.cancel("a");
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
    });
    await first;
    const next = deferred<any>();
    api.execute.mockReturnValue(next.promise);
    const second = sessions.run("a", "select 2");
    cancellation.reject(new Error("old cancellation failed"));
    await cancel;
    expect(sessions.get("a").error).toBe("");
    next.resolve({
      queryId: "query-2",
      session: snapshot,
      status: "completed",
    });
    await second;
  });
  it("late snapshots cannot overwrite completed state", async () => {
    const { sessions, api, execution } = fixture();
    const delayed = deferred<any>();
    api.snapshot.mockReturnValue(delayed.promise);
    sessions.select("a", "p");
    const run = sessions.run("a", "begin");
    const poll = sessions.poll("a");
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
    });
    await run;
    delayed.resolve({ ...snapshot, activity: "running" });
    await poll;
    expect(sessions.get("a").snapshot?.activity).toBe("idle");
  });
});

describe("server-confirmed session context", () => {
  it("keeps each tab's confirmed search_path and database to itself, and drops them on disconnect", async () => {
    const { sessions, api } = fixture();
    api.execute.mockImplementation(async (tab, _profile, queryId, sql) => ({
      queryId,
      status: "completed",
      session: {
        ...snapshot,
        transaction: "none",
        connected: sql !== "lost",
        searchPath: tab === "a" ? ["sales", "public"] : ["public"],
        currentDatabase: tab === "a" ? "analytics" : "default",
      },
      result: { resultId: queryId, status: "completed", sets: [] },
    }));
    sessions.select("a", "p");
    sessions.select("b", "p");
    await sessions.run("a", "SET search_path TO sales, public");
    await sessions.run("b", "SELECT 1");
    expect(sessions.get("a").snapshot).toMatchObject({
      searchPath: ["sales", "public"],
      currentDatabase: "analytics",
    });
    expect(sessions.get("b").snapshot).toMatchObject({
      searchPath: ["public"],
      currentDatabase: "default",
    });
    // Text that has not run changes nothing the server confirmed.
    expect(api.execute).toHaveBeenCalledTimes(2);
  });
});

describe("result visibility", () => {
  it("keeps the grid after a failed command and records that command's error", async () => {
    const { sessions, api } = fixture();
    api.execute.mockImplementation(async (_tab, _profile, queryId, sql) => ({
      queryId,
      status: sql === "select 1" ? "completed" : "failed",
      message: sql === "select 1" ? "Done" : "Bad column",
      messages:
        sql === "select 1"
          ? []
          : [{ kind: "error", text: "Bad column", position: 8 }],
      session: { ...snapshot, transaction: "none" },
      result: {
        resultId: queryId,
        status: sql === "select 1" ? "completed" : "failed",
        sets: sql === "select 1" ? [{ columns: [], rowCount: 1 }] : [],
      },
    }));
    sessions.select("a", "p");
    await sessions.run("a", "select 1");
    const visible = sessions.get("a").outcome;
    await sessions.run("a", "select bad_name");
    expect(sessions.get("a").outcome).toBe(visible);
    expect(sessions.get("a").latestExecution?.status).toBe("failed");
    expect(sessions.get("a").latestExecution?.messages[0]?.text).toBe(
      "Bad column",
    );
    expect(api.releaseResult).toHaveBeenCalledWith("query-2");
    expect(api.releaseResult).not.toHaveBeenCalledWith("query-1");
    api.execute.mockRejectedValueOnce(new Error("transport unavailable"));
    await sessions.run("a", "select after_disconnect");
    expect(sessions.get("a").latestExecution).toBeNull();
    expect(sessions.get("a").outcome).toBe(visible);
  });
  it("keeps one result tab per SELECT, preserves pinned tabs on the next run and survives database rebind", async () => {
    const { sessions, api } = fixture();
    api.execute.mockImplementation(async (_tab, _profile, queryId, sql) => ({
      queryId,
      status: "completed",
      session: { ...snapshot, transaction: "none" },
      result: {
        resultId: queryId,
        status: "completed",
        sets:
          sql === "select 1; select 2"
            ? [
                { columns: [], rowCount: 1 },
                { columns: [], rowCount: 1 },
              ]
            : [{ columns: [], rowCount: 1 }],
      },
    }));
    sessions.select("a", "p");
    await sessions.activate("a");
    await sessions.run("a", "select 1; select 2");
    expect(sessions.get("a").results.map((tab) => tab.setIndex)).toEqual([
      0, 1,
    ]);
    sessions.selectResult("a", "query-1", 1);
    sessions.toggleResultPin("a", "query-1", 1);
    await sessions.run("a", "select 3");
    expect(sessions.get("a").results.map((tab) => tab.ordinal)).toEqual([2, 3]);
    expect(
      sessions
        .get("a")
        .results.map((tab) => [tab.outcome.queryId, tab.setIndex, tab.pinned]),
    ).toEqual([
      ["query-1", 1, true],
      ["query-2", 0, false],
    ]);
    expect(api.releaseResult).not.toHaveBeenCalledWith("query-1");
    await sessions.rebind("a", "p", "reporting");
    expect(api.closeKeepingResults).toHaveBeenCalledWith("a");
    expect(api.setResultActive).not.toHaveBeenCalledWith("query-1", false);
    expect(sessions.get("a").database).toBe("reporting");
    expect(sessions.get("a").results).toHaveLength(2);
    sessions.selectResult("a", "query-1", 1);
    expect(sessions.get("a").outcome?.queryId).toBe("query-1");
  });
  it("pins a completed result only when its tab is active and transfers visibility on tab switch", async () => {
    const { sessions, api, execution } = fixture();
    sessions.activate("a");
    sessions.select("a", "p");
    const run = sessions.run("a", "select 1");
    sessions.activate("b");
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
      result: { resultId: "result-a" },
    });
    await run;
    await sessions.activate("a");
    expect(api.setResultActive).toHaveBeenLastCalledWith("result-a", true);
    await sessions.activate("b");
    expect(api.setResultActive).toHaveBeenLastCalledWith("result-a", false);
  });
  it("serializes visibility changes so a delayed pin cannot leave an inactive result protected", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    const pin = deferred<void>();
    api.setResultActive.mockReturnValueOnce(pin.promise);
    const run = sessions.run("a", "select 1");
    execution.resolve({
      queryId: "query-1",
      session: snapshot,
      status: "completed",
      result: { resultId: "result-a" },
    });
    await Promise.resolve();
    await Promise.resolve();
    const switchTab = sessions.activate("b");
    pin.resolve();
    await run;
    await switchTab;
    expect(api.setResultActive).toHaveBeenLastCalledWith("result-a", false);
  });
});

it("refreshes eviction state when a result becomes visible again", async () => {
  const { sessions, api, execution } = fixture();
  sessions.select("a", "p");
  const run = sessions.run("a", "select 1");
  execution.resolve({
    queryId: "query-1",
    session: snapshot,
    status: "completed",
    result: { resultId: "r", status: "completed" },
  });
  await run;
  api.resultDescriptor.mockResolvedValue({
    resultId: "r",
    status: "evicted",
    sets: [],
    rowsRetained: 0,
    retainedBytes: 0,
    limitReason: null,
  });
  await sessions.activate("a");
  expect(sessions.get("a").outcome?.result.status).toBe("evicted");
});

/**
 * The tree browses a whole server and a PostgreSQL session stays where it
 * connected, so a tab opened on a table from another database has to carry
 * that database into the connection it makes.
 */
it("carries a chosen database into execution and keeps it out of a plain bind", async () => {
  const { api, sessions, execution } = fixture();
  sessions.select("a", "p", "reporting");
  expect(sessions.get("a").database).toBe("reporting");
  const run = sessions.run("a", "select 1");
  expect(api.execute).toHaveBeenCalledWith(
    "a",
    "p",
    "query-1",
    "select 1",
    "reporting",
  );
  execution.resolve({
    queryId: "query-1",
    session: snapshot,
    status: "completed",
    result: { resultId: "r", status: "completed" },
  });
  await run;
  // Choosing a connection by hand means the database that profile names.
  const plain = fixture();
  plain.sessions.select("b", "p");
  expect(plain.sessions.get("b").database).toBe("");
});

it("refuses to re-point a bound tab at another database", async () => {
  const { sessions, execution } = fixture();
  sessions.select("a", "p", "reporting");
  const run = sessions.run("a", "select 1");
  execution.resolve({
    queryId: "query-1",
    session: snapshot,
    status: "completed",
    result: { resultId: "r", status: "completed" },
  });
  await run;
  sessions.select("a", "p", "analytics");
  expect(sessions.get("a").database).toBe("reporting");
});
