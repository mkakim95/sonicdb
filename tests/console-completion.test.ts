import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sqlLanguageFor } from "../src/editor/config";
import type { Engine } from "../src/connections/types";
import { consoleDatabase } from "../src/metadata/completion";
import {
  CompletionCatalog,
  MAX_COMPLETION_NAMESPACES,
  MAX_PROFILE_READS,
  MAX_REFERENCED_RELATIONS,
  type RelationHint,
} from "../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataChildren, MetadataNode } from "../src/metadata/types";

const node = (kind: MetadataNode["kind"], name: string, detail = "") => ({
  id: name,
  kind,
  name,
  detail,
  expandable: kind !== "column",
});
const reply = (nodes: MetadataNode[], truncated = false): MetadataChildren => ({
  nodes,
  truncated,
  source: "server",
  loadedAtMs: 0,
  warning: null,
});

/** A catalog server: listings by parent id, and a log of what was read. */
function server(
  listings: Record<string, MetadataNode[]>,
  path = ["public"],
  truncated: string[] = [],
) {
  const asked: (string | null)[] = [];
  const pathReads: string[] = [];
  return {
    asked,
    pathReads,
    api: {
      async searchPath(_profile: string, database: string) {
        pathReads.push(database);
        return path;
      },
      async children(_profile: string, parent: string | null) {
        asked.push(parent);
        return reply(
          listings[parent ?? ""] ?? [],
          truncated.includes(parent ?? ""),
        );
      },
    },
  };
}
const postgres = { id: "p", engine: "postgresql" as const, targetKey: "r" };
const clickhouse = { id: "c", engine: "clickhouse" as const, targetKey: "r" };

describe("consoleDatabase", () => {
  it("is empty for the profile's own database and names any other", () => {
    expect(consoleDatabase({ database: "analytics" }, "analytics")).toBe("");
    expect(consoleDatabase({ database: "analytics" }, "reporting")).toBe(
      "reporting",
    );
  });
});

describe("PostgreSQL catalog", () => {
  const shop = {
    [databaseId("shop")]: [
      node("namespace", "public"),
      node("namespace", "sales"),
    ],
    [namespaceId("shop", "public")]: [
      node("table", "orders"),
      node("view", "order_totals"),
    ],
    [namespaceId("shop", "sales")]: [
      node("table", "orders"),
      node("view", "monthly"),
    ],
  };

  it("reads nothing until a completion attempt asks", () => {
    const { api, asked, pathReads } = server(shop);
    const config = new CompletionCatalog(api).config(postgres, "shop", null);
    config.request({ explicit: false }).finish();
    expect(asked).toEqual([]);
    expect(pathReads).toEqual([]);
  });

  it("reads only the search_path's schemas for unqualified names", async () => {
    const { api, asked } = server(shop, ["sales"]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    const visible = await request.visibleRelations();
    expect(visible.map(({ name }) => name)).toEqual(["orders", "monthly"]);
    expect(visible[0].namespace).toBe("sales");
    expect(asked).toEqual([databaseId("shop"), namespaceId("shop", "sales")]);
  });

  it("offers nothing unqualified, and reads nothing, where the path schema does not exist", async () => {
    const { api, asked } = server(shop, ["missing"]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    expect(await request.visibleRelations()).toEqual([]);
    expect(asked).toEqual([databaseId("shop")]);
  });

  it("resolves by the session's confirmed path over the role's default", async () => {
    const { api, pathReads } = server(shop, ["sales"]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", ["public", "sales"])
      .request({ explicit: true });
    expect(await request.resolve(["orders"])).toEqual({
      namespace: "public",
      name: "orders",
      kind: "table",
    });
    expect(pathReads).toEqual([]);
  });

  it("stops at the first schema on the path that has the name", async () => {
    const { api, asked } = server(shop, ["sales", "public"]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    expect((await request.resolve(["orders"]))?.namespace).toBe("sales");
    expect(asked).not.toContain(namespaceId("shop", "public"));
  });

  it("reads a named schema on demand, and never one the database lacks", async () => {
    const { api, asked } = server(shop, ["public"]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    expect(
      (await request.relationsIn("sales")).map(({ name }) => name),
    ).toEqual(["orders", "monthly"]);
    expect(await request.relationsIn("absent")).toEqual([]);
    expect(asked).toEqual([databaseId("shop"), namespaceId("shop", "sales")]);
  });

  it("reads the first 50 path schemas unasked, and any schema by name", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `schema_${i}`);
    const listings: Record<string, MetadataNode[]> = {
      [databaseId("shop")]: names.map((name) => node("namespace", name)),
    };
    for (const name of names)
      listings[namespaceId("shop", name)] = [node("table", `${name}_t`)];
    const { api, asked } = server(listings, names.slice(0, 51));
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    const visible = await request.visibleRelations();
    expect(visible).toHaveLength(MAX_COMPLETION_NAMESPACES);
    expect(request.reasons.has("namespaces")).toBe(true);
    expect(asked).not.toContain(namespaceId("shop", "schema_50"));
    expect(
      (await request.relationsIn("schema_55")).map(({ name }) => name),
    ).toEqual(["schema_55_t"]);
  });

  it("reports every listing cut at the server's limit", async () => {
    for (const cut of [
      databaseId("shop"),
      namespaceId("shop", "public"),
      relationId("shop", "public", "orders"),
    ]) {
      const { api } = server(
        {
          ...shop,
          [relationId("shop", "public", "orders")]: [node("column", "id")],
        },
        ["public"],
        [cut],
      );
      const request = new CompletionCatalog(api)
        .config(postgres, "shop", null)
        .request({ explicit: true });
      const orders = await request.resolve(["orders"]);
      await request.columns(orders!);
      expect(request.reasons.has("truncated"), cut).toBe(true);
    }
  });

  it("keeps a truncated schema list from hiding a path schema it cut off", async () => {
    const { api, asked } = server(shop, ["late"], [databaseId("shop")]);
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    await request.visibleRelations();
    expect(asked).toContain(namespaceId("shop", "late"));
  });

  it("does not resolve a later schema past an earlier truncated relation list", async () => {
    const { api } = server(
      {
        [databaseId("shop")]: [
          node("namespace", "public"),
          node("namespace", "sales"),
        ],
        [namespaceId("shop", "public")]: [node("table", "a_first")],
        [namespaceId("shop", "sales")]: [node("table", "orders")],
      },
      ["public", "sales"],
      [namespaceId("shop", "public")],
    );
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    expect(await request.resolve(["orders"])).toBeNull();
    expect((await request.visibleRelations()).map(({ name }) => name)).toEqual([
      "a_first",
    ]);
    expect(request.reasons.has("truncated")).toBe(true);
  });
});

describe("ClickHouse catalog", () => {
  const events = () =>
    server({
      "": [node("database", "events"), node("database", "analytics")],
      [databaseId("events")]: [node("table", "hits")],
      [databaseId("analytics")]: [node("table", "Events")],
      [relationId(null, "analytics", "Events")]: [
        node("column", "UserID", "UInt64"),
      ],
    });

  it("resolves unqualified names in the current database only", async () => {
    const { api, asked } = events();
    const request = new CompletionCatalog(api)
      .config(clickhouse, "events", null)
      .request({ explicit: true });
    expect(await request.visibleRelations()).toEqual([
      { namespace: "events", name: "hits", kind: "table" },
    ]);
    expect(asked).toEqual([databaseId("events")]);
  });

  it("reads another database of the profile when a qualifier names it", async () => {
    const { api, asked } = events();
    const request = new CompletionCatalog(api)
      .config(clickhouse, "events", null)
      .request({ explicit: true });
    const found = await request.resolve(["analytics", "Events"]);
    expect(await request.columns(found!)).toEqual([
      { name: "UserID", type: "UInt64" },
    ]);
    expect(await request.namespaces()).toEqual(["events", "analytics"]);
    expect(asked).toEqual([
      databaseId("analytics"),
      relationId(null, "analytics", "Events"),
      null,
    ]);
  });
});

describe("read bounds", () => {
  const relations = (count: number): RelationHint[] =>
    Array.from({ length: count }, (_, i) => ({
      namespace: "public",
      name: `t${i}`,
      kind: "table",
    }));

  it("reads columns of at most 16 relations per attempt, and says so", async () => {
    const { api, asked } = server({});
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    const found = await Promise.all(
      relations(MAX_REFERENCED_RELATIONS + 1).map((relation) =>
        request.columns(relation),
      ),
    );
    expect(found.filter((columns) => columns === null)).toHaveLength(1);
    expect(asked).toHaveLength(MAX_REFERENCED_RELATIONS);
    expect(request.reasons.has("relations")).toBe(true);
    // The same relation again costs nothing more.
    await request.columns(relations(1)[0]);
    expect(asked).toHaveLength(MAX_REFERENCED_RELATIONS);
  });

  it("keeps at most two reads in flight per profile", async () => {
    let running = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const api = {
      async searchPath() {
        return ["public"];
      },
      async children() {
        running++;
        most = Math.max(most, running);
        await new Promise<void>((resolve) => releases.push(resolve));
        running--;
        return reply([]);
      },
    };
    const request = new CompletionCatalog(api)
      .config(postgres, "shop", null)
      .request({ explicit: true });
    const all = Promise.all(
      relations(6).map((relation) => request.columns(relation)),
    );
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      releases.shift()?.();
    }
    await all;
    request.finish();
    expect(most).toBe(MAX_PROFILE_READS);
  });
});

describe("CTE and derived table columns", () => {
  const shop = {
    [databaseId("shop")]: [node("namespace", "public")],
    [namespaceId("shop", "public")]: [
      node("table", "orders"),
      node("table", "users"),
    ],
    [relationId("shop", "public", "orders")]: [
      node("column", "id", "int4"),
      node("column", "total", "numeric"),
      node("column", "user_id", "int4"),
    ],
    [relationId("shop", "public", "users")]: [
      node("column", "id", "int4"),
      node("column", "name", "text"),
    ],
  };
  const events = {
    "": [node("database", "analytics")],
    [databaseId("analytics")]: [node("table", "Events")],
    [relationId(null, "analytics", "Events")]: [
      node("column", "UserID", "UInt64"),
    ],
  };

  /** The catalog source's labels at `|`, and the column listings it read. */
  async function offered(
    sql: string,
    engine: Engine = "postgresql",
    fixture = server(engine === "clickhouse" ? events : shop),
  ) {
    const { api, asked } = fixture;
    const config = new CompletionCatalog(api).config(
      engine === "clickhouse" ? clickhouse : postgres,
      engine === "clickhouse" ? "analytics" : "shop",
      null,
    );
    const pos = sql.indexOf("|");
    const doc = sql.slice(0, pos) + sql.slice(pos + 1);
    const state = EditorState.create({
      doc,
      extensions: sqlLanguageFor(engine, async () => config),
    });
    const [, source] = state.languageDataAt<
      (context: CompletionContext) => Promise<CompletionResult | null>
    >("autocomplete", pos);
    const result = await source(new CompletionContext(state, pos, true));
    return {
      result,
      labels: result?.options.map((o) => o.displayLabel ?? o.label) ?? [],
      columnReads: asked.filter((parent) => parent?.startsWith("t") ?? false),
    };
  }

  it("bounds wide catalog options and finds typed matches late in the search path", async () => {
    const path = Array.from({ length: 50 }, (_, i) => `schema_${i}`);
    const listings = Object.fromEntries(
      path.map((schema) => [
        namespaceId("shop", schema),
        Array.from({ length: 1_000 }, (_, i) =>
          node("table", `${schema}_${i}`),
        ),
      ]),
    );
    listings[databaseId("shop")] = path.map((name) => node("namespace", name));
    listings[namespaceId("shop", path[0]!)] = Array.from(
      { length: 1_000 },
      (_, i) => node("table", `CASE_EXACT_${i}`),
    );
    listings[namespaceId("shop", path[49]!)][999] = node(
      "table",
      "late_accounts",
    );
    listings[namespaceId("shop", path[49]!)][998] = node("table", "case_exact");
    const fixture = server(listings, path);
    const complete = (sql: string) => offered(sql, "postgresql", fixture);
    expect((await complete("SELECT * FROM |")).labels.length).toBeLessThan(
      1_000,
    );
    expect((await complete("SELECT * FROM late_acc|")).labels).toEqual([
      "late_accounts",
      "late_accounts AS la",
    ]);
    expect((await complete("SELECT * FROM schema_49.lacc|")).labels).toEqual([
      "late_accounts",
      "late_accounts AS la",
    ]);
    expect((await complete("SELECT * FROM CASE_EXACT|")).labels[0]).toBe(
      "case_exact",
    );
  });

  it("offers a CTE's explicit column list, not its source's columns", async () => {
    const { labels, columnReads } = await offered(
      "WITH recent(order_id) AS (SELECT id FROM orders) SELECT r.| FROM recent r",
    );
    expect(labels).toEqual(["order_id"]);
    expect(columnReads).toEqual([]);
  });

  it("offers a derived table's projection only", async () => {
    const derived = await offered(
      "SELECT x.| FROM (SELECT id AS order_id FROM orders) x",
    );
    expect(derived.labels).toEqual(["order_id"]);
    expect(derived.columnReads).toEqual([]);
    expect(
      (
        await offered(
          "SELECT x.| FROM (SELECT id, total FROM orders) AS x(a, b)",
        )
      ).labels,
    ).toEqual(["a", "b"]);
    expect(
      (await offered("SELECT x.| FROM (SELECT id + 1, total FROM orders) x"))
        .labels,
    ).toEqual(["total"]);
  });

  it("omits output names guessed from expression operands", async () => {
    expect(
      (await offered("SELECT x.| FROM (SELECT NOT active FROM orders) x"))
        .labels,
    ).toEqual([]);
    expect(
      (
        await offered(
          "SELECT x.| FROM (SELECT total BETWEEN 0 AND tax FROM orders) x",
        )
      ).labels,
    ).toEqual([]);
  });

  it("does not suggest an ambiguous output name twice selected by a subquery", async () => {
    expect(
      (await offered("SELECT x.| FROM (SELECT 1 AS id, 2 AS id) x")).labels,
    ).toEqual([]);
  });

  it("follows a chain of two CTEs", async () => {
    const { labels, columnReads } = await offered(
      "WITH a AS (SELECT id AS x FROM orders), b AS (SELECT x AS y, * FROM a) SELECT b.| FROM b",
    );
    expect(labels).toEqual(["y", "x"]);
    expect(columnReads).toEqual([]);
  });

  it("expands alias.* and * from the catalog, each name once", async () => {
    const star = await offered(
      "WITH r AS (SELECT o.*, 1 AS flag FROM orders o) SELECT r.| FROM r",
    );
    expect(star.labels).toEqual(["id", "total", "user_id", "flag"]);
    expect(star.columnReads).toEqual([relationId("shop", "public", "orders")]);
    const joined = await offered(
      "SELECT s.| FROM (SELECT * FROM orders o JOIN users u ON true) s",
    );
    expect(joined.labels).toEqual(["total", "user_id", "name"]);
    const merged = await offered(
      "SELECT s.| FROM (SELECT * FROM orders o JOIN users u USING (id)) s",
    );
    expect(merged.labels).toEqual(["id", "total", "user_id", "name"]);
  });

  it("lets a CTE hide the physical table of its name, and not its own body", async () => {
    const hidden = await offered(
      "WITH orders AS (SELECT 1 AS one) SELECT o.| FROM orders o",
    );
    expect(hidden.labels).toEqual(["one"]);
    expect(hidden.columnReads).toEqual([]);
    // Inside a non-recursive CTE its own name is still the table.
    const own = await offered(
      "WITH orders AS (SELECT * FROM orders) SELECT o.| FROM orders o",
    );
    expect(own.labels).toEqual(["id", "total", "user_id"]);
  });

  it("offers a recursive CTE's column list and never loops on itself", async () => {
    expect(
      (
        await offered(
          "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t) SELECT t.| FROM t",
        )
      ).labels,
    ).toEqual(["n"]);
    expect(
      (await offered("WITH RECURSIVE t AS (SELECT * FROM t) SELECT t.| FROM t"))
        .labels,
    ).toEqual([]);
  });

  it("completes a CTE's columns unqualified, and no source columns beside them", async () => {
    const { labels } = await offered(
      "WITH r AS (SELECT id AS order_id FROM orders) SELECT | FROM r",
    );
    expect(labels).toContain("order_id");
    expect(labels).not.toContain("total");
  });

  it("tells ClickHouse's relation CTE from its scalar WITH", async () => {
    expect(
      (
        await offered(
          "WITH r AS (SELECT UserID FROM Events) SELECT r.| FROM r",
          "clickhouse",
        )
      ).labels,
    ).toEqual(["UserID"]);
    const scalar = await offered(
      "WITH 10 AS lim, (SELECT max(UserID) FROM Events) AS m SELECT | FROM Events",
      "clickhouse",
    );
    expect(scalar.labels).toEqual(
      expect.arrayContaining(["lim", "m", "UserID"]),
    );
    expect(
      scalar.result?.options.find((option) => option.label === "lim")?.detail,
    ).toBe("WITH");
  });
});

import { vi } from "vitest";
import type { RelationInfo } from "../src/metadata/types";
const fkInfo: RelationInfo = {
  columns: [],
  keys: [],
  indexes: [],
  view: false,
  rowKey: null,
  referencedBy: [],
  foreignKeys: [
    {
      name: "customer",
      columns: ["customer_id"],
      targetNamespace: "public",
      targetRelation: "customers",
      targetColumns: ["id"],
    },
  ],
};
const ordersHint: RelationHint = {
  name: "orders",
  namespace: "public",
  kind: "table",
};
it("shares pending FK reads and drops retired generations", async () => {
  let release!: (info: RelationInfo) => void;
  const pending = new Promise<RelationInfo>((resolve) => {
    release = resolve;
  });
  const relation = vi.fn(async () => fkInfo).mockReturnValueOnce(pending);
  const catalog = new CompletionCatalog({ ...server({}).api, relation });
  const read = async (database = "shop") => {
    const req = catalog
      .config(postgres, database, null)
      .request({ explicit: true });
    try {
      return await req.relationships!(ordersHint);
    } finally {
      req.finish();
    }
  };
  const a = read(),
    b = read();
  await Promise.resolve();
  expect(relation).toHaveBeenCalledTimes(1);
  catalog.forget(postgres.id);
  release(fkInfo);
  expect(await a).toBeNull();
  expect(await b).toBeNull();
  expect((await read())?.[0].source).toBe(
    relationId("shop", "public", "orders"),
  );
  await read();
  expect((await read("report"))?.[0].source).toBe(
    relationId("report", "public", "orders"),
  );
  expect(relation).toHaveBeenCalledTimes(3);
});
it("shares the completion deadline and allows explicit retry after an FK failure", async () => {
  vi.useFakeTimers();
  try {
    const relation = vi
      .fn(async () => fkInfo)
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise<RelationInfo>(() => {}));
    const catalog = new CompletionCatalog({ ...server({}).api, relation });
    const attempt = async (explicit: boolean) => {
      const req = catalog.config(postgres, "shop", null).request({ explicit });
      try {
        await req.relationships!(ordersHint);
        return [...req.reasons];
      } finally {
        req.finish();
      }
    };
    expect(await attempt(false)).toContain("offline");
    expect(await attempt(false)).toContain("offline");
    const pending = attempt(true);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await pending).toContain("timeout");
    expect(relation).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it("bounds per-column enum lists, caches empty results and retries failures", async () => {
  const enumLabels = vi
    .fn(async (): Promise<string[]> => [])
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Array.from({ length: 101 }, (_, i) => String(i)));
  const catalog = new CompletionCatalog({ ...server({}).api, enumLabels });
  const read = async (column: string) => {
    const r = catalog
      .config(postgres, "shop", null)
      .request({ explicit: true });
    try {
      return {
        labels: await r.enumLabels!(ordersHint, column),
        reasons: [...r.reasons],
      };
    } finally {
      r.finish();
    }
  };
  expect((await read("status")).reasons).toContain("offline");
  const result = await read("status");
  expect(result.labels).toHaveLength(100);
  expect(result.reasons).toContain("truncated");
  expect(await read("status")).toEqual(result);
  expect((await read("note")).labels).toEqual([]);
  await read("note");
  expect(enumLabels).toHaveBeenCalledTimes(3);
  catalog.forget(postgres.id);
  expect((await read("status")).labels).toEqual([]);
  expect(enumLabels).toHaveBeenCalledTimes(4);
});
