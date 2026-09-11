export interface RunMetrics {
  windowShownMs: number;
  editorReadyMs: number;
  mainRssBytes: number;
  webviewRssBytes: number | null;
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
  return {
    measuredRuns: measured.length,
    windowShownMs: metric(measured.map((run) => run.windowShownMs)),
    editorReadyMs: metric(measured.map((run) => run.editorReadyMs)),
    mainRssBytes: metric(measured.map((run) => run.mainRssBytes)),
    totalAttributedRssBytes: measured.every(
      (run) => run.webviewRssBytes !== null,
    )
      ? metric(measured.map((run) => run.mainRssBytes + run.webviewRssBytes!))
      : null,
  };
}
