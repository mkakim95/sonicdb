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
  };
  let sequence = 0;
  return {
    execution,
    api,
    sessions: new QuerySessions(api, () => `query-${++sequence}`),
  };
}
describe("query session ownership", () => {
  it("executes selection exactly, otherwise whole text", () => {
    expect(
      selectedSql(
        EditorState.create({
          doc: "select 1; select 2",
          selection: { anchor: 10, head: 18 },
        }),
      ),
    ).toBe("select 2");
    expect(selectedSql(EditorState.create({ doc: " select 1; " }))).toBe(
      " select 1; ",
    );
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
