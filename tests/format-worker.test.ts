import { describe, expect, it } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import {
  createSqlFormatter,
  sameFormatTarget,
  type FormatTarget,
} from "../src/editor/formatClient";

// The transport is the browser boundary; document edits use real CodeMirror states.
class ControlledWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  sent: { id: number; text: string; engine?: string }[] = [];
  terminated = false;
  postMessage(request: { id: number; text: string; engine?: string }) {
    this.sent.push(request);
  }
  terminate() {
    this.terminated = true;
  }
  reply(id: number, result: { formatted: string } | { error: string }) {
    this.onmessage?.({ data: { id, result } } as MessageEvent);
  }
}

async function clientFixture() {
  const workers: ControlledWorker[] = [];
  const client = createSqlFormatter(() => {
    const worker = new ControlledWorker();
    workers.push(worker);
    return worker;
  });
  return { client, workers };
}

describe("SQL formatting worker lifecycle", () => {
  it("starts lazily, leaves the document alone until a response, and reuses the worker", async () => {
    const { client, workers } = await clientFixture();
    expect(workers).toHaveLength(0);
    expect(
      await client.format(EditorState.create({ doc: " \n" }), undefined),
    ).toBeNull();
    expect(workers).toHaveLength(0);
    const state = EditorState.create({ doc: "select 1;\n" });
    const pending = client.format(state, "clickhouse");
    expect(workers[0]!.sent[0]).toEqual({
      id: 1,
      text: "select 1;\n",
      engine: "clickhouse",
    });
    expect(state.doc.toString()).toBe("select 1;\n");
    workers[0]!.reply(1, { formatted: "select\n  1;" });
    const result = await pending;
    expect(
      result &&
        "change" in result &&
        state.update(result.change).state.doc.toString(),
    ).toBe("select\n  1;\n");
    const again = client.format(state, "postgresql");
    workers[0]!.reply(2, { formatted: "select\n  1;" });
    await again;
    expect(workers).toHaveLength(1);
    client.cancel();
  });

  it("cancels promptly, ignores late replies, and accepts a subsequent request", async () => {
    const { client, workers } = await clientFixture();
    const state = EditorState.create({ doc: "select 1" });
    const first = client.format(state, undefined);
    const staleReply = workers[0]!.onmessage!;
    client.cancel();
    expect(await first).toBeNull();
    expect(workers[0]!.terminated).toBe(true);
    const next = client.format(state, undefined);
    staleReply({
      data: { id: 1, result: { formatted: "stale" } },
    } as MessageEvent);
    workers[1]!.reply(1, { formatted: "wrong request" });
    workers[1]!.reply(2, { formatted: "select\n  1" });
    const result = await next;
    expect(
      result &&
        "change" in result &&
        state.update(result.change).state.doc.toString(),
    ).toBe("select\n  1");
    client.cancel();
  });

  it("settles superseded work and keeps the formatter's error text", async () => {
    const { client, workers } = await clientFixture();
    const state = EditorState.create({ doc: "select 'bad" });
    const old = client.format(state, undefined);
    const next = client.format(state, undefined);
    expect(await old).toBeNull();
    workers[1]!.reply(2, {
      error: "Could not format this SQL. Unterminated string.",
    });
    expect(await next).toEqual({
      error: "Could not format this SQL. Unterminated string.",
    });
    client.cancel();
  });

  it("reports a worker error and starts a fresh worker for retry", async () => {
    const { client, workers } = await clientFixture();
    const state = EditorState.create({ doc: "select 1" });
    const pending = client.format(state, undefined);
    workers[0]!.onerror!({
      message: "Could not load worker",
      preventDefault() {},
    } as ErrorEvent);
    expect(await pending).toEqual({
      error: "Could not format this SQL. Could not load worker",
    });
    expect(workers[0]!.terminated).toBe(true);
    const next = client.format(state, undefined);
    workers[1]!.reply(2, { formatted: "select\n  1" });
    expect(await next).toHaveProperty("change");
    client.cancel();
  });
  it("turns worker construction and transport failures into errors without hanging", async () => {
    const state = EditorState.create({ doc: "select 1" });
    const startup = createSqlFormatter(() => {
      throw new Error("Worker blocked");
    });
    expect(await startup.format(state, undefined)).toEqual({
      error: "Could not format this SQL. Worker blocked",
    });
    const broken = new ControlledWorker();
    broken.postMessage = () => {
      throw new Error("Cannot send SQL");
    };
    const transport = createSqlFormatter(() => broken);
    expect(await transport.format(state, undefined)).toEqual({
      error: "Could not format this SQL. Cannot send SQL",
    });
    expect(broken.terminated).toBe(true);
  });
});

describe("formatting target freshness", () => {
  const state = EditorState.create({ doc: "select 1;" });
  const target: FormatTarget = { tabId: "sql-1", state, engine: "postgresql" };
  it("rejects edited text even when its contents are later restored", () => {
    const changed = state.update({
      changes: { from: 7, to: 8, insert: "2" },
    }).state;
    const restored = changed.update({
      changes: { from: 7, to: 8, insert: "1" },
    }).state;
    expect(sameFormatTarget(target, { ...target, state: changed })).toBe(false);
    expect(sameFormatTarget(target, { ...target, state: restored })).toBe(
      false,
    );
  });
  it("rejects a new selection, tab, or engine", () => {
    expect(
      sameFormatTarget(target, {
        ...target,
        state: state.update({ selection: { anchor: 1 } }).state,
      }),
    ).toBe(false);
    expect(sameFormatTarget(target, { ...target, tabId: "sql-2" })).toBe(false);
    expect(sameFormatTarget(target, { ...target, engine: "clickhouse" })).toBe(
      false,
    );
  });
  it("allows unrelated editor effects without discarding an unchanged target", () => {
    const effect = StateEffect.define<string>();
    expect(
      sameFormatTarget(target, {
        ...target,
        state: state.update({ effects: effect.of("highlight") }).state,
      }),
    ).toBe(true);
  });
});
