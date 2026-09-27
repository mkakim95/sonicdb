const RESULTS_CLEARED = "Results were cleared. Run the query again.";

function message(error: unknown): string {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "";
}

export function resultErrorText(error: unknown, fallback: string): string {
  const detail = message(error);
  if (/Result data was evicted|Result no longer exists/i.test(detail))
    return RESULTS_CLEARED;
  return typeof error === "string" && detail.trim() ? detail : fallback;
}

export function copyErrorText(
  error: unknown,
  scope: "selection" | "result" | "value",
): string {
  const detail = message(error);
  if (/Select at most 10,000 retained cells/i.test(detail))
    return scope === "selection"
      ? "Select up to 10 000 cells to copy."
      : "This result is too large to copy. Export as CSV or JSON.";
  if (/Exact copy is limited/i.test(detail))
    return scope === "value"
      ? "This value is too large to copy. Export as CSV."
      : "Too much data to copy. Export as CSV or JSON.";
  return resultErrorText(
    error,
    scope === "selection"
      ? "Could not copy the selected cells."
      : scope === "value"
        ? "Could not copy this value."
        : "Could not copy this result.",
  );
}
