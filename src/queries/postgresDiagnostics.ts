/** The server matches these details again before it ends a session. */
export function terminable(
  session: { pid: string; user: string; backendStartedAt: string | null },
  readOnly: boolean,
): boolean {
  return (
    !readOnly &&
    !!session.user &&
    !!session.backendStartedAt &&
    /^[1-9]\d*$/.test(session.pid)
  );
}

/** Dead rows as a share of all rows. Counts can exceed a safe integer. */
export function deadShare(live: string, dead: string): string {
  const removed = BigInt(dead);
  const total = BigInt(live) + removed;
  if (!removed) return "0%";
  const percent = (removed * 100n) / total;
  return percent ? `${percent}%` : "<1%";
}

export function agoText(ms: number | null): string {
  if (ms === null) return "Not recorded";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "Less than a minute ago";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const [value, unit] = days
    ? [days, "day"]
    : hours
      ? [hours, "hour"]
      : [minutes, "minute"];
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}

/** Thresholds sit where the smaller unit would round up to the next one. */
export function statementTime(ms: number): string {
  if (ms < 9.995) return `${ms.toFixed(2)} ms`;
  if (ms < 999.95) return `${ms.toFixed(1)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (!hours) return `${minutes}m ${seconds % 60}s`;
  const days = Math.floor(hours / 24);
  return days ? `${days}d ${hours % 24}h` : `${hours}h ${minutes % 60}m`;
}
