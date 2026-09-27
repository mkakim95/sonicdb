import { describe, expect, it } from "vitest";
import { summarizeRuns, percentile } from "../scripts/benchmark-summary";

const run = (overrides: Partial<Parameters<typeof summarizeRuns>[0][0]>) => ({
  windowShownMs: 100,
  editorReadyMs: 200,
  mainRssBytes: 100,
  mainFootprintBytes: 10,
  helperRssBytes: 50,
  helperFootprintBytes: 20,
  ...overrides,
});

describe("benchmark summary", () => {
  it("excludes warmup and uses nearest-rank percentiles", () => {
    const result = summarizeRuns(
      [
        run({ windowShownMs: 9000, editorReadyMs: 9999, mainRssBytes: 9000 }),
        run({ windowShownMs: 100, editorReadyMs: 200, mainRssBytes: 100 }),
        run({ windowShownMs: 300, editorReadyMs: 500, mainRssBytes: 200 }),
      ],
      1,
    );
    expect(result.measuredRuns).toBe(2);
    expect(result.windowShownMs).toEqual({ p50: 100, p95: 300 });
    expect(result.editorReadyMs).toEqual({ p50: 200, p95: 500 });
  });
  it("adds helper memory into whole-application totals", () => {
    const result = summarizeRuns([run({}), run({}), run({})], 1);
    expect(result.totalAttributedRssBytes).toEqual({ p50: 150, p95: 150 });
    expect(result.totalAttributedFootprintBytes).toEqual({ p50: 30, p95: 30 });
  });
  it("reports an unknown total when any run lacks attribution", () => {
    const result = summarizeRuns(
      [run({}), run({}), run({ helperRssBytes: null })],
      1,
    );
    expect(result.totalAttributedRssBytes).toBeNull();
    expect(result.totalAttributedFootprintBytes).toEqual({ p50: 30, p95: 30 });
  });
  it("does not silently summarize missing, invalid or empty startup metrics", () => {
    expect(() => percentile([], 95)).toThrow();
    expect(() => percentile([NaN], 95)).toThrow();
    expect(() => summarizeRuns([], 1)).toThrow();
  });
});
