export interface RunMetrics {
  windowShownMs: number;
  editorReadyMs: number;
  mainRssBytes: number;
  mainFootprintBytes: number | null;
  helperRssBytes: number | null;
  helperFootprintBytes: number | null;
}
export function percentile(values: number[], p: number): number {
  if (
    !values.length ||
    values.some((value) => !Number.isFinite(value) || value < 0) ||
    p < 1 ||
    p > 100
  ) {
    throw new Error(
      "Expected nonempty finite nonnegative observations and percentile 1..100",
    );
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((sorted.length * p) / 100) - 1];
}
export function summarizeRuns(runs: RunMetrics[], warmupCount = 1) {
  if (!Number.isInteger(warmupCount) || warmupCount < 0)
    throw new Error("Invalid warmup count");
  const measured = runs.slice(warmupCount);
  const metric = (values: number[]) => ({
    p50: percentile(values, 50),
    p95: percentile(values, 95),
  });
  // A missing part is unavailable, never zero: one incomplete run makes the
  // whole-application total unknown rather than optimistic.
  const total = (parts: ((run: RunMetrics) => number | null)[]) =>
    measured.every((run) => parts.every((part) => part(run) !== null))
      ? metric(
          measured.map((run) =>
            parts.reduce((sum, part) => sum + part(run)!, 0),
          ),
        )
      : null;
  return {
    measuredRuns: measured.length,
    windowShownMs: metric(measured.map((run) => run.windowShownMs)),
    editorReadyMs: metric(measured.map((run) => run.editorReadyMs)),
    mainRssBytes: metric(measured.map((run) => run.mainRssBytes)),
    totalAttributedRssBytes: total([
      (run) => run.mainRssBytes,
      (run) => run.helperRssBytes,
    ]),
    totalAttributedFootprintBytes: total([
      (run) => run.mainFootprintBytes,
      (run) => run.helperFootprintBytes,
    ]),
  };
}
