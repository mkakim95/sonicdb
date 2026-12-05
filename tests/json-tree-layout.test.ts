import { describe, expect, it } from "vitest";
import { parseJsonDocument } from "../src/queries/jsonDocument";
import { buildJsonTree } from "../src/queries/jsonTreeSearch";
import { createJsonTreeLayout } from "../src/queries/jsonTreeLayout";
const tree = (text: string) => buildJsonTree(parseJsonDocument(text)!);
describe("JSON visible tree layout", () => {
  it("keeps folding, closing punctuation, page positions and hidden descendants consistent", () => {
    const nodes = tree('{"a":{"b":[1,2]},"c":3}');
    const layout = createJsonTreeLayout(nodes, new Set([0, 1, 3]));
    expect(layout.total).toBe(9);
    expect(layout.rows(0, 20).map((row) => [row.kind, row.node.id])).toEqual([
      ["node", 0],
      ["node", 1],
      ["node", 3],
      ["node", 4],
      ["node", 5],
      ["close", 3],
      ["close", 1],
      ["node", 2],
      ["close", 0],
    ]);
    expect(layout.position(5)).toBe(4);
    expect(layout.rows(3, 3).map((row) => row.node.id)).toEqual([4, 5, 3]);
    const folded = createJsonTreeLayout(nodes, new Set([0, 3]));
    expect(folded.total).toBe(4);
    expect(folded.position(5)).toBe(-1);
  });
  it("reads only the requested rows for a wide expanded root and distant page", () => {
    const nodes = tree(
      JSON.stringify(Array.from({ length: 100_000 }, (_, i) => i)),
    );
    let accesses = 0;
    const guarded = new Proxy(nodes, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) accesses++;
        return Reflect.get(target, key, receiver);
      },
    });
    const layout = createJsonTreeLayout(guarded, new Set([0]));
    expect(layout.total).toBe(100_002);
    expect(layout.position(99_999)).toBe(99_999);
    const rows = layout.rows(99_600, 400);
    expect(rows).toHaveLength(400);
    expect(rows[0]!.node.literal).toBe("99599");
    expect(accesses).toBeLessThan(2_000);
  });
  it("locates a deep page once and walks its following opening and closing rows", () => {
    const depth = 50_000;
    const nodes = tree("[".repeat(depth) + "0" + "]".repeat(depth));
    let accesses = 0;
    const guarded = new Proxy(nodes, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) accesses++;
        return Reflect.get(target, key, receiver);
      },
    });
    const layout = createJsonTreeLayout(
      guarded,
      new Set(Array.from({ length: depth }, (_, id) => id)),
    );
    expect(layout.total).toBe(100_001);
    accesses = 0;
    const rows = layout.rows(49_800, 400);
    expect(rows).toHaveLength(400);
    expect(rows[0]!.kind).toBe("node");
    expect(rows[0]!.node.id).toBe(49_800);
    expect(rows[200]!.node.literal).toBe("0");
    expect(rows[201]!.kind).toBe("close");
    expect(rows[201]!.node.id).toBe(49_999);
    expect(rows[399]!.node.id).toBe(49_801);
    expect(accesses).toBeLessThan(depth + 2_000);
  });
  it("finds nodes on either side of pages containing only closing punctuation", () => {
    const depth = 1_000;
    const nodes = tree("[".repeat(depth) + "0" + "]".repeat(depth - 1) + ",1]");
    const layout = createJsonTreeLayout(
      nodes,
      new Set(
        nodes.filter((node) => node.children.length).map((node) => node.id),
      ),
    );
    expect(layout.rows(1_200, 400).every((row) => row.kind === "close")).toBe(
      true,
    );
    const before = layout.nodeNearLine(1_599, -1);
    const after = layout.nodeNearLine(1_200, 1);
    expect(nodes[before!]?.literal).toBe("0");
    expect(nodes[after!]?.literal).toBe("1");
    expect(layout.nodeNearLine(layout.total - 1, 1)).toBeUndefined();
  });
});
