import { describe, expect, it, vi } from "vitest";
import {
  columnId,
  databaseId,
  hitPath,
  namespaceId,
  relationId,
  ROOT,
  SchemaTree,
} from "../src/metadata/tree";
import { MAX_ROWS } from "../src/metadata/types";
import type {
  MetadataApi,
  MetadataChildren,
  MetadataKind,
  MetadataNode,
  MetadataSearchHit,
  MetadataSearchResult,
} from "../src/metadata/types";

const node = (
  id: string,
  kind: MetadataKind,
  name: string,
  detail = "",
): MetadataNode => ({ id, kind, name, detail, expandable: kind !== "column" });
const children = (
  nodes: MetadataNode[],
  extra: Partial<MetadataChildren> = {},
): MetadataChildren => ({
  nodes,
  truncated: false,
  source: "server",
  loadedAtMs: Date.now(),
  warning: null,
  ...extra,
});
function stub(overrides: Partial<MetadataApi> = {}): MetadataApi {
  return {
    children: vi.fn(async () => children([])),
    search: vi.fn(async () => ({ hits: [], truncated: false, scope: [] })),
    refresh: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ...overrides,
  };
}

const shop = databaseId("shop");
const publicNs = namespaceId("shop", "public");
const salesNs = namespaceId("shop", "sales");
const orders = relationId("shop", "public", "orders");
const orderId = columnId("shop", "public", "orders", "id");

/** A hit as the backend sends one: it carries the path that reveals it. */
const hit = (
  namespace: string,
  object: string,
  column: string | null,
  kind: MetadataKind,
  database: string | null = "shop",
): MetadataSearchHit => ({
  database,
  namespace,
  object,
  column,
  kind,
  path: [
    ...(database
      ? [databaseId(database), namespaceId(database, namespace)]
      : [databaseId(namespace)]),
    relationId(database, namespace, object),
    ...(column ? [columnId(database, namespace, object, column)] : []),
  ],
});

/**
 * One database, two namespaces in it, one table under `public`, one column
 * under that table — the shape a PostgreSQL profile browses.
 */
function schema(overrides: Record<string, MetadataChildren> = {}) {
  const replies: Record<string, MetadataChildren> = {
    [ROOT]: children([node(shop, "database", "shop", "queries run here")]),
    [shop]: children([
      node(publicNs, "namespace", "public"),
      node(salesNs, "namespace", "sales"),
    ]),
    [publicNs]: children([node(orders, "table", "orders")]),
    [orders]: children([node(orderId, "column", "id", "int4")]),
    ...overrides,
  };
  return vi.fn(async (_profileId: string, parentId: string | null) => {
    const reply = replies[parentId ?? ROOT];
    if (!reply) throw "No such node.";
    return reply;
  });
}

/** Open the tree down to its namespaces, which most of these tests start at. */
async function openDatabase(tree: SchemaTree) {
  await tree.expand("p1", ROOT);
  await tree.expand("p1", shop);
}

describe("schema tree model", () => {
  it("reloads expired children when reopening a node", async () => {
    const load = schema({
      [ROOT]: children([], { loadedAtMs: Date.now() - 900_001 }),
    });
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    load.mockImplementation(schema());
    tree.collapse("p1", ROOT);
    await tree.expand("p1", ROOT);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([shop]);
  });

  it("refresh retries a failed first load instead of clearing its error into an empty tree", async () => {
    const load = schema();
    load.mockRejectedValueOnce("Offline");
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    await tree.refresh("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([shop]);
  });

  it("refresh loads the root after the profile target was forgotten", async () => {
    const tree = new SchemaTree(stub({ children: schema() }));
    await tree.expand("p1", ROOT);
    tree.forget("p1");
    await tree.refresh("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([shop]);
  });

  it("overlapping DDL invalidations preserve open descendants and reject the old load", async () => {
    const load = schema();
    const tree = new SchemaTree(stub({ children: load }));
    await openDatabase(tree);
    await tree.expand("p1", publicNs);
    await tree.expand("p1", orders);
    let release!: (reply: MetadataChildren) => void;
    load.mockImplementationOnce(
      () =>
        new Promise<MetadataChildren>((resolve) => {
          release = resolve;
        }),
    );
    const old = tree.refresh("p1", false);
    await tree.refresh("p1", false);
    release(children([]));
    await old;
    expect(tree.rows("p1").map((row) => row.id)).toContain(orderId);
  });

  it("refresh reruns the current search so invalidation cannot leave stale hits or a blank search", async () => {
    const found = hit("public", "orders", null, "table");
    const search = vi
      .fn()
      .mockResolvedValue({ hits: [found], truncated: false, scope: ["shop"] });
    const tree = new SchemaTree(stub({ children: schema(), search }));
    await tree.expand("p1", ROOT);
    await tree.search("p1", "ord");
    await tree.refresh("p1", false);
    expect(tree.profile("p1").hits).toEqual([found]);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("keeps what a search covered, so a narrower scope than the tree is visible", async () => {
    const search = vi.fn().mockResolvedValue({
      hits: [],
      truncated: false,
      // PostgreSQL reads one database's catalog per connection, so a server
      // whose other databases are in the tree was not searched at all.
      scope: ["shop"],
    });
    const tree = new SchemaTree(stub({ children: schema(), search }));
    await tree.search("p1", "ord");
    expect(tree.profile("p1").searchScope).toEqual(["shop"]);
    // Clearing the term clears the claim with it.
    await tree.search("p1", "");
    expect(tree.profile("p1").searchScope).toEqual([]);
  });
  it("encodes node ids the way the backend parses them", () => {
    const unit = String.fromCharCode(0x1f);
    expect(shop).toBe(`d${unit}shop`);
    expect(publicNs).toBe(`n${unit}shop${unit}public`);
    expect(orders).toBe(`t${unit}shop${unit}public${unit}orders`);
    expect(orderId).toBe(`c${unit}shop${unit}public${unit}orders${unit}id`);
    // An engine that browses its whole server from one connection names no
    // database below the level its databases already are.
    expect(namespaceId(null, "default")).toBe(`n${unit}default`);
    expect(relationId(null, "default", "orders")).toBe(
      `t${unit}default${unit}orders`,
    );
    expect(columnId(null, "default", "orders", "id")).toBe(
      `c${unit}default${unit}orders${unit}id`,
    );
    // Reveal follows the path the backend built, ancestors first.
    expect(hitPath(hit("public", "orders", "id", "column"))).toEqual([
      shop,
      publicNs,
      orders,
      orderId,
    ]);
    expect(hitPath(hit("public", "orders", null, "table"))).toEqual([
      shop,
      publicNs,
      orders,
    ]);
    expect(hitPath(hit("default", "orders", null, "table", null))).toEqual([
      databaseId("default"),
      relationId(null, "default", "orders"),
    ]);
  });

  it("expands only the requested node and reopens a collapsed one without an IPC", async () => {
    const load = schema();
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    // The root is the server's databases; nothing inside one is read yet.
    expect(tree.rows("p1").map((row) => row.id)).toEqual([shop]);
    await tree.toggle("p1", shop);
    expect(tree.rows("p1").map((row) => [row.id, row.depth])).toEqual([
      [shop, 0],
      [publicNs, 1],
      [salesNs, 1],
    ]);

    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => [row.id, row.depth])).toEqual([
      [shop, 0],
      [publicNs, 1],
      [orders, 2],
      [salesNs, 1],
    ]);
    // Neither the sibling namespace nor another database was asked for:
    // expansion is per node.
    expect(load.mock.calls.map((call) => call[1])).toEqual([
      null,
      shop,
      publicNs,
    ]);

    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      shop,
      publicNs,
      salesNs,
    ]);
    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      shop,
      publicNs,
      orders,
      salesNs,
    ]);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("renders truncation, an empty listing and a cache warning", async () => {
    // The backend repeats the warning on every server load while the cache is
    // unavailable, so both replies carry it.
    const warning =
      "The metadata cache is unavailable, so objects are loaded from the server.";
    const load = schema({
      [shop]: children([node(publicNs, "namespace", "public")], {
        truncated: true,
        warning,
      }),
      [publicNs]: children([], { warning }),
    });
    const tree = new SchemaTree(stub({ children: load }));
    await openDatabase(tree);
    await tree.expand("p1", publicNs);
    expect(
      tree.rows("p1").map((row) => [row.kind, row.depth, row.id === publicNs]),
    ).toEqual([
      ["node", 0, false],
      ["node", 1, true],
      ["empty", 2, false],
      ["truncated", 1, false],
    ]);
    expect(tree.profile("p1").warning).toBe(warning);
  });

  it("shows a failed node's error and clears it when the node is reloaded", async () => {
    let fail = true;
    const load = schema();
    const tree = new SchemaTree(
      stub({
        children: async (profileId, parentId, refresh) => {
          if (fail) throw "Could not reach the metadata server.";
          return load(profileId, parentId, refresh);
        },
      }),
    );
    await tree.expand("p1", ROOT);
    expect(tree.profile("p1").nodes[ROOT].error).toBe(
      "Could not reach the metadata server.",
    );
    expect(tree.rows("p1")).toEqual([]);

    fail = false;
    await tree.reload("p1", ROOT);
    expect(tree.profile("p1").nodes[ROOT].error).toBe("");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([shop]);
  });

  it("drops a reply whose tree was refreshed while it was in flight", async () => {
    let release!: (reply: MetadataChildren) => void;
    const tree = new SchemaTree(
      stub({
        children: vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<MetadataChildren>((resolve) => {
                release = resolve;
              }),
          )
          .mockResolvedValue(children([node(salesNs, "namespace", "sales")])),
      }),
    );
    const pending = tree.expand("p1", ROOT);
    const refreshing = tree.refresh("p1");
    release(children([node(publicNs, "namespace", "public")]));
    await Promise.all([pending, refreshing]);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([salesNs]);
    expect(tree.profile("p1").nodes[ROOT].loading).toBe(false);
  });

  it("reloads every open node on refresh and prunes what the server dropped", async () => {
    let dropped = false;
    const load = schema();
    const api = stub({
      children: async (profileId, parentId, refresh) =>
        dropped && parentId === publicNs
          ? children([])
          : load(profileId, parentId, refresh),
    });
    const tree = new SchemaTree(api);
    await openDatabase(tree);
    await tree.expand("p1", publicNs);
    await tree.expand("p1", orders);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      shop,
      publicNs,
      orders,
      orderId,
      salesNs,
    ]);

    dropped = true;
    await tree.refresh("p1");
    expect(api.refresh).toHaveBeenCalledWith("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      shop,
      publicNs,
      `${publicNs}${String.fromCharCode(0x1f)}#empty`,
      salesNs,
    ]);
    // The table and its column are gone, not merely hidden.
    expect(tree.profile("p1").nodes[orders]).toBeUndefined();
    expect(tree.profile("p1").nodes[orderId]).toBeUndefined();
  });

  it("retires a search that a shorter term superseded", async () => {
    let release!: (reply: MetadataSearchResult) => void;
    const tree = new SchemaTree(
      stub({
        search: () =>
          new Promise<MetadataSearchResult>((resolve) => {
            release = resolve;
          }),
      }),
    );
    const pending = tree.search("p1", "ord");
    await tree.search("p1", "o");
    release({
      hits: [hit("public", "orders", null, "table")],
      truncated: false,
      scope: ["shop"],
    });
    await pending;
    const profile = tree.profile("p1");
    expect(profile.hits).toEqual([]);
    expect(profile.term).toBe("o");
    expect(profile.searching).toBe(false);
  });

  it("executes only the latest waiting search and drops a cleared term", async () => {
    let release!: (reply: MetadataSearchResult) => void;
    const found = hit("public", "shipments", null, "table");
    const search = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<MetadataSearchResult>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({ hits: [found], truncated: false, scope: ["shop"] });
    const tree = new SchemaTree(stub({ search }));
    const active = tree.search("p1", "or");
    const obsolete = tree.search("p1", "ord");
    const latest = tree.search("p1", "ship");
    expect(search.mock.calls.map((call) => call[1])).toEqual(["or"]);
    release({ hits: [], truncated: false, scope: ["shop"] });
    await Promise.all([active, obsolete, latest]);
    expect(search.mock.calls.map((call) => call[1])).toEqual(["or", "ship"]);
    expect(tree.profile("p1").hits).toEqual([found]);

    search.mockImplementationOnce(
      () =>
        new Promise<MetadataSearchResult>((resolve) => {
          release = resolve;
        }),
    );
    const again = tree.search("p1", "or");
    const waiting = tree.search("p1", "ord");
    await tree.search("p1", "");
    release({ hits: [found], truncated: false, scope: ["shop"] });
    await Promise.all([again, waiting]);
    expect(tree.profile("p1").hits).toEqual([]);
    expect(search.mock.calls.map((call) => call[1])).toEqual([
      "or",
      "ship",
      "or",
    ]);
  });

  it("reveals a hit by opening its ancestors, and explains a hit past the cap", async () => {
    const load = schema({
      [publicNs]: children([node(orders, "table", "orders")], {
        truncated: true,
      }),
    });
    const tree = new SchemaTree(stub({ children: load }));
    // Nothing is open: reveal walks the path from the database down.
    const revealed = await tree.reveal(
      "p1",
      hit("public", "orders", "id", "column"),
    );
    expect(revealed).toBe(orderId);
    expect(tree.profile("p1").selectedId).toBe(orderId);
    expect(tree.rows("p1").map((row) => row.id)).toContain(orderId);

    const missing = await tree.reveal(
      "p1",
      hit("public", "shipments", null, "table"),
    );
    expect(missing).toBe("");
    expect(tree.profile("p1").searchError).toContain("shipments");
    expect(tree.profile("p1").selectedId).toBe(orderId);
  });
  it("bounds the rows it hands the DOM, and keeps the selected one inside them", async () => {
    // One namespace of many tables: far more rows than the tree may draw,
    // without any single listing passing the per-listing cap.
    const tables = Array.from({ length: MAX_ROWS + 500 }, (_, index) =>
      relationId("shop", "public", `t${index}`),
    );
    const load = schema({
      [shop]: children([node(publicNs, "namespace", "public")]),
      [publicNs]: children(
        tables.map((id, index) => node(id, "table", `t${index}`)),
      ),
    });
    const tree = new SchemaTree(stub({ children: load }));
    await openDatabase(tree);
    await tree.expand("p1", publicNs);

    const drawn = tree.rows("p1");
    // The sidebar draws every connection at once and bounds their sum, so the
    // model hands it all of them and keeps the bound for the single-tree case.
    expect(tree.openRows("p1").length).toBe(MAX_ROWS + 502);
    // The bound's worth of rows, and one marker for everything past them.
    expect(drawn.length).toBe(MAX_ROWS + 1);
    const marker = drawn.at(-1)!;
    expect(marker.kind).toBe("limit");
    expect(marker.kind === "limit" && marker.hidden).toBe(502);
    expect(drawn.map((row) => row.id)).not.toContain(tables.at(-1));

    // Selecting a row past the bound moves the window to it rather than
    // leaving it undrawn: this is what revealing a search hit does.
    tree.select("p1", tables.at(-1)!);
    const moved = tree.rows("p1");
    expect(moved.at(-1)!.id).toBe(tables.at(-1));
    // The skipped rows are above it now, and named there.
    expect(moved[0]!.kind).toBe("limit");
    expect(moved[0]!.kind === "limit" && moved[0]!.hidden).toBe(502);
    // The window is still the same size, so the bound still holds.
    expect(moved.filter((row) => row.kind === "node").length).toBe(MAX_ROWS);
  });

  it("offsets an open tree to the depth the sidebar draws it at", async () => {
    const tree = new SchemaTree(stub({ children: schema() }));
    await openDatabase(tree);
    await tree.expand("p1", publicNs);
    // Under a connection row the whole tree moves one level in, so the
    // indent and `aria-level` of every node follow the row it hangs from.
    expect(tree.openRows("p1", 1).map((row) => [row.id, row.depth])).toEqual([
      [shop, 1],
      [publicNs, 2],
      [orders, 3],
      [salesNs, 2],
    ]);
    expect(tree.openRows("p1").map((row) => row.depth)).toEqual([0, 1, 2, 1]);
  });
});
