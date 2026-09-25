import { describe, expect, it } from "vitest";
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
