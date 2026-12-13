import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type Ref } from "vue";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import type { ConnectionProfile } from "../src/connections/types";
import {
  completionStatusFor,
  useConsoleMetadata,
} from "../src/metadata/useConsoleMetadata";
import {
  CATALOG_TTL_MS,
  CompletionCatalog,
  CONSUMER_DEADLINE_MS,
  MAX_COLUMN_ENTRIES,
  MAX_COMPLETION_CONTEXTS,
  RETRY_AFTER_MS,
} from "../src/metadata/completionCatalog";
import { sqlLanguage, sqlLanguageFor } from "../src/editor/config";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataChildren, MetadataNode } from "../src/metadata/types";

afterEach(() => {
  vi.useRealTimers();
});

const node = (kind: MetadataNode["kind"], name: string) => ({
  id: name,
  kind,
  name,
  detail: kind === "column" ? "int4" : "",
  expandable: kind !== "column",
});
const reply = (nodes: MetadataNode[]): MetadataChildren => ({
  nodes,
  truncated: false,
  source: "server",
  loadedAtMs: 0,
  warning: null,
});
const listings: Record<string, MetadataNode[]> = {
  [databaseId("shop")]: [node("namespace", "public")],
  [namespaceId("shop", "public")]: [node("table", "orders")],
  [relationId("shop", "public", "orders")]: [
    node("column", "id"),
    node("column", "total"),
  ],
};

/** A server whose reads wait until released, one by one or all at once. */
function server(options: { fail?: boolean } = {}) {
  const asked: (string | null)[] = [];
  const waiting: (() => void)[] = [];
  let hold = false;
  let fail = options.fail ?? false;
  return {
    asked,
    hold(on = true) {
      hold = on;
    },
    fail(on = true) {
      fail = on;
    },
    release() {
      waiting.splice(0).forEach((go) => go());
    },
    api: {
      async searchPath() {
        return ["public"];
      },
      async children(_profile: string, parent: string | null) {
        asked.push(parent);
        if (hold) await new Promise<void>((go) => waiting.push(go));
        if (fail) throw new Error("connection refused");
        return reply(listings[parent ?? ""] ?? []);
      },
    },
  };
}

const profile = (over: Partial<ConnectionProfile> = {}) =>
  ({
    id: "p",
    name: "Shop",
    engine: "postgresql",
    host: "db.example.test",
    port: 5432,
    database: "shop",
    username: "u",
    tlsMode: "disable",
    caCertificatePem: null,
    connectTimeoutSeconds: 10,
    queryTimeoutSeconds: 30,
    ssh: null,
    historyEnabled: false,
    databases: [],
    hasPassword: true,
    targetKey: "route-1",
    ...over,
  }) as ConnectionProfile;

function mount(
  api: ReturnType<typeof server>["api"],
  refs: {
    profile?: Ref<ConnectionProfile | undefined>;
    database?: Ref<string>;
    searchPath?: Ref<string[] | null>;
    searchPathUnknown?: Ref<boolean>;
    routeCurrent?: Ref<boolean>;
    sessionDatabase?: Ref<string | null | undefined>;
  } = {},
) {
  const scope = effectScope();
  const state = {
    profile: refs.profile ?? ref<ConnectionProfile | undefined>(profile()),
    database: refs.database ?? ref("shop"),
    searchPath: refs.searchPath ?? ref<string[] | null>(null),
    searchPathUnknown: refs.searchPathUnknown ?? ref(false),
    routeCurrent: refs.routeCurrent ?? ref(true),
    sessionDatabase:
      refs.sessionDatabase ?? ref<string | null | undefined>(undefined),
  };
  const metadata = scope.run(() =>
    useConsoleMetadata({
      ...state,
      api,
      desktop: true,
      onInvalidated: async () => () => {},
    }),
  )!;
  return { ...state, metadata, scope };
}

/** Run the editor's catalog source at `|`, optionally as a view would. */
async function complete(
  sql: string,
  loader: NonNullable<
    ReturnType<typeof mount>["metadata"]["completion"]["value"]
  >,
  options: { explicit?: boolean; view?: () => EditorState } = {},
) {
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  const state = EditorState.create({
    doc,
    // Installed as the editor installs it, so "still current" means the same.
    extensions: sqlLanguage.of(sqlLanguageFor("postgresql", loader)),
  });
  const view = options.view
    ? ({
        get state() {
          return options.view!();
        },
      } as EditorView)
    : undefined;
  const context = new CompletionContext(
    state,
    pos,
    options.explicit ?? true,
    view,
  );
  const [local, catalog] = state.languageDataAt<
    (
      context: CompletionContext,
    ) => CompletionResult | null | Promise<CompletionResult | null>
  >("autocomplete", pos);
  return { state, local: () => local(context), catalog: catalog(context) };
}
const labels = (result: CompletionResult | null) =>
  result?.options.map((option) => option.label) ?? null;

describe("reading", () => {
  it("reads nothing before the editor asks, and keywords never wait", async () => {
    const { api, asked, hold } = server();
    hold();
    const { metadata } = mount(api);
    const loader = metadata.completion.value!;
    expect(loader).not.toBeNull();
    expect(asked).toEqual([]);
    const { local, catalog } = await complete(
      "SELECT o.id FROM orders o WHERE t|",
      loader,
    );
    expect(labels(local() as CompletionResult)).toContain("true");
    expect(asked.length).toBeGreaterThan(0);
    void catalog;
  });

  it("reads one column listing for an alias on a cold cache", async () => {
    const { api, asked } = server();
    const { metadata } = mount(api);
    const { catalog } = await complete(
      "SELECT o.| FROM orders o",
      metadata.completion.value!,
    );
    expect(labels(await catalog)).toEqual(["id", "total"]);
    expect(
      asked.filter(
        (parent) => parent === relationId("shop", "public", "orders"),
      ),
    ).toHaveLength(1);
  });

  it("shares one read between attempts asking for the same thing", async () => {
    const { api, asked, hold, release } = server();
    hold();
    const { metadata } = mount(api);
    const loader = metadata.completion.value!;
    const first = (await complete("SELECT o.| FROM orders o", loader)).catalog;
    const second = (await complete("SELECT x.| FROM orders x", loader)).catalog;
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
      release();
      await new Promise((go) => setTimeout(go, 0));
    }
    expect(labels(await first)).toEqual(["id", "total"]);
    expect(labels(await second)).toEqual(["id", "total"]);
    expect(asked.filter((p) => p === databaseId("shop"))).toHaveLength(1);
    expect(
      asked.filter((p) => p === relationId("shop", "public", "orders")),
    ).toHaveLength(1);
  });
});

describe("deadline", () => {
  it("stops waiting after 2 seconds, keeps the read, and reports it", async () => {
    vi.useFakeTimers();
    const { api, asked, hold, release } = server();
    hold();
    const { metadata } = mount(api);
    const loader = metadata.completion.value!;
    const { catalog } = await complete("SELECT o.| FROM orders o", loader);
    await vi.advanceTimersByTimeAsync(CONSUMER_DEADLINE_MS);
    expect(await catalog).toBeNull();
    expect(metadata.completionStatus.value?.label).toBe(
      "Completion is partial",
    );
    expect(metadata.completionStatus.value?.title).toContain("2 seconds");
    // The read was not cancelled: once it lands, the next attempt uses it.
    hold(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    const readsBefore = asked.length;
    const again = (await complete("SELECT o.| FROM orders o", loader)).catalog;
    await vi.advanceTimersByTimeAsync(0);
    expect(labels(await again)).toEqual(["id", "total"]);
    expect(asked.length - readsBefore).toBeLessThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(metadata.completionStatus.value).toBeNull();
  });
});

describe("freshness", () => {
  it("shows an expired answer as stale while reading it again", async () => {
    let now = 1_000_000;
    const { api, asked } = server();
    const catalog = new CompletionCatalog(api, { now: () => now });
    const config = catalog.config(profile(), "shop", null);
    const first = config.request({ explicit: true });
    await first.visibleRelations();
    first.finish();
    const reads = asked.length;
    now += CATALOG_TTL_MS + 1;
    const second = config.request({ explicit: false });
    expect((await second.visibleRelations()).map(({ name }) => name)).toEqual([
      "orders",
    ]);
    expect(second.reasons.has("stale")).toBe(true);
    await new Promise((go) => setTimeout(go, 0));
    expect(asked.length).toBeGreaterThan(reads);
    const third = config.request({ explicit: false });
    await third.visibleRelations();
    expect(third.reasons.has("stale")).toBe(false);
  });

  it("does not retry a failed read on every keystroke, only when asked", async () => {
    let now = 1_000_000;
    const { api, asked, fail } = server({ fail: true });
    const catalog = new CompletionCatalog(api, { now: () => now });
    const config = catalog.config(profile(), "shop", null);
    const first = config.request({ explicit: false });
    expect(await first.visibleRelations()).toEqual([]);
    expect(first.reasons.has("offline")).toBe(true);
    const reads = asked.length;
    const typed = config.request({ explicit: false });
    await typed.visibleRelations();
    expect(asked.length).toBe(reads);
    fail(false);
    const asked_ = config.request({ explicit: true });
    expect((await asked_.visibleRelations()).map(({ name }) => name)).toEqual([
      "orders",
    ]);
    // Typing retries on its own only after a pause.
    fail(true);
    catalog.forget("p");
    const later = catalog.config(profile(), "shop", null);
    await later.request({ explicit: false }).visibleRelations();
    const failed = asked.length;
    now += RETRY_AFTER_MS + 1;
    await later.request({ explicit: false }).visibleRelations();
    expect(asked.length).toBeGreaterThan(failed);
  });
});

describe("invalidation and switching", () => {
  it("drops a read that lands after invalidation, and retires the loader", async () => {
    const { api, asked, hold, release } = server();
    hold();
    const { metadata } = mount(api);
    const loader = metadata.completion.value!;
    const pending = (await complete("SELECT * FROM ord|", loader)).catalog;
    await Promise.resolve();
    metadata.forget("p");
    release();
    hold(false);
    await pending;
    const fresh = metadata.completion.value!;
    expect(fresh).not.toBe(loader);
    const reads = asked.length;
    expect(
      labels(await (await complete("SELECT * FROM ord|", fresh)).catalog),
    ).toContain("orders");
    // Nothing from before the invalidation was kept: the database is read again.
    expect(asked.slice(reads)).toContain(databaseId("shop"));
  });

  it("gives another route, database, path or engine its own loader and reads", async () => {
    const { api } = server();
    const mounted = mount(api);
    const loaders = new Set([mounted.metadata.completion.value]);
    mounted.profile.value = profile({ targetKey: "route-2" });
    loaders.add(mounted.metadata.completion.value);
    mounted.database.value = "other";
    loaders.add(mounted.metadata.completion.value);
    mounted.searchPath.value = ["sales"];
    loaders.add(mounted.metadata.completion.value);
    mounted.profile.value = profile({
      targetKey: "route-2",
      engine: "clickhouse",
    });
    loaders.add(mounted.metadata.completion.value);
    expect(loaders.size).toBe(5);
    expect((await mounted.metadata.completion.value!())?.engine).toBe(
      "clickhouse",
    );
  });

  it("offers no catalog completion while the session runs on the previous route", () => {
    const { api } = server();
    const routeCurrent = ref(false);
    const { metadata } = mount(api, { routeCurrent });
    expect(metadata.completion.value).toBeNull();
    expect(metadata.completionStatus.value?.label).toBe("Completion paused");
    routeCurrent.value = true;
    expect(metadata.completion.value).not.toBeNull();
    expect(metadata.completionStatus.value).toBeNull();
  });

  it("does not borrow the default path while a session path read is deferred", async () => {
    const { api } = server();
    const unknown = ref(true);
    const mounted = mount(api, { searchPathUnknown: unknown });
    const deferred = mounted.metadata.completion.value!;
    expect(
      labels(await (await complete("SELECT * FROM ord|", deferred)).catalog),
    ).not.toContain("orders");
    expect(
      labels(
        await (
          await complete("SELECT * FROM public.ord|", deferred)
        ).catalog,
      ),
    ).toContain("orders");
    mounted.searchPath.value = ["public"];
    unknown.value = false;
    const refreshed = mounted.metadata.completion.value!;
    expect(refreshed).not.toBe(deferred);
    expect(
      labels(await (await complete("SELECT * FROM ord|", refreshed)).catalog),
    ).toContain("orders");
  });

  it("shows one context's status only while that context is in front", async () => {
    vi.useFakeTimers();
    const { api, hold } = server();
    hold();
    const mounted = mount(api);
    const { catalog } = await complete(
      "SELECT o.| FROM orders o",
      mounted.metadata.completion.value!,
    );
    await vi.advanceTimersByTimeAsync(CONSUMER_DEADLINE_MS);
    await catalog;
    expect(mounted.metadata.completionStatus.value).not.toBeNull();
    mounted.database.value = "other";
    await nextTick();
    expect(mounted.metadata.completionStatus.value).toBeNull();
  });

  it("does not show a list read for a configuration the editor has left", async () => {
    const { api, hold, release } = server();
    hold();
    const { metadata } = mount(api);
    const loader = metadata.completion.value!;
    let viewState: EditorState | null = null;
    const started = await complete("SELECT o.| FROM orders o", loader, {
      view: () => viewState!,
    });
    viewState = started.state;
    // The editor moves on — another tab, engine or route — before the read lands.
    viewState = started.state.update({
      effects: sqlLanguage.reconfigure(sqlLanguageFor("clickhouse", null)),
    }).state;
    hold(false);
    for (let i = 0; i < 5; i++) {
      release();
      await new Promise((go) => setTimeout(go, 0));
    }
    expect(await started.catalog).toBeNull();
  });

  it("drops a CTE's columns if its projection changed while they were read", async () => {
    const sql = "WITH r AS (SELECT * FROM orders) SELECT r.| FROM r";
    for (const [edit, expected] of [
      // The CTE was rewritten: the list would describe text that is gone.
      [
        { from: sql.indexOf("*"), to: sql.indexOf("*") + 1, insert: "id AS x" },
        null,
      ],
      // Only the name at the cursor grew: the list still applies.
      [{ from: sql.indexOf("|"), insert: "i" }, ["id", "total"]],
    ] as const) {
      const { api, hold, release } = server();
      hold();
      const { metadata } = mount(api);
      let viewState: EditorState | null = null;
      const started = await complete(sql, metadata.completion.value!, {
        view: () => viewState!,
      });
      viewState = started.state.update({ changes: edit }).state;
      hold(false);
      for (let i = 0; i < 5; i++) {
        release();
        await new Promise((go) => setTimeout(go, 0));
      }
      expect(labels(await started.catalog)).toEqual(expected);
    }
  });

  it("stops reporting when its component goes away", async () => {
    vi.useFakeTimers();
    const { api, hold } = server();
    hold();
    const { metadata, scope } = mount(api);
    const { catalog } = await complete(
      "SELECT o.| FROM orders o",
      metadata.completion.value!,
    );
    scope.stop();
    await vi.advanceTimersByTimeAsync(CONSUMER_DEADLINE_MS);
    await catalog;
    expect(metadata.completionStatus.value).toBeNull();
  });
});

describe("the session's confirmed database", () => {
  const events = {
    "": [node("database", "default"), node("database", "analytics")],
    [databaseId("default")]: [node("table", "hits")],
    [databaseId("analytics")]: [node("table", "Events")],
  };
  function clickhouseServer() {
    const asked: (string | null)[] = [];
    return {
      asked,
      api: {
        async searchPath() {
          return [];
        },
        async children(_profile: string, parent: string | null) {
          asked.push(parent);
          return reply(events[(parent ?? "") as keyof typeof events] ?? []);
        },
      },
    };
  }
  const clickhouse = () =>
    ref<ConnectionProfile | undefined>(
      profile({ engine: "clickhouse", database: "default" }),
    );

  it("resolves unqualified names where the session is, once the server says so", async () => {
    const { api, asked } = clickhouseServer();
    const sessionDatabase = ref<string | null | undefined>(undefined);
    const mounted = mount(api as never, {
      profile: clickhouse(),
      database: ref("default"),
      sessionDatabase,
    });
    const before = (await mounted.metadata.completion.value!())!.request({
      explicit: true,
    });
    expect((await before.visibleRelations()).map(({ name }) => name)).toEqual([
      "hits",
    ]);
    sessionDatabase.value = "analytics";
    const after = (await mounted.metadata.completion.value!())!.request({
      explicit: true,
    });
    expect((await after.visibleRelations()).map(({ name }) => name)).toEqual([
      "Events",
    ]);
    expect(asked).toEqual([databaseId("default"), databaseId("analytics")]);
    // The tab's own database, which a new session opens in, is unchanged.
    expect(mounted.database.value).toBe("default");
  });

  it("completes only qualified names while the session's database is unknown", async () => {
    const { api } = clickhouseServer();
    const mounted = mount(api as never, {
      profile: clickhouse(),
      database: ref("default"),
      sessionDatabase: ref<string | null | undefined>(null),
    });
    const request = (await mounted.metadata.completion.value!())!.request({
      explicit: true,
    });
    expect(await request.visibleRelations()).toEqual([]);
    expect(await request.resolve(["hits"])).toBeNull();
    expect(
      (await request.relationsIn("analytics")).map(({ name }) => name),
    ).toEqual(["Events"]);
    request.finish();
    expect(mounted.metadata.completionStatus.value?.title).toContain(
      "could not be confirmed",
    );
  });
});

describe("bounds", () => {
  it("keeps at most 100 databases and 500 column listings", async () => {
    const { api } = server();
    const catalog = new CompletionCatalog(api);
    for (let i = 0; i <= MAX_COMPLETION_CONTEXTS; i++) {
      const request = catalog
        .config(profile(), `db${i}`, ["public"])
        .request({ explicit: true });
      await request.relationsIn(`db${i}`);
      request.finish();
    }
    expect(catalog.size.contexts).toBe(MAX_COMPLETION_CONTEXTS);
    const config = catalog.config(profile(), "shop", null);
    for (let i = 0; i <= MAX_COLUMN_ENTRIES; i++) {
      const request = config.request({ explicit: true });
      await request.columns({
        namespace: "public",
        name: `t${i}`,
        kind: "table",
      });
      request.finish();
    }
    expect(catalog.size.columns).toBe(MAX_COLUMN_ENTRIES);
  });
});

describe("completionStatusFor", () => {
  it("names a stale answer apart from a partial one", () => {
    expect(completionStatusFor([])).toBeNull();
    expect(completionStatusFor(["stale"])?.label).toBe(
      "Completion may be out of date",
    );
    expect(completionStatusFor(["stale", "truncated"])?.label).toBe(
      "Completion is partial",
    );
    expect(completionStatusFor(["relations"])?.title).toContain("16");
  });
});

it("retires cached labels and pending loaders on disconnect and metadata invalidation", async () => {
  const scope = effectScope();
  const enumLabels = vi.fn(async () => ["ready"]);
  const listeners: ((id: string) => void)[] = [];
  const subscribe = async (fn: (id: string) => void) => {
    listeners.push(fn);
    return () => {};
  };
  const p = profile();
  const mounted = scope.run(() =>
    useConsoleMetadata({
      profile: ref(p),
      database: ref("shop"),
      api: { ...server().api, enumLabels },
      desktop: true,
      onInvalidated: subscribe,
      onDisconnected: subscribe,
      onCompletionReset: subscribe,
    }),
  )!;
  const request = async () =>
    (await mounted.completion.value!())!.request({ explicit: true });
  const orders = {
    kind: "table" as const,
    name: "orders",
    namespace: "public",
  };
  for (const retire of listeners) {
    const r = await request();
    expect(await r.enumLabels!(orders, "status")).toEqual(["ready"]);
    retire(p.id);
    expect(r.current!()).toBe(false);
    r.finish();
  }
  expect(enumLabels).toHaveBeenCalledTimes(3);
  scope.stop();
});
