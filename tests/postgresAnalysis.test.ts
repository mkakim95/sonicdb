import { describe, expect, it } from "vitest";
import { buildPostgresPlan } from "../src/queries/postgresAnalysis";

describe("PostgreSQL plan tree", () => {
  it("highlights the greatest own time after multiplying per-loop timings", () => {
    const plan = buildPostgresPlan([
      {
        Plan: {
          "Node Type": "Nested Loop",
          "Actual Total Time": 20,
          "Actual Loops": 1,
          "Actual Rows": 5,
          Plans: [
            {
              "Node Type": "Seq Scan",
              "Relation Name": "orders",
              "Actual Total Time": 5,
              "Actual Loops": 1,
              "Actual Rows": 5,
            },
            {
              "Node Type": "Index Scan",
              "Index Name": "items_order_idx",
              "Actual Total Time": 2,
              "Actual Loops": 5,
              "Actual Rows": 1,
              "Shared Hit Blocks": 12,
            },
          ],
        },
        "Planning Time": 0.4,
        "Execution Time": 21,
      },
    ]);

    expect(plan.executionMs).toBe(21);
    expect(plan.planningMs).toBe(0.4);
    expect(
      plan.nodes.map((node) => [
        node.depth,
        node.label,
        node.totalMs,
        node.ownMs,
      ]),
    ).toEqual([
      [0, "Nested Loop", 20, 5],
      [1, "Seq Scan on orders", 5, 5],
      [1, "Index Scan using items_order_idx", 10, 10],
    ]);
    expect(plan.slowestPath).toBe("0.1");
    expect(plan.nodes[2].sharedHitBlocks).toBe(12);
  });

  it("rejects a response without an executable plan", () => {
    expect(() => buildPostgresPlan([{}])).toThrow(
      "PostgreSQL plan is unavailable",
    );
  });
});
