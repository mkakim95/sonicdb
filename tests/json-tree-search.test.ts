import { afterEach, describe, expect, it, vi } from "vitest";
import { parseJsonDocument } from "../src/queries/jsonDocument";
import {
  buildJsonTree,
  expandJsonAncestors,
  findJsonMatches,
} from "../src/queries/jsonTreeSearch";

function tree(source: string) {
  return buildJsonTree(parseJsonDocument(source)!);
}

afterEach(() => vi.useRealTimers());

describe("JSON tree search", () => {
  it("retains exact number and key tokens, duplicate keys and source order", async () => {
    const nodes = tree(
      '{"dup":9007199254740993,"dup":1e400,"\\u0061":"Needle","2":2,"1":1}',
    );
    expect(
      nodes.slice(1).map(({ keyText, literal }) => [keyText, literal]),
    ).toEqual([
      ['"dup"', "9007199254740993"],
      ['"dup"', "1e400"],
      ['"\\u0061"', '"Needle"'],
      ['"2"', "2"],
      ['"1"', "1"],
    ]);
    const signal = new AbortController().signal;
    expect(await findJsonMatches(nodes, "9007199254740993", signal)).toEqual([
      1,
    ]);
    expect(await findJsonMatches(nodes, "1E400", signal)).toEqual([2]);
    expect(await findJsonMatches(nodes, "dup", signal)).toEqual([1, 2]);
    expect(await findJsonMatches(nodes, "\\u0061", signal)).toEqual([3]);
  });

  it("searches collapsed descendants, array labels and case-insensitive literals once per node", async () => {
    const nodes = tree('{"outer":[{"Needle":"NEEDLE"},false,null]}');
    const signal = new AbortController().signal;
    expect(await findJsonMatches(nodes, " needle ", signal)).toEqual([5]);
    expect(await findJsonMatches(nodes, "[1]", signal)).toEqual([3]);
    expect(await findJsonMatches(nodes, "FALSE", signal)).toEqual([3]);
    expect(await findJsonMatches(nodes, "null", signal)).toEqual([4]);
    expect(await findJsonMatches(nodes, "  ", signal)).toEqual([]);
    expect(await findJsonMatches(nodes, "missing", signal)).toEqual([]);
  });

  it("reuses normalized document text on successive queries", async () => {
    const nodes = tree('["UPPER","MiXeD"]');
    const lower = vi.spyOn(String.prototype, "toLocaleLowerCase");
    try {
      const signal = new AbortController().signal;
      expect(await findJsonMatches(nodes, "upper", signal)).toEqual([1]);
      expect(await findJsonMatches(nodes, "MIXED", signal)).toEqual([2]);
      // Each query is normalized once; unchanged document strings are reused.
      expect(lower).toHaveBeenCalledTimes(2);
    } finally {
      lower.mockRestore();
    }
  });

  it("yields a large scan and releases scheduled work immediately on cancellation", async () => {
    vi.useFakeTimers();
    const nodes = tree(
      JSON.stringify(Array.from({ length: 100_000 }, (_, i) => i)),
    );
    const controller = new AbortController();
    let finished = false;
    const pending = findJsonMatches(nodes, "99999", controller.signal).then(
      (result) => {
        finished = true;
        return result;
      },
    );
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(await pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    const latest = findJsonMatches(
      nodes,
      "99999",
      new AbortController().signal,
    );
    await vi.runAllTimersAsync();
    expect(await latest).toEqual([100_000]);
  });

  it("does not start work for a cancelled request", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await findJsonMatches(tree('["hit"]'), "hit", controller.signal),
    ).toBeNull();
  });

  it("expands missing ancestors without invalidating an already open tree", () => {
    const nodes = tree('{"outer":[{"leaf":"match"}]}');
    const expanded = new Set([0]);
    const next = expandJsonAncestors(nodes, 3, expanded);
    expect([...next]).toEqual([0, 2, 1]);
    expect([...expanded]).toEqual([0]);
    expect(expandJsonAncestors(nodes, 3, next)).toBe(next);
  });
});
