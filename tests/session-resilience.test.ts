import { describe, expect, it, vi } from "vitest";
import {
  QuerySessions,
  REVIVED_NOTICE,
  revivable,
  serverLabel,
  type QueryApi,
  type SessionSnapshot,
} from "../src/queries/sessions";
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
} from "../src/settings/preferences";

const live: SessionSnapshot = {
  profileId: "p",
  engine: "postgresql",
  activity: "idle",
  transaction: "none",
  affinity: "clean",
  connected: true,
  queryId: null,
  transactionStartedAt: null,
  capabilities: [],
};
const lostClean: SessionSnapshot = { ...live, connected: false };

type Execute = (...args: Parameters<QueryApi["execute"]>) => Promise<any>;

function fixture(reconnected: SessionSnapshot = live) {
  const calls: string[] = [];
  const api = {
    execute: vi.fn<Execute>(async (tabId, _profile, queryId) => {
      calls.push(`execute ${tabId}`);
      return {
        queryId,
        status: "completed",
        session: live,
        result: { resultId: queryId, status: "completed", sets: [] },
      };
    }),
    cancel: vi.fn(async () => {}),
    snapshot: vi.fn(async (_tabId: string) => lostClean as SessionSnapshot),
    reconnect: vi.fn(async (tabId: string) => {
      calls.push(`reconnect ${tabId}`);
      return reconnected;
    }),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
    resultDescriptor: vi.fn(async () => null as any),
    setResultActive: vi.fn(async () => {}),
    releaseResult: vi.fn(async () => {}),
    closeKeepingResults: vi.fn(async () => {}),
  };
  let sequence = 0;
  const sessions = new QuerySessions(api, () => `query-${++sequence}`);
  return { api, calls, sessions };
}

/** A bound tab whose last snapshot says its session is gone. */
function lostTab(
  sessions: QuerySessions,
  id: string,
  snapshot: SessionSnapshot,
  profileId = "p",
) {
  sessions.select(id, profileId);
  const tab = sessions.get(id);
  tab.bound = true;
  tab.snapshot = { ...snapshot, profileId };
}

describe("reopening a lost session", () => {
  it("only a clean session with no transaction is revivable", () => {
    expect(revivable(lostClean)).toBe(true);
    expect(revivable(live)).toBe(false);
    expect(revivable({ ...lostClean, affinity: "unknown" })).toBe(false);
    expect(revivable({ ...lostClean, transaction: "active" })).toBe(false);
    expect(revivable(null)).toBe(false);
  });

  it("reconnects before running when nothing would be lost", async () => {
    const { calls, sessions } = fixture();
    lostTab(sessions, "a", lostClean);
    await sessions.run("a", "SELECT 1");
    expect(calls).toEqual(["reconnect a", "execute a"]);
    expect(sessions.get("a").notice).toBe(REVIVED_NOTICE);
    expect(sessions.get("a").error).toBe("");
  });

  it("leaves a session that held state for the user to reconnect", async () => {
    const { calls, sessions } = fixture();
    lostTab(sessions, "a", { ...lostClean, affinity: "unknown" });
    await sessions.run("a", "SELECT 1");
    // The backend refuses the run and says the session was lost.
    expect(calls).toEqual(["execute a"]);
  });

  it("respects the preference", async () => {
    const { calls, sessions } = fixture();
    sessions.autoReconnect = () => false;
    lostTab(sessions, "a", lostClean);
    await sessions.run("a", "SELECT 1");
    expect(calls).toEqual(["execute a"]);
  });

  it("does not run on a server the connection did not reach before", async () => {
    const warning =
      "This connection now reaches a different PostgreSQL cluster (system identifier 1 → 2).";
    const { calls, sessions } = fixture({ ...live, serverWarning: warning });
    lostTab(sessions, "a", lostClean);
    await sessions.run("a", "DELETE FROM orders");
    expect(calls).toEqual(["reconnect a"]);
    expect(sessions.get("a").error).toContain(warning);
    expect(sessions.get("a").error).toContain("Nothing was run");
  });
});

describe("reconnecting every tab of a connection", () => {
  it("reconnects only the lost tabs of that connection, one at a time", async () => {
    const { api, calls, sessions } = fixture();
    lostTab(sessions, "a", { ...lostClean, affinity: "unknown" });
    lostTab(sessions, "b", lostClean);
    lostTab(sessions, "other", lostClean, "q");
    sessions.select("live", "p");
    sessions.get("live").bound = true;
    sessions.get("live").snapshot = live;
    expect(sessions.lostTabs("p")).toEqual(["a", "b"]);
    let running = 0;
    api.reconnect.mockImplementation(async (tabId: string) => {
      expect(++running).toBe(1);
      calls.push(`reconnect ${tabId}`);
      await Promise.resolve();
      running--;
      return live;
    });
    expect(await sessions.reconnectProfile("p")).toBe(2);
    expect(calls).toEqual(["reconnect a", "reconnect b"]);
    expect(sessions.lostTabs("p")).toEqual([]);
    expect(sessions.get("a").snapshot?.connected).toBe(true);
    expect(sessions.get("other").snapshot?.connected).toBe(false);
  });

  it("shows a loss the backend found while the tab was idle", async () => {
    const { sessions } = fixture();
    sessions.select("a", "p");
    sessions.get("a").bound = true;
    sessions.get("a").snapshot = live;
    await sessions.markLost("a");
    expect(sessions.get("a").snapshot?.connected).toBe(false);
    // An unbound tab has no session to lose.
    sessions.select("b", "p");
    await sessions.markLost("b");
    expect(sessions.get("b").snapshot).toBeNull();
  });
});

describe("server identity", () => {
  it("names the address, role and cluster", () => {
    expect(
      serverLabel({
        systemIdentifier: "7290123456789012345",
        standby: false,
        address: "10.0.0.5:5432",
        database: "app",
      }),
    ).toBe("10.0.0.5:5432 · primary · cluster …012345");
    expect(
      serverLabel({
        systemIdentifier: null,
        standby: true,
        address: null,
        database: "app",
      }),
    ).toBe("standby");
  });
});

describe("auto-reconnect preference", () => {
  it("defaults on and reads only a boolean", () => {
    expect(DEFAULT_PREFERENCES.autoReconnect).toBe(true);
    expect(normalizePreferences({}).autoReconnect).toBe(true);
    expect(normalizePreferences({ autoReconnect: false }).autoReconnect).toBe(
      false,
    );
    expect(normalizePreferences({ autoReconnect: "false" }).autoReconnect).toBe(
      true,
    );
  });
});
