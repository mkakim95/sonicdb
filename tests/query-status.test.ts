import { describe, expect, it } from "vitest";
import {
  canRunQuery,
  connectionState,
  connectionLabel,
  elapsedLabel,
  sessionLabel,
  sessionState,
  transactionStatus,
  warnAfterSeconds,
  worstConnectionState,
} from "../src/queries/status";
import type { SessionSnapshot, QueryTab } from "../src/queries/sessions";

function snapshot(over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    profileId: "p",
    engine: "postgresql",
    activity: "idle",
    transaction: "none",
    affinity: "clean",
    connected: true,
    queryId: null,
    transactionStartedAt: null,
    capabilities: ["manualTransactions"],
    ...over,
  };
}

function tab(over: Partial<QueryTab> = {}): QueryTab {
  return {
    profileId: "p",
    database: "",
    bound: false,
    busy: false,
    checking: false,
    closing: false,
    cancelling: false,
    queryId: null,
    snapshot: null,
    outcome: null,
    latestExecution: null,
    results: [],
    nextResultOrdinal: 1,
    selectedSetIndex: 0,
    latestResultId: null,
    transactionMode: "auto",
    error: "",
    notice: "",
    ...over,
  };
}

// A tab that has run a query and is sitting at the prompt.
function connected(over: Partial<QueryTab> = {}): QueryTab {
  return tab({ bound: true, snapshot: snapshot(), ...over });
}

// A query in flight whose snapshot the backend has already reported.
function running(queryId = "q", over: Partial<QueryTab> = {}): QueryTab {
  return tab({
    bound: true,
    busy: true,
    queryId,
    snapshot: snapshot({ activity: "running", queryId }),
    ...over,
  });
}

describe("per-tab session state", () => {
  it("passes each reported activity through under its own word", () => {
    for (const activity of [
      "idle",
      "connecting",
      "running",
      "cancelling",
      "draining",
    ] as const)
      expect(
        sessionState(
          tab({
            bound: true,
            busy: true,
            queryId: "q",
            snapshot: snapshot({ activity, queryId: "q" }),
          }),
        ),
      ).toBe(activity);
  });

  it("reports a reservation as connecting, because no session exists yet", () => {
    // Bound and busy, but the backend has not reported a snapshot for this
    // query: the session is being established, which is not idleness.
    expect(sessionState(tab({ bound: true, busy: true, queryId: "q" }))).toBe(
      "connecting",
    );
    // A snapshot left over from the previous query is not this query's state.
    expect(
      sessionState(
        tab({
          bound: true,
          busy: true,
          queryId: "q2",
          snapshot: snapshot({ activity: "idle", queryId: "q1" }),
        }),
      ),
    ).toBe("connecting");
  });

  it("reports a cancellation asked for before the backend confirmed it", () => {
    expect(
      sessionState(
        tab({ bound: true, busy: true, cancelling: true, queryId: "q" }),
      ),
    ).toBe("cancelling");
  });

  it("lets closing outrank every other state", () => {
    expect(sessionState(running("q", { closing: true }))).toBe("disconnecting");
    expect(sessionState(connected({ closing: true }))).toBe("disconnecting");
    expect(sessionState(tab({ closing: true }))).toBe("disconnecting");
  });

  it("separates a session that was lost from one that never existed", () => {
    // A snapshot that says the session is gone: state was lost, and the user
    // has to disconnect before running again.
    expect(
      sessionState(connected({ snapshot: snapshot({ connected: false }) })),
    ).toBe("lost");
    // Bound with no snapshot at all is the first connect having failed.
    // Nothing was lost, so claiming loss would overstate what happened.
    expect(sessionState(tab({ bound: true }))).toBe("disconnected");
    expect(sessionState(tab())).toBe("disconnected");
  });

  it("reports a settled session as idle", () => {
    expect(sessionState(connected())).toBe("idle");
  });

  it("gives every state exactly one spelling", () => {
    expect(
      (
        [
          "disconnecting",
          "connecting",
          "running",
          "cancelling",
          "draining",
          "idle",
          "lost",
          "disconnected",
        ] as const
      ).map(sessionLabel),
    ).toEqual([
      "Disconnecting",
      "Connecting",
      "Running",
      "Cancelling",
      "Draining",
      "Idle",
      "Lost",
      "Disconnected",
    ]);
  });
});

describe("per-profile connection state", () => {
  it("counts no session for a profile nothing is bound to", () => {
    expect(connectionState([], "p")).toBe("none");
    // Choosing a profile in a tab's selector does not open a session.
    expect(connectionState([tab({ profileId: "p" })], "p")).toBe("none");
    // Nor does a first connect that failed and left the tab bound.
    expect(connectionState([tab({ profileId: "p", bound: true })], "p")).toBe(
      "none",
    );
  });

  it("ignores tabs bound to other profiles", () => {
    expect(connectionState([running("q", { profileId: "other" })], "p")).toBe(
      "none",
    );
    expect(
      connectionState([connected(), running("q", { profileId: "other" })], "p"),
    ).toBe("connected");
  });

  it("rolls several tabs of one profile into one state", () => {
    expect(connectionState([connected(), connected()], "p")).toBe("connected");
    expect(connectionState([connected(), running()], "p")).toBe("busy");
    expect(
      connectionState(
        [
          connected(),
          tab({ profileId: "p", bound: true, busy: true, queryId: "q" }),
        ],
        "p",
      ),
    ).toBe("connecting");
  });

  it("treats a disconnecting tab as work in flight on the connection", () => {
    expect(connectionState([connected({ closing: true })], "p")).toBe("busy");
  });

  it("lets a lost session outrank every healthy sibling", () => {
    const lost = connected({ snapshot: snapshot({ connected: false }) });
    expect(connectionState([lost], "p")).toBe("lost");
    expect(connectionState([connected(), lost], "p")).toBe("lost");
    expect(connectionState([running(), lost], "p")).toBe("lost");
    // One tab of every state at once: loss is the only one the user must act on.
    expect(
      connectionState(
        [
          connected(),
          running(),
          tab({ profileId: "p", bound: true, busy: true, queryId: "q" }),
          lost,
        ],
        "p",
      ),
    ).toBe("lost");
  });

  it("gives every state exactly one spelling", () => {
    expect(
      (["none", "connecting", "connected", "busy", "lost"] as const).map(
        connectionLabel,
      ),
    ).toEqual(["No session", "Connecting", "Connected", "Busy", "Lost"]);
  });
});

describe("the state of a set of connections", () => {
  it("is none only when nothing in the set holds a session", () => {
    expect(worstConnectionState([])).toBe("none");
    expect(worstConnectionState(["none", "none"])).toBe("none");
  });

  it("reports the most actionable state any member is in", () => {
    expect(worstConnectionState(["none", "connected"])).toBe("connected");
    expect(worstConnectionState(["connected", "connecting"])).toBe(
      "connecting",
    );
    expect(worstConnectionState(["connected", "connecting", "busy"])).toBe(
      "busy",
    );
    expect(
      worstConnectionState(["connected", "connecting", "busy", "lost"]),
    ).toBe("lost");
  });

  it("orders its states the same way the per-profile roll-up does", () => {
    // One tab of each state under one profile must fold to the same answer as
    // the four states folded directly, or the two would drift apart.
    const lost = connected({ snapshot: snapshot({ connected: false }) });
    expect(connectionState([connected(), running(), lost], "p")).toBe(
      worstConnectionState(["connected", "busy", "lost"]),
    );
  });
});

describe("transaction duration", () => {
  const start = 1_700_000_000_000;

  it("writes minutes and seconds the way ADR-005 does", () => {
    expect(elapsedLabel(start, start)).toBe("00:00");
    expect(elapsedLabel(start, start + 9_000)).toBe("00:09");
    expect(elapsedLabel(start, start + 452_000)).toBe("07:32");
    expect(elapsedLabel(start, start + 3_599_000)).toBe("59:59");
  });

  it("adds hours only once there are any", () => {
    expect(elapsedLabel(start, start + 3_600_000)).toBe("1:00:00");
    expect(elapsedLabel(start, start + 45_296_000)).toBe("12:34:56");
  });

  it("renders no duration when no transaction is open", () => {
    expect(elapsedLabel(null, start)).toBeNull();
    expect(elapsedLabel(undefined, start)).toBeNull();
  });

  it("clamps a clock that stepped backwards instead of printing a negative", () => {
    expect(elapsedLabel(start, start - 5_000)).toBe("00:00");
  });

  it("truncates rather than rounds, so the count never runs ahead", () => {
    expect(elapsedLabel(start, start + 1_999)).toBe("00:01");
  });
});

describe("the transaction a session is holding", () => {
  const start = 1_700_000_000_000;
  const at = (seconds: number) => start + seconds * 1000;

  function holding(
    transaction: "active" | "failed",
    over: Partial<QueryTab> = {},
  ): QueryTab {
    return tab({
      bound: true,
      snapshot: snapshot({ transaction, transactionStartedAt: start }),
      ...over,
    });
  }

  it("says nothing about a session holding no transaction", () => {
    const status = transactionStatus(connected(), at(600), 60);
    expect(status).toEqual({ label: "None", elapsed: null, warn: false });
  });

  it("warns at the threshold and not one second under it", () => {
    expect(transactionStatus(holding("active"), at(59), 60).warn).toBe(false);
    expect(transactionStatus(holding("active"), at(60), 60).warn).toBe(true);
    expect(transactionStatus(holding("active"), at(59), 60).elapsed).toBe(
      "00:59",
    );
  });

  it("shows the duration of a working transaction but does not warn about it", () => {
    // Same age, same threshold, statement still running: the user can see it
    // running, and warning here would train them to ignore the warning.
    const busy = holding("active", {
      busy: true,
      queryId: "q",
      snapshot: snapshot({
        transaction: "active",
        transactionStartedAt: start,
        activity: "running",
        queryId: "q",
      }),
    });
    const status = transactionStatus(busy, at(600), 60);
    expect(status.elapsed).toBe("10:00");
    expect(status.warn).toBe(false);
  });

  it("warns about a failed transaction on the same rule, under its own name", () => {
    const status = transactionStatus(holding("failed"), at(75), 60);
    expect(status.label).toBe("Failed");
    expect(status.elapsed).toBe("01:15");
    expect(status.warn).toBe(true);
    expect(transactionStatus(holding("failed"), at(30), 60).warn).toBe(false);
  });

  it("stops warning about a session that is gone", () => {
    // Nothing is holding locks on a connection the server no longer has, and
    // the line beside it already tells the user to disconnect.
    const lost = holding("active", {
      snapshot: snapshot({
        transaction: "active",
        transactionStartedAt: start,
        connected: false,
      }),
    });
    expect(sessionState(lost)).toBe("lost");
    expect(transactionStatus(lost, at(600), 60).warn).toBe(false);
  });

  it("drops the duration and the warning together when the block ends", () => {
    const closed = tab({
      bound: true,
      snapshot: snapshot({ transaction: "none", transactionStartedAt: null }),
    });
    expect(transactionStatus(closed, at(600), 60)).toEqual({
      label: "None",
      elapsed: null,
      warn: false,
    });
  });

  it("shows no duration for a closed block, even with a start still attached", () => {
    // The two fields are reported separately, and the transaction is the one
    // that decides: a stale timestamp must not put a clock on the screen for a
    // block that is over.
    const stale = tab({
      bound: true,
      snapshot: snapshot({ transaction: "none", transactionStartedAt: start }),
    });
    expect(transactionStatus(stale, at(600), 60)).toEqual({
      label: "None",
      elapsed: null,
      warn: false,
    });
  });

  it("never warns on a transaction whose start was not reported", () => {
    const unknown = tab({
      bound: true,
      snapshot: snapshot({ transaction: "active", transactionStartedAt: null }),
    });
    const status = transactionStatus(unknown, at(600), 60);
    expect(status).toEqual({ label: "Open", elapsed: null, warn: false });
  });
});

describe("the warning threshold", () => {
  it("keeps a whole number of seconds from one", () => {
    expect(warnAfterSeconds("1")).toBe(1);
    expect(warnAfterSeconds("90")).toBe(90);
    // Seconds are counted whole, so a fraction is floored rather than kept.
    expect(warnAfterSeconds("1.9")).toBe(1);
  });

  it("falls back to sixty for anything that is not one", () => {
    for (const raw of [null, undefined, "", "   ", "0", "-5", "abc", "NaN"])
      expect(warnAfterSeconds(raw)).toBe(60);
  });
});

/**
 * The one predicate behind both the `▶ Run` button and ⌘/Ctrl+Enter. The
 * session store already refuses a busy, closing, unbound or empty
 * submission; the state it does not catch is a bound session the server has
 * since dropped, which is exactly what the button greys out for.
 */
describe("whether a tab can submit what it holds", () => {
  it("answers the same for the button and the keyboard", () => {
    expect(canRunQuery(tab(), true, true)).toBe(true);
    expect(canRunQuery(tab(), false, true)).toBe(false);
    expect(canRunQuery(tab(), true, false)).toBe(false);
    expect(canRunQuery(tab({ profileId: "" }), true, true)).toBe(false);
    expect(canRunQuery(tab({ busy: true }), true, true)).toBe(false);
    expect(canRunQuery(tab({ closing: true }), true, true)).toBe(false);
    // A session that was lost has to be disconnected before anything runs.
    expect(
      canRunQuery(
        tab({ bound: true, snapshot: snapshot({ connected: false }) }),
        true,
        true,
      ),
    ).toBe(false);
    expect(
      canRunQuery(tab({ bound: true, snapshot: snapshot() }), true, true),
    ).toBe(true);
  });
});
