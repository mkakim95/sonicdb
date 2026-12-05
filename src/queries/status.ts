import { revivable, type QueryTab } from "./sessions";

// What one editor tab's session is doing. The first five are the backend's own
// `Activity`, passed through; the rest are states only the frontend can see.
export type SessionState =
  | "idle"
  | "connecting"
  | "running"
  | "cancelling"
  | "draining"
  | "disconnecting"
  | "lost"
  | "disconnected";

// What one connection profile is doing, rolled up from every tab bound to it.
export type ConnectionState =
  "none" | "connecting" | "connected" | "busy" | "lost";

const SESSION_LABELS: Record<SessionState, string> = {
  idle: "Idle",
  connecting: "Connecting",
  running: "Running",
  cancelling: "Cancelling",
  draining: "Draining",
  disconnecting: "Disconnecting",
  lost: "Lost",
  disconnected: "Disconnected",
};

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  none: "No session",
  connecting: "Connecting",
  connected: "Connected",
  busy: "Busy",
  lost: "Lost",
};

/// One spelling per state, so a template never composes a status word.
export function sessionLabel(state: SessionState): string {
  return SESSION_LABELS[state];
}

export function connectionLabel(state: ConnectionState): string {
  return CONNECTION_LABELS[state];
}

/**
 * Whether this tab can submit what it holds right now. One derivation, so the
 * `▶ Run` button and the keyboard cannot disagree about it: a shortcut that
 * ran a statement the button refuses would reach a session whose state is
 * gone, which is the one case the store itself does not catch.
 */
export function canRunQuery(
  tab: QueryTab,
  desktop: boolean,
  hasSql: boolean,
  /** Run reopens a lost session that held no state before running. */
  reopensLost = false,
): boolean {
  return (
    desktop &&
    !!tab.profileId &&
    hasSql &&
    !tab.busy &&
    !tab.checking &&
    !tab.closing &&
    !(
      tab.bound &&
      tab.snapshot?.connected === false &&
      !(reopensLost && revivable(tab.snapshot))
    )
  );
}

export function sessionState(tab: QueryTab): SessionState {
  if (tab.closing) return "disconnecting";
  if (tab.checking && tab.bound && tab.snapshot?.connected === false)
    return "connecting";
  if (tab.busy) {
    // A snapshot describes the query it names. Until the backend reports one
    // for this query, the session is still being established.
    const snapshot =
      tab.snapshot?.queryId && tab.snapshot.queryId === tab.queryId
        ? tab.snapshot
        : null;
    if (snapshot) return snapshot.activity;
    return tab.cancelling ? "cancelling" : "connecting";
  }
  if (!tab.bound || !tab.snapshot) return "disconnected";
  // A snapshot that reports no connection is a session that existed and is
  // gone; no snapshot at all is a first connect that never succeeded.
  return tab.snapshot.connected ? "idle" : "lost";
}

// Precedence, most actionable first. `lost` is the only state that asks the
// user to do something, so a healthy sibling tab must never mask it; a tab on
// its way out still holds the connection, which is why it counts as busy.
const CONNECTION_PRECEDENCE: readonly ConnectionState[] = [
  "lost",
  "busy",
  "connecting",
  "connected",
];

function contribution(state: SessionState): ConnectionState | null {
  switch (state) {
    case "lost":
      return "lost";
    case "running":
    case "cancelling":
    case "draining":
    case "disconnecting":
      return "busy";
    case "connecting":
      return "connecting";
    case "idle":
      return "connected";
    // A tab that chose this profile but holds no session says nothing about it.
    case "disconnected":
      return null;
  }
}

/// The state a set of connections is collectively in: the most actionable one
/// any of them reports. `none` only when nothing in the set holds a session.
export function worstConnectionState(
  states: Iterable<ConnectionState>,
): ConnectionState {
  let rank = CONNECTION_PRECEDENCE.length;
  for (const state of states) {
    const index = CONNECTION_PRECEDENCE.indexOf(state);
    if (index >= 0) rank = Math.min(rank, index);
  }
  return CONNECTION_PRECEDENCE[rank] ?? "none";
}

export function connectionState(
  tabs: Iterable<QueryTab>,
  profileId: string,
): ConnectionState {
  const states: ConnectionState[] = [];
  for (const tab of tabs) {
    if (tab.profileId !== profileId) continue;
    const state = contribution(sessionState(tab));
    if (state) states.push(state);
  }
  return worstConnectionState(states);
}

function elapsedSeconds(
  startedAtMs: number | null | undefined,
  nowMs: number,
): number | null {
  if (startedAtMs === null || startedAtMs === undefined) return null;
  // Truncated, never rounded: a counter must not show a second that has not
  // fully elapsed. Clamped, because a clock can step backwards.
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
}

/// `mm:ss`, and `h:mm:ss` once there are hours, as ADR-005 writes it. Null when
/// no transaction is open, so the caller renders nothing rather than a zero.
export function elapsedLabel(
  startedAtMs: number | null | undefined,
  nowMs: number,
): string | null {
  const total = elapsedSeconds(startedAtMs, nowMs);
  if (total === null) return null;
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

const TRANSACTION_LABELS = {
  none: "None",
  active: "Open",
  failed: "Failed",
} as const;

export interface TransactionStatus {
  label: string;
  elapsed: string | null;
  warn: boolean;
}

/// What the session is holding open, how long it has held it, and whether that
/// has become the server's problem. ADR-005 requires the duration to be visible
/// and a configurable threshold to raise a warning; the threshold applies to
/// the transaction's age, not to how long it has been idle, because the latter
/// resets on every statement and would never warn about a block that issues one
/// statement a minute while holding its locks all afternoon.
export function transactionStatus(
  tab: QueryTab,
  nowMs: number,
  warnAfter: number,
): TransactionStatus {
  const transaction = tab.snapshot?.transaction ?? "none";
  const startedAt = tab.snapshot?.transactionStartedAt ?? null;
  const seconds =
    transaction === "none" ? null : elapsedSeconds(startedAt, nowMs);
  // Idle inside an open transaction is the state the server pays for: the block
  // holds its locks while nothing executes. A statement that is still running
  // is working, and warning about it teaches the user to ignore the warning.
  const warn =
    seconds !== null && seconds >= warnAfter && sessionState(tab) === "idle";
  return {
    label: TRANSACTION_LABELS[transaction],
    elapsed: transaction === "none" ? null : elapsedLabel(startedAt, nowMs),
    warn,
  };
}

export const DEFAULT_WARN_AFTER_SECONDS = 60;

/// The stored threshold, or the default for anything that is not a whole
/// number of seconds from one — an empty store, a zero, a negative, a fraction
/// below one, or text.
export function warnAfterSeconds(raw: string | null | undefined): number {
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value >= 1
    ? value
    : DEFAULT_WARN_AFTER_SECONDS;
}
