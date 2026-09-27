import { describe, expect, it } from "vitest";
import { relationReferenceAt } from "../src/editor/completionContext";
import type { Engine } from "../src/connections/types";

function at(sql: string, engine: Engine = "postgresql") {
  const pos = sql.indexOf("|");
  return relationReferenceAt(sql.replace("|", ""), pos, engine)?.parts ?? null;
}

describe("SQL relation navigation", () => {
  it.each([
    ["SELECT * FROM |orders", ["orders"]],
    ["SELECT * FROM ord|ers o", ["orders"]],
    ["SELECT * FROM orders|", ["orders"]],
    ["SELECT * FROM sa|les.orders", ["sales", "orders"]],
    ['SELECT * FROM "Sales"."Order |Lines"', ["Sales", "Order Lines"]],
    ['SELECT * FROM "Sales"."Order Lines"|', ["Sales", "Order Lines"]],
    ["SELECT * FROM ORD|ERS", ["orders"]],
    ["SELECT o|.id FROM sales.orders o", ["sales", "orders"]],
    ["SELECT orders|.id FROM orders", ["orders"]],
    ["SELECT orders|.* FROM orders", ["orders"]],
    ["SELECT o|.* FROM orders o", ["orders"]],
    ["SELECT sales.ord|ers.* FROM sales.orders", ["sales", "orders"]],
    ["SELECT sales.ord|ers.id FROM sales.orders", ["sales", "orders"]],
    ["UPDATE ord|ers SET id = 1", ["orders"]],
    ["INSERT INTO ord|ers(id) VALUES (1)", ["orders"]],
    ["DELETE FROM ord|ers WHERE id = 1", ["orders"]],
    ["WITH x AS (SELECT * FROM ord|ers) SELECT * FROM x", ["orders"]],
    ["SELECT * FROM a; SELECT * FROM ord|ers;", ["orders"]],
    [
      "SELECT * FROM orders o WHERE EXISTS (SELECT 1 FROM users o WHERE o|.id = 1)",
      ["users"],
    ],
  ])("resolves %s", (sql, expected) => expect(at(sql)).toEqual(expected));

  it.each([
    "SELECT 'ord|ers' FROM orders",
    "SELECT * FROM orders -- ord|ers",
    "SELECT * FROM /* ord|ers */ users",
    "SELECT ord|ers FROM orders",
    "SELECT o.i|d FROM orders o",
    "SELECT * FR|OM orders",
    "SELECT * FROM orders |WHERE id = 1",
    "WITH orders AS (SELECT 1) SELECT * FROM ord|ers",
    "WITH orders AS (SELECT 1) SELECT ord|ers.id FROM orders",
    "SELECT f|.id FROM generate_series(1, 2) f",
    "SELECT * FROM generate_ser|ies(1, 2)",
    "SELECT x|.id FROM (SELECT * FROM orders) x",
    "SELECT orders|.id FROM orders o",
    "SELECT a|.id FROM orders a, users a",
    'SELECT * FROM "ord|ers',
  ])("does not guess a physical table for %s", (sql) =>
    expect(at(sql)).toBeNull(),
  );

  it("preserves ClickHouse case and quoted names", () => {
    expect(at("SELECT * FROM `My DB`.`Ord|ers`", "clickhouse")).toEqual([
      "My DB",
      "Orders",
    ]);
    expect(at("SELECT * FROM Ord|ers", "clickhouse")).toEqual(["Orders"]);
    expect(at("SELECT * FROM orders // ord|ers", "clickhouse")).toBeNull();
  });
});
