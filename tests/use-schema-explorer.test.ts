import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive } from "vue";
import type { ConnectionProfile } from "../src/connections/types";
import { databaseId, ROOT } from "../src/metadata/tree";
import type {
  MetadataApi,
  MetadataNode,
  MetadataSearchHit,
} from "../src/metadata/types";
import {
  useSchemaExplorer,
  type ExplorerInput,
} from "../src/metadata/useSchemaExplorer";

const profile = (name: string, over: Partial<ConnectionProfile> = {}) =>
  ({
    id: `id-${name}`,
    name,
    engine: "postgresql",
    host: "db.example.test",
    port: 5432,
    database: "analytics",
    username: "analyst",
    tlsMode: "disable",
    caCertificatePem: null,
    connectTimeoutSeconds: 10,
    queryTimeoutSeconds: 30,
    ssh: null,
    historyEnabled: true,
    databases: [],
    hasPassword: true,
    ...over,
  }) as ConnectionProfile;

const database = (name: string): MetadataNode => ({
  id: databaseId(name),
  kind: "database",
  name,
  detail: "",
  expandable: true,
});

/**
 * The explorer's state over a server that always answers, with the backend's
 * two events in hand: `fire.disconnected` and `fire.invalidated` are the
 * callbacks it subscribed, so what an event does to the tree can be read
 * without a window.
 */
function explorer(over: Partial<ExplorerInput> = {}) {
  const input = reactive<ExplorerInput>({
    profiles: [],
    madeFolders: [],
    sessionProfileId: "",
    sessionActive: false,
    ...over,
  });
  const api: MetadataApi = {
    searchPath: vi.fn(async () => []),
    enumLabels: vi.fn(async () => []),
    children: vi.fn(async () => ({
      nodes: [database("analytics")],
      truncated: false,
      source: "server" as const,
      loadedAtMs: Date.now(),
      warning: null,
    })),
    search: vi.fn(async () => ({
      hits: [],
      truncated: false,
      scope: [],
      failures: [],
    })),
    ddl: vi.fn(async () => ""),
    definitionSql: vi.fn(async () => ({ sql: "", title: "", database: "" })),
    tableStructure: () => Promise.reject(new Error("unused")),
    columnTypes: async () => [],
    objectSql: vi.fn(async () => ({ sql: "", title: "", database: "" })),
    relation: vi.fn(async () => {
      throw new Error("unused");
    }),
    refresh: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
  };
  const fire = {
    disconnected: (_profileId: string) => {},
    invalidated: (_profileId: string) => {},
  };
  const stopped = { disconnected: vi.fn(), invalidated: vi.fn() };
  const scrollToSelected = vi.fn();
  const failing = { listeners: false };
  const state = useSchemaExplorer(input, {
    api,
    available: true,
    scrollToSelected,
    onDisconnected: async (callback) => {
      if (failing.listeners) throw new Error("no event bridge");
      fire.disconnected = callback;
      return stopped.disconnected;
    },
    onInvalidated: async (callback) => {
      fire.invalidated = callback;
      return stopped.invalidated;
    },
  });
  return { input, api, fire, stopped, scrollToSelected, failing, ...state };
}

/** Let the watchers and the loads they start run out. */
const settle = async () => {
  for (let i = 0; i < 4; i++) await nextTick();
};

afterEach(() => vi.useRealTimers());

describe("opening what the active tab is bound to", () => {
  it("opens and loads the connection the session chose", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    it0.input.sessionProfileId = "id-alpha";
    await settle();
    expect(it0.opened("id-alpha")).toBe(true);
    expect(it0.api.children).toHaveBeenCalledWith("id-alpha", null, false);
    expect(it0.target.value).toBe("id-alpha");
    expect(it0.rows.value.map((row) => row.kind)).toEqual([
      "connection",
      "object",
    ]);
  });

  it("selects one object across connections containing the same object IDs", async () => {
    const a = profile("alpha"),
      b = profile("beta");
    const e = explorer({ profiles: [a, b] });
    e.toggleConnection(a);
    e.toggleConnection(b);
    await settle();
    for (const row of e.rows.value)
      if (row.kind === "object" && row.row.kind === "node")
        e.activate(row.profileId, row.row, false);
    expect(
      e.rows.value
        .filter(e.selected)
        .map((row) => row.kind !== "folder" && row.profileId),
    ).toEqual([b.id]);
    e.stop();
  });

  it("keeps a collapsed connection's tree, and reopens it without another load", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    it0.toggleConnection(profile("alpha"));
    await settle();
    expect(it0.api.children).toHaveBeenCalledTimes(1);
    it0.toggleConnection(profile("alpha"));
    expect(it0.opened("id-alpha")).toBe(false);
    it0.toggleConnection(profile("alpha"));
    await settle();
    // Inside the TTL the loaded children are reused rather than re-read.
    expect(it0.api.children).toHaveBeenCalledTimes(1);
    expect(it0.rows.value).toHaveLength(2);
  });
});

describe("the backend's events", () => {
  it("pauses a disconnected connection, drops its tree and clears the search box", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    await it0.start();
    it0.toggleConnection(profile("alpha"));
    it0.searchFor("ord");
    await settle();
    it0.fire.disconnected("id-alpha");
    expect(it0.paused("id-alpha")).toBe(true);
    expect(it0.tree.profiles["id-alpha"]).toBeUndefined();
    expect(it0.term.value).toBe("");
    // Paused means paused: the next invalidation must not reload it either.
    const loads = (it0.api.children as ReturnType<typeof vi.fn>).mock.calls
      .length;
    it0.fire.invalidated("id-alpha");
    await settle();
    expect(it0.api.children).toHaveBeenCalledTimes(loads);
  });

  it("reloads an invalidated connection that is open, and forgets one that is not", async () => {
    const it0 = explorer({ profiles: [profile("alpha"), profile("beta")] });
    await it0.start();
    it0.toggleConnection(profile("alpha"));
    it0.toggleConnection(profile("beta"));
    await settle();
    // Collapsing keeps beta's tree; it is the closed case, not a forgotten one.
    it0.toggleConnection(profile("beta"));
    expect(it0.tree.profiles["id-beta"]).toBeDefined();

    it0.fire.invalidated("id-alpha");
    it0.fire.invalidated("id-beta");
    await settle();
    // A DDL event has already discarded the backend cache, so the tree asks
    // for children again rather than asking it to discard once more.
    expect(it0.api.refresh).not.toHaveBeenCalled();
    expect(it0.api.children).toHaveBeenCalledWith("id-alpha", null, true);
    expect(it0.tree.profiles["id-beta"]).toBeUndefined();
  });

  it("says so when automatic updates cannot be subscribed at all", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    it0.failing.listeners = true;
    await it0.start();
    expect(it0.listenerError.value).toContain("Use Refresh");
  });

  it("unsubscribes both events when the explorer goes away", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    await it0.start();
    it0.stop();
    expect(it0.stopped.disconnected).toHaveBeenCalled();
    expect(it0.stopped.invalidated).toHaveBeenCalled();
  });
});

describe("profiles changing under the tree", () => {
  it("drops the tree, the open state and the focus of a deleted profile", async () => {
    const it0 = explorer({ profiles: [profile("alpha"), profile("beta")] });
    it0.toggleConnection(profile("beta"));
    await settle();
    expect(it0.target.value).toBe("id-beta");
    it0.input.profiles = [profile("alpha")];
    await settle();
    expect(it0.opened("id-beta")).toBe(false);
    expect(it0.tree.profiles["id-beta"]).toBeUndefined();
    expect(it0.target.value).toBe("");
  });

  // A tree must not outlive the server it was read from: a profile pointed at
  // a different host is a different server, whatever its name still says.
  it("reloads an open connection whose target changed", async () => {
    const alpha = profile("alpha");
    const it0 = explorer({ profiles: [alpha] });
    it0.toggleConnection(alpha);
    await settle();
    const loads = (it0.api.children as ReturnType<typeof vi.fn>).mock.calls
      .length;
    it0.input.profiles = [profile("alpha", { host: "other.example.test" })];
    await settle();
    expect(it0.api.children).toHaveBeenCalledTimes(loads + 1);
    expect(it0.tree.profiles["id-alpha"]?.nodes[ROOT]?.children).toHaveLength(
      1,
    );
  });
});

describe("searching", () => {
  it("shows the term at once and asks the server only once typing settles", async () => {
    vi.useFakeTimers();
    const it0 = explorer({ profiles: [profile("alpha")] });
    it0.toggleConnection(profile("alpha"));
    it0.searchFor("or");
    it0.searchFor("ord");
    expect(it0.term.value).toBe("ord");
    expect(it0.api.search).not.toHaveBeenCalled();
    vi.advanceTimersByTime(180);
    expect(it0.api.search).toHaveBeenCalledTimes(1);
    expect(it0.api.search).toHaveBeenCalledWith("id-alpha", "ord", {
      databases: [],
    });
  });

  it("keeps the search text when the selected connection changes and searches the new scope", async () => {
    vi.useFakeTimers();
    const e = explorer({ profiles: [profile("alpha"), profile("beta")] });
    e.toggleConnection(profile("alpha"));
    await settle();
    e.searchFor("orders");
    e.toggleConnection(profile("beta"));
    await settle();
    vi.advanceTimersByTime(200);
    expect(e.term.value).toBe("orders");
    expect(e.api.search).toHaveBeenCalledWith("id-beta", "orders", {
      databases: [],
    });
    expect(e.api.search).not.toHaveBeenCalledWith(
      "id-alpha",
      "orders",
      expect.anything(),
    );
  });
  it("puts a revealed hit in view, once the tree has drawn it", async () => {
    const it0 = explorer({ profiles: [profile("alpha")] });
    it0.toggleConnection(profile("alpha"));
    await settle();
    const hit: MetadataSearchHit = {
      database: "analytics",
      namespace: "analytics",
      object: "analytics",
      column: null,
      kind: "database",
      path: [databaseId("analytics")],
    };
    await it0.reveal(hit);
    expect(it0.tree.profiles["id-alpha"]?.selectedId).toBe(
      databaseId("analytics"),
    );
    expect(it0.scrollToSelected).toHaveBeenCalled();
  });
});
