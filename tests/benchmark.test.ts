import { describe, expect, it } from "vitest";
import { summarizeRuns, percentile } from "../scripts/benchmark-summary";

describe("benchmark summary", () => {
  it("excludes warmup and uses nearest-rank percentiles", () => {
    const result = summarizeRuns(
      [
        {
          windowShownMs: 9000,
          editorReadyMs: 9999,
          mainRssBytes: 9000,
          webviewRssBytes: null,
        },
        {
          windowShownMs: 100,
          editorReadyMs: 200,
          mainRssBytes: 100,
          webviewRssBytes: null,
        },
        {
          windowShownMs: 300,
          editorReadyMs: 500,
          mainRssBytes: 200,
          webviewRssBytes: null,
        },
      ],
      1,
    );
    expect(result.measuredRuns).toBe(2);
    expect(result.windowShownMs).toEqual({ p50: 100, p95: 300 });
    expect(result.editorReadyMs).toEqual({ p50: 200, p95: 500 });
    expect(result.totalAttributedRssBytes).toBeNull();
  });
  it("does not silently summarize missing, invalid or empty startup metrics", () => {
    expect(() => percentile([], 95)).toThrow();
    expect(() => percentile([NaN], 95)).toThrow();
    expect(() => summarizeRuns([], 1)).toThrow();
  });
});
