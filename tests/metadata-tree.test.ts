import { describe, expect, it, vi } from "vitest";
import {
  columnId,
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
    search: vi.fn(async () => ({ hits: [], truncated: false })),
    refresh: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ...overrides,
  };
}

const publicNs = namespaceId("public");
const salesNs = namespaceId("sales");
const orders = relationId("public", "orders");
const orderId = columnId("public", "orders", "id");

/** Two namespaces, one table under `public`, one column under that table. */
function schema(overrides: Record<string, MetadataChildren> = {}) {
  const replies: Record<string, MetadataChildren> = {
    [ROOT]: children([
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
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);
  });

  it("refresh retries a failed first load instead of clearing its error into an empty tree", async () => {
    const load = schema();
    load.mockRejectedValueOnce("Offline");
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    await tree.refresh("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);
  });

  it("refresh loads the root after the profile target was forgotten", async () => {
    const tree = new SchemaTree(stub({ children: schema() }));
    await tree.expand("p1", ROOT);
    tree.forget("p1");
    await tree.refresh("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);
  });

  it("overlapping DDL invalidations preserve open descendants and reject the old load", async () => {
    const load = schema();
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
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
    const hit = {
      namespace: "public",
      object: "orders",
      column: null,
      kind: "table" as const,
    };
    const search = vi.fn().mockResolvedValue({ hits: [hit], truncated: false });
    const tree = new SchemaTree(stub({ children: schema(), search }));
    await tree.expand("p1", ROOT);
    await tree.search("p1", "ord");
    await tree.refresh("p1", false);
    expect(tree.profile("p1").hits).toEqual([hit]);
    expect(search).toHaveBeenCalledTimes(2);
  });
  it("encodes node ids the way the backend parses them", () => {
    const unit = String.fromCharCode(0x1f);
    expect(publicNs).toBe(`n${unit}public`);
    expect(orders).toBe(`t${unit}public${unit}orders`);
    expect(orderId).toBe(`c${unit}public${unit}orders${unit}id`);
    expect(
      hitPath({
        namespace: "public",
        object: "orders",
        column: "id",
        kind: "column",
      }),
    ).toEqual([publicNs, orders, orderId]);
    expect(
      hitPath({
        namespace: "public",
        object: "orders",
        column: null,
        kind: "table",
      }),
    ).toEqual([publicNs, orders]);
  });

  it("expands only the requested node and reopens a collapsed one without an IPC", async () => {
    const load = schema();
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);

    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => [row.id, row.depth])).toEqual([
      [publicNs, 0],
      [orders, 1],
      [salesNs, 0],
    ]);
    // The sibling namespace was never asked for: expansion is per node.
    expect(load.mock.calls.map((call) => call[1])).toEqual([null, publicNs]);

    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);
    await tree.toggle("p1", publicNs);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      publicNs,
      orders,
      salesNs,
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("renders truncation, an empty listing and a cache warning", async () => {
    // The backend repeats the warning on every server load while the cache is
    // unavailable, so both replies carry it.
    const warning =
      "The metadata cache is unavailable, so objects are loaded from the server.";
    const load = schema({
      [ROOT]: children([node(publicNs, "namespace", "public")], {
        truncated: true,
        warning,
      }),
      [publicNs]: children([], { warning }),
    });
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    await tree.expand("p1", publicNs);
    expect(
      tree.rows("p1").map((row) => [row.kind, row.depth, row.id === publicNs]),
    ).toEqual([
      ["node", 0, true],
      ["empty", 1, false],
      ["truncated", 0, false],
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
    expect(tree.rows("p1").map((row) => row.id)).toEqual([publicNs, salesNs]);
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
    await tree.expand("p1", ROOT);
    await tree.expand("p1", publicNs);
    await tree.expand("p1", orders);
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
      publicNs,
      orders,
      orderId,
      salesNs,
    ]);

    dropped = true;
    await tree.refresh("p1");
    expect(api.refresh).toHaveBeenCalledWith("p1");
    expect(tree.rows("p1").map((row) => row.id)).toEqual([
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
      hits: [
        {
          namespace: "public",
          object: "orders",
          column: null,
          kind: "table",
        },
      ],
      truncated: false,
    });
    await pending;
    const profile = tree.profile("p1");
    expect(profile.hits).toEqual([]);
    expect(profile.term).toBe("o");
    expect(profile.searching).toBe(false);
  });

  it("executes only the latest waiting search and drops a cleared term", async () => {
    let release!: (reply: MetadataSearchResult) => void;
    const hit = {
      namespace: "public",
      object: "shipments",
      column: null,
      kind: "table" as const,
    };
    const search = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<MetadataSearchResult>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({ hits: [hit], truncated: false });
    const tree = new SchemaTree(stub({ search }));
    const active = tree.search("p1", "or");
    const obsolete = tree.search("p1", "ord");
    const latest = tree.search("p1", "ship");
    expect(search.mock.calls.map((call) => call[1])).toEqual(["or"]);
    release({ hits: [], truncated: false });
    await Promise.all([active, obsolete, latest]);
    expect(search.mock.calls.map((call) => call[1])).toEqual(["or", "ship"]);
    expect(tree.profile("p1").hits).toEqual([hit]);

    search.mockImplementationOnce(
      () =>
        new Promise<MetadataSearchResult>((resolve) => {
          release = resolve;
        }),
    );
    const again = tree.search("p1", "or");
    const waiting = tree.search("p1", "ord");
    await tree.search("p1", "");
    release({ hits: [hit], truncated: false });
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
    const revealed = await tree.reveal("p1", {
      namespace: "public",
      object: "orders",
      column: "id",
      kind: "column",
    });
    expect(revealed).toBe(orderId);
    expect(tree.profile("p1").selectedId).toBe(orderId);
    expect(tree.rows("p1").map((row) => row.id)).toContain(orderId);

    const missing = await tree.reveal("p1", {
      namespace: "public",
      object: "shipments",
      column: null,
      kind: "table",
    });
    expect(missing).toBe("");
    expect(tree.profile("p1").searchError).toContain("shipments");
    expect(tree.profile("p1").selectedId).toBe(orderId);
  });
  it("bounds the rows it hands the DOM, and keeps the selected one inside them", async () => {
    // One namespace of many tables: far more rows than the tree may draw,
    // without any single listing passing the per-listing cap.
    const tables = Array.from({ length: MAX_ROWS + 500 }, (_, index) =>
      relationId("public", `t${index}`),
    );
    const load = schema({
      [ROOT]: children([node(publicNs, "namespace", "public")]),
      [publicNs]: children(
        tables.map((id, index) => node(id, "table", `t${index}`)),
      ),
    });
    const tree = new SchemaTree(stub({ children: load }));
    await tree.expand("p1", ROOT);
    await tree.expand("p1", publicNs);

    const drawn = tree.rows("p1");
    // The namespace, the bound's worth of tables, and one marker for the rest.
    expect(drawn.length).toBe(MAX_ROWS + 1);
    const marker = drawn.at(-1)!;
    expect(marker.kind).toBe("limit");
    expect(marker.kind === "limit" && marker.hidden).toBe(501);
    expect(drawn.map((row) => row.id)).not.toContain(tables.at(-1));

    // Selecting a row past the bound moves the window to it rather than
    // leaving it undrawn: this is what revealing a search hit does.
    tree.select("p1", tables.at(-1)!);
    const moved = tree.rows("p1");
    expect(moved.at(-1)!.id).toBe(tables.at(-1));
    // The skipped rows are above it now, and named there.
    expect(moved[0]!.kind).toBe("limit");
    expect(moved[0]!.kind === "limit" && moved[0]!.hidden).toBe(501);
    // The window is still the same size, so the bound still holds.
    expect(moved.filter((row) => row.kind === "node").length).toBe(MAX_ROWS);
  });
});
