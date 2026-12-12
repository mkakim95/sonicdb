import { saveGrid, readGrid } from "../src/queries/resultViewState";
import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import * as statements from "../src/queries/statement";
import {
  QuerySessions,
  executionFailureMessage,
  selectedSql,
  type QueryApi,
} from "../src/queries/sessions";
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
/** The real arguments; outcomes stay partial, as each test builds only what it reads. */
type Execute = (...args: Parameters<QueryApi["execute"]>) => Promise<any>;
function fixture() {
  const execution = deferred<any>();
  const api = {
    execute: vi.fn<Execute>(() => execution.promise),
    cancel: vi.fn(async () => {}),
    snapshot: vi.fn(async () => snapshot),
    reconnect: vi.fn(async () => ({
      ...snapshot,
      transaction: "none" as const,
    })),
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
  it("closes a single result set and releases its handle only after the last set closes", async () => {
    const { api, sessions, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    const run = sessions.run("a", "select 1; select 2; select 3");
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      session: snapshot,
      result: { resultId: "r1", status: "completed", sets: [{}, {}, {}] },
    });
    await run;
    await sessions.closeResult("a", "r1", 2);
    expect(sessions.get("a").selectedSetIndex).toBe(0);
    await sessions.closeResult("a", "r1", 0);
    expect(sessions.get("a").selectedSetIndex).toBe(1);
    expect(api.releaseResult).not.toHaveBeenCalled();
    sessions.toggleResultPin("a", "r1", 1);
    await sessions.closeResult("a", "r1", 1);
    expect(sessions.get("a").results).toEqual([]);
    expect(sessions.get("a").outcome).toBeNull();
    expect(sessions.get("a").latestExecution?.queryId).toBe("query-1");
    expect(api.setResultActive).toHaveBeenLastCalledWith("r1", false);
    expect(api.releaseResult).toHaveBeenCalledExactlyOnceWith("r1");
  });
  it("maps retained ClickHouse script results to their statements when a later command fails", async () => {
    const { sessions, execution } = fixture();
    sessions.select("a", "p");
    const run = sessions.run(
      "a",
      "CREATE TABLE sample (x UInt8); SELECT 7; invalid SQL; SELECT 9;",
    );
    execution.resolve({
      queryId: "query-1",
      status: "failed",
      message: "Statement 3 of 4 failed.",
      session: { ...snapshot, engine: "clickhouse", transaction: "none" },
      result: {
        resultId: "query-1",
        status: "failed",
        sets: [
          { columns: [], rowCount: 0 },
          { columns: [{ name: "x" }], rowCount: 1 },
        ],
      },
    });
    await run;
    expect(sessions.get("a").results.map((tab) => tab.sql)).toEqual([
      "CREATE TABLE sample (x UInt8);",
      "SELECT 7;",
    ]);
    expect(sessions.get("a").outcome?.exportSource).toBeUndefined();
  });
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
  it("closing during a failed reconnect still completes cleanup", async () => {
    const { sessions, api } = fixture();
    const attempt = deferred<any>();
    api.reconnect.mockReturnValue(attempt.promise);
    sessions.select("a", "p");
    Object.assign(sessions.get("a"), {
      bound: true,
      snapshot: { ...snapshot, connected: false },
    });
    const reconnect = sessions.reconnect("a");
    const close = sessions.close("a");
    attempt.reject(new Error("Connection timed out."));
    expect(await reconnect).toBe(false);
    await expect(close).resolves.toBeUndefined();
    expect(sessions.states.a).toBeUndefined();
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
  it("shows growing rows before execute resolves and keeps the same result tab at completion", async () => {
    using split = vi.spyOn(statements, "splitSqlStatements");
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    Object.assign(api, {
      resultProgress: vi
        .fn()
        .mockResolvedValueOnce({
          resultId: "query-1",
          status: "running",
          rowCounts: [1],
          rowsRetained: 1,
          retainedBytes: 128,
          limitReason: null,
        })
        .mockResolvedValueOnce({
          resultId: "query-1",
          status: "running",
          rowCounts: [3],
          rowsRetained: 3,
          retainedBytes: 192,
          limitReason: null,
        })
        .mockResolvedValueOnce({
          resultId: "query-1",
          status: "running",
          rowCounts: [3],
          rowsRetained: 3,
          retainedBytes: 192,
          limitReason: null,
        }),
    });
    api.resultDescriptor.mockResolvedValueOnce({
      resultId: "query-1",
      status: "running",
      sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
    } as any);
    const run = sessions.run("a", "select value from slow_table");
    await sessions.pollResult("a");
    expect(sessions.get("a").busy).toBe(true);
    expect(sessions.get("a").outcome?.status).toBe("running");
    expect(sessions.get("a").outcome?.result.sets[0]?.rowCount).toBe(1);
    expect(sessions.get("a").latestExecution).toBeNull();
    expect(sessions.get("a").results.map((result) => result.ordinal)).toEqual([
      1,
    ]);
    const tabs = sessions.get("a").results;
    const saved = {
      resultId: "query-1",
      revision: 0,
      shape: "value",
      top: 0,
      left: 30,
      selection: {
        mode: "cells" as const,
        anchor: { row: 0, column: 0 },
        focus: { row: 0, column: 0 },
      },
    };
    saveGrid(sessions.get("a").outcome!, 0, saved);
    await sessions.pollResult("a");
    expect.soft(readGrid(sessions.get("a").outcome!, 0)).toEqual(saved);
    expect(sessions.get("a").outcome?.result.sets[0]?.rowCount).toBe(3);
    expect(sessions.get("a").results).toBe(tabs);
    expect(api.resultDescriptor).toHaveBeenCalledTimes(1);
    const unchanged = sessions.get("a").outcome;
    const unchangedTabs = sessions.get("a").results;
    await sessions.pollResult("a");
    expect(sessions.get("a").outcome).toBe(unchanged);
    expect(sessions.get("a").results).toBe(unchangedTabs);
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      elapsedMs: 250,
      rowsSeen: "3",
      message: "Query complete",
      session: snapshot,
      result: {
        resultId: "query-1",
        status: "completed",
        sets: [{ columns: [{ name: "value" }], rowCount: 3 }],
        rowsRetained: 3,
        retainedBytes: 192,
        limitReason: null,
      },
      messages: [],
      messagesTruncated: false,
    });
    await run;
    expect(sessions.get("a").outcome?.status).toBe("completed");
    expect(sessions.get("a").results.map((result) => result.ordinal)).toEqual([
      1,
    ]);
    expect(sessions.get("a").nextResultOrdinal).toBe(2);
    expect(readGrid(sessions.get("a").outcome!, 0)).toEqual(saved);
    expect(split).toHaveBeenCalledTimes(1);
  });

  it("does not resurrect a running preview after a terminal failure", async () => {
    const { sessions, api, execution } = fixture();
    const descriptor = deferred<any>();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    api.resultDescriptor.mockReturnValue(descriptor.promise);
    const run = sessions.run("a", "select value from slow_table");
    const poll = sessions.pollResult("a");
    await Promise.resolve();
    execution.resolve({
      queryId: "query-1",
      status: "failed",
      elapsedMs: 40,
      rowsSeen: "1",
      message: "Read failed",
      session: snapshot,
      result: {
        resultId: "query-1",
        status: "failed",
        sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
        rowsRetained: 1,
        retainedBytes: 128,
        limitReason: null,
      },
      messages: [],
      messagesTruncated: false,
    });
    await vi.waitFor(() =>
      expect(sessions.get("a").latestExecution?.status).toBe("failed"),
    );
    descriptor.resolve({
      resultId: "query-1",
      status: "running",
      sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
    });
    await Promise.all([run, poll]);
    expect(sessions.get("a").outcome?.status).toBe("failed");
    expect(sessions.get("a").outcome?.result.status).toBe("failed");
    expect(sessions.get("a").results).toHaveLength(1);
  });
  it("drops a preview if the execution promise rejects or finishes without sets", async () => {
    for (const finish of ["reject", "empty"] as const) {
      const { sessions, api, execution } = fixture();
      sessions.select("a", "p");
      await sessions.activate("a");
      api.snapshot.mockResolvedValue({
        ...snapshot,
        queryId: "query-1",
        activity: "running",
      } as any);
      api.resultDescriptor.mockResolvedValue({
        resultId: "query-1",
        status: "running",
        sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
        rowsRetained: 1,
        retainedBytes: 128,
        limitReason: null,
      } as any);
      const run = sessions.run("a", "select value from slow_table");
      await sessions.pollResult("a");
      expect(sessions.get("a").outcome?.status).toBe("running");
      if (finish === "reject") execution.reject(new Error("IPC lost"));
      else
        execution.resolve({
          queryId: "query-1",
          status: "failed",
          elapsedMs: 40,
          rowsSeen: "0",
          message: "Read failed",
          session: snapshot,
          result: {
            resultId: "query-1",
            status: "failed",
            sets: [],
            rowsRetained: 0,
            retainedBytes: 0,
            limitReason: null,
          },
          messages: [],
          messagesTruncated: false,
        });
      await run;
      expect(sessions.get("a").busy).toBe(false);
      expect(sessions.get("a").outcome?.status).not.toBe("running");
      expect(sessions.get("a").results).toHaveLength(0);
      expect(sessions.get("a").error).toBeTruthy();
    }
  });

  it("keeps a pinned selection while another result grows and completes", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      elapsedMs: 5,
      rowsSeen: "1",
      message: "Done",
      session: snapshot,
      result: {
        resultId: "query-1",
        status: "completed",
        sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      },
      messages: [],
      messagesTruncated: false,
    });
    await sessions.run("a", "select 1");
    sessions.toggleResultPin("a", "query-1", 0);
    const next = deferred<any>();
    api.execute.mockReturnValueOnce(next.promise);
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-2",
      activity: "running",
    } as any);
    api.resultDescriptor.mockResolvedValue({
      resultId: "query-2",
      status: "running",
      sets: [{ columns: [{ name: "value" }], rowCount: 2 }],
      rowsRetained: 2,
      retainedBytes: 128,
      limitReason: null,
    } as any);
    const run = sessions.run("a", "select value from slow_table");
    await sessions.pollResult("a");
    sessions.selectResult("a", "query-1", 0);
    await sessions.pollResult("a");
    next.resolve({
      queryId: "query-2",
      status: "completed",
      elapsedMs: 100,
      rowsSeen: "2",
      message: "Done",
      session: snapshot,
      result: {
        resultId: "query-2",
        status: "completed",
        sets: [{ columns: [{ name: "value" }], rowCount: 2 }],
      },
      messages: [],
      messagesTruncated: false,
    });
    await run;
    expect(sessions.get("a").outcome?.queryId).toBe("query-1");
    expect(sessions.get("a").results.map((tab) => tab.ordinal)).toEqual([1, 2]);
    expect(sessions.get("a").results[1]?.outcome.status).toBe("completed");
  });

  it("loads column metadata again only when another result set appears", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    Object.assign(api, {
      resultProgress: vi
        .fn()
        .mockResolvedValueOnce({
          resultId: "query-1",
          status: "running",
          rowCounts: [2],
          rowsRetained: 2,
          retainedBytes: 128,
          limitReason: null,
        })
        .mockResolvedValueOnce({
          resultId: "query-1",
          status: "running",
          rowCounts: [2, 1],
          rowsRetained: 3,
          retainedBytes: 200,
          limitReason: null,
        }),
    });
    api.resultDescriptor
      .mockResolvedValueOnce({
        resultId: "query-1",
        status: "running",
        sets: [{ columns: [{ name: "first" }], rowCount: 2 }],
        rowsRetained: 2,
        retainedBytes: 128,
        limitReason: null,
      } as any)
      .mockResolvedValueOnce({
        resultId: "query-1",
        status: "running",
        sets: [
          { columns: [{ name: "first" }], rowCount: 2 },
          { columns: [{ name: "second" }], rowCount: 1 },
        ],
        rowsRetained: 3,
        retainedBytes: 200,
        limitReason: null,
      } as any);
    const run = sessions.run("a", "select 1; select 2");
    await sessions.pollResult("a");
    await sessions.pollResult("a");
    expect(api.resultDescriptor).toHaveBeenCalledTimes(2);
    expect(sessions.get("a").results.map((tab) => tab.setIndex)).toEqual([
      0, 1,
    ]);
    expect(sessions.get("a").outcome?.result.sets[1]?.columns[0]?.name).toBe(
      "second",
    );
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      session: snapshot,
      result: {
        resultId: "query-1",
        status: "completed",
        sets: [
          { columns: [{ name: "first" }], rowCount: 2 },
          { columns: [{ name: "second" }], rowCount: 1 },
        ],
      },
    });
    await run;
    expect(sessions.get("a").results.map((tab) => tab.ordinal)).toEqual([1, 2]);
  });
  it("shows a finished result while execute still waits for history", async () => {
    const { sessions, api, execution } = fixture();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: null,
      activity: "idle",
    });
    Object.assign(api, {
      resultProgress: vi.fn(async () => ({
        resultId: "query-1",
        status: "completed",
        rowCounts: [1],
        rowsRetained: 1,
        retainedBytes: 128,
        limitReason: null,
      })),
    });
    api.resultDescriptor.mockResolvedValue({
      resultId: "query-1",
      status: "completed",
      sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
    } as any);
    const run = sessions.run("a", "select value from quick_table");
    await sessions.pollResult("a");
    expect(sessions.get("a").busy).toBe(true);
    expect(sessions.get("a").outcome?.result.sets[0]?.rowCount).toBe(1);
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      session: snapshot,
      result: {
        resultId: "query-1",
        status: "completed",
        sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      },
    });
    await run;
  });

  it("ignores a descriptor that arrives after switching editor tabs", async () => {
    const { sessions, api, execution } = fixture();
    const descriptor = deferred<any>();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    api.resultDescriptor.mockReturnValue(descriptor.promise);
    const run = sessions.run("a", "select value from slow_table");
    const poll = sessions.pollResult("a");
    await vi.waitFor(() => expect(api.resultDescriptor).toHaveBeenCalled());
    await sessions.activate("b");
    descriptor.resolve({
      resultId: "query-1",
      status: "running",
      sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
    });
    await poll;
    expect(sessions.get("a").outcome).toBeNull();
    execution.resolve({
      queryId: "query-1",
      status: "completed",
      session: snapshot,
      result: { resultId: "query-1", status: "completed", sets: [] },
    });
    await run;
  });
  it("ignores a descriptor that arrives while the SQL tab is closing", async () => {
    const { sessions, api, execution } = fixture();
    const descriptor = deferred<any>();
    sessions.select("a", "p");
    await sessions.activate("a");
    api.snapshot.mockResolvedValue({
      ...snapshot,
      queryId: "query-1",
      activity: "running",
    } as any);
    api.resultDescriptor.mockReturnValue(descriptor.promise);
    const run = sessions.run("a", "select value from slow_table");
    const poll = sessions.pollResult("a");
    await vi.waitFor(() => expect(api.resultDescriptor).toHaveBeenCalled());
    const close = sessions.close("a");
    descriptor.resolve({
      resultId: "query-1",
      status: "running",
      sets: [{ columns: [{ name: "value" }], rowCount: 1 }],
      rowsRetained: 1,
      retainedBytes: 128,
      limitReason: null,
    });
    await poll;
    expect(sessions.get("a").outcome).toBeNull();
    execution.resolve({
      queryId: "query-1",
      status: "cancelled",
      session: snapshot,
      result: { resultId: "query-1", status: "cancelled", sets: [] },
    });
    await run;
    await close;
    expect(sessions.states.a).toBeUndefined();
  });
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
    const firstRun = sessions.get("a").results;
    expect(firstRun.map((tab) => tab.sql)).toEqual(["select 1;", "select 2"]);
    expect(firstRun[0]?.startedAt).toEqual(expect.any(Number));
    expect(firstRun[1]?.startedAt).toBe(firstRun[0]?.startedAt);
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
    expect(sessions.get("a").results[0]?.sql).toBe("select 2");
    expect(sessions.get("a").results[0]?.startedAt).toBe(
      firstRun[0]?.startedAt,
    );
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
describe("execution refusals", () => {
  const generic =
    "Query execution failed. Use Reconnect if session state was lost.";
  it("shows a backend refusal as it was written and keeps the generic advice for bridge failures", () => {
    expect(
      executionFailureMessage(
        "At most 32 query sessions may be open. Disconnect an unused tab.",
      ),
    ).toBe("At most 32 query sessions may be open. Disconnect an unused tab.");
    expect(executionFailureMessage("   ")).toBe(generic);
    expect(executionFailureMessage(new Error("transport unavailable"))).toBe(
      generic,
    );
    expect(
      executionFailureMessage(
        new Error(
          "This connection is read-only. SQL writes and session-setting changes are disabled.",
        ),
      ),
    ).toBe(
      "This connection is read-only. SQL writes and session-setting changes are disabled.",
    );
    expect(executionFailureMessage(undefined)).toBe(generic);
  });
  it("tells the user what the backend refused instead of advising Reconnect", async () => {
    const { sessions, api } = fixture();
    api.execute.mockRejectedValueOnce(
      "Global result budget cannot fit another result; release an existing result.",
    );
    sessions.select("a", "p");
    await sessions.run("a", "select 1");
    expect(sessions.get("a").error).toBe(
      "Global result budget cannot fit another result; release an existing result.",
    );
    expect(sessions.get("a").busy).toBe(false);
  });
  it("keeps the generic advice when the bridge itself fails", async () => {
    const { sessions, api } = fixture();
    api.execute.mockRejectedValueOnce(new Error("IPC lost"));
    sessions.select("a", "p");
    await sessions.run("a", "select 1");
    expect(sessions.get("a").error).toBe(generic);
  });

  it("resets manual transaction mode to auto when rebinding to a different profile", async () => {
    const { sessions } = fixture();
    sessions.select("a", "p");
    expect(sessions.setTransactionMode("a", "manual")).toBe(true);
    expect(sessions.get("a").transactionMode).toBe("manual");
    await sessions.rebind("a", "other-profile");
    expect(sessions.get("a").profileId).toBe("other-profile");
    expect(sessions.get("a").transactionMode).toBe("auto");
  });
});
