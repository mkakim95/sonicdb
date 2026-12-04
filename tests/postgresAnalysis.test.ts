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

it("preserves plan estimates, predicates and temporary I/O", () => {
  const raw = [
    {
      "Execution Time": 100,
      Plan: {
        "Node Type": "Index Scan",
        "Plan Rows": 1,
        "Actual Rows": 25,
        "Actual Loops": 1,
        "Actual Total Time": 80,
        Filter: "active",
        "Index Cond": "id > 1",
        "Join Cond": "a=b",
        "Temp Read Blocks": 3,
        "Temp Written Blocks": 4,
      },
    },
  ];
  const plan = buildPostgresPlan(raw);
  expect(plan.nodes[0]).toMatchObject({
    estimatedRows: 1,
    skewed: true,
    percent: 80,
    tempReadBlocks: 3,
    tempWrittenBlocks: 4,
    conditions: [
      ["Filter", "active"],
      ["Index Cond", "id > 1"],
      ["Join Cond", "a=b"],
    ],
  });
  expect(plan.raw).toEqual(raw);
});
