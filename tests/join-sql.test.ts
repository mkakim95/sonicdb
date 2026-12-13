import { it, expect } from "vitest";
import { edgesFor, renderOn, edgeVisible } from "../src/queries/joinSql";
import { relationId } from "../src/metadata/tree";
import type { RelationInfo } from "../src/metadata/types";
const edge = {
  id: "fk",
  source: "orders",
  target: "users",
  name: "orders_user_fk",
  pairs: [
    { source: "tenant_id", target: "tenant_id" },
    { source: "user_id", target: "id" },
  ],
};
it("renders every readable pair in constraint order", () => {
  expect(renderOn("postgresql", edge, "o", "u")).toBe(
    "o.tenant_id = u.tenant_id AND o.user_id = u.id",
  );
  expect(renderOn("postgresql", { ...edge, pairs: [] }, "o", "u")).toBeNull();
  expect(renderOn("postgresql", edge, "o.x", 'u"1')).toContain(
    '"o.x".user_id = "u""1".id',
  );
  expect(edgeVisible(edge, ["tenant_id", "user_id"], ["tenant_id"])).toBe(
    false,
  );
  expect(edgeVisible(edge, ["tenant_id", "user_id"], ["id", "tenant_id"])).toBe(
    true,
  );
});
const empty: RelationInfo = {
  view: false,
  rowKey: null,
  keys: [],
  columns: [],
  foreignKeys: [],
  referencedBy: [],
  indexes: [],
};
const orders = { kind: "table" as const, namespace: "shop", name: "orders" };
const fk = {
  name: "buyer",
  columns: ["tenant_id", "user_id"],
  targetColumns: ["tenant_id", "id"],
  targetNamespace: "auth",
  targetRelation: "users",
};
it("normalizes mirrors and keeps parallel relationships distinct across schemas", () => {
  const outgoing = edgesFor("db", orders, {
    ...empty,
    foreignKeys: [
      fk,
      fk,
      { ...fk, name: "seller" },
      { ...fk, targetNamespace: "shop" },
      { ...fk, targetColumns: ["id"] },
    ],
  });
  expect(outgoing).toHaveLength(3);
  expect(outgoing[0]).toMatchObject({
    source: relationId("db", "shop", "orders"),
    target: relationId("db", "auth", "users"),
    pairs: edge.pairs,
  });
  const incoming = edgesFor(
    "db",
    { ...orders, namespace: "auth", name: "users" },
    {
      ...empty,
      referencedBy: [
        { ...fk, sourceNamespace: "shop", sourceRelation: "orders" },
      ],
    },
  );
  expect(incoming).toEqual([outgoing[0]]);
});
it("requires two aliases for employee and manager roles", () => {
  const self = {
    ...edge,
    source: "employees",
    target: "employees",
    pairs: [{ source: "manager_id", target: "id" }],
  };
  expect(renderOn("postgresql", self, "e", "e")).toBeNull();
  expect(renderOn("postgresql", self, "e", "m")).toBe("e.manager_id = m.id");
});

import { joinScript } from "../src/queries/joinSql";
import type { DiagramTable } from "../src/diagram/model";
const table = (
  id: string,
  names = ["tenant_id", "user_id", "id"],
): DiagramTable => ({
  id,
  name: id,
  namespace: "shop",
  external: false,
  unavailable: false,
  keys: [],
  columns: names.map((name) => ({ name, type: "int", keys: [] })),
});
const tables = [
  table("orders"),
  table("users"),
  table("updates"),
  table("items"),
];
const next = { ...edge, id: "updates_fk", source: "updates", target: "users" };
it("orders a connected traversal from either end with distinct aliases", () => {
  const sql = joinScript("postgresql", "orders", tables, [next, edge]);
  expect(sql).toContain('FROM "shop"."orders" AS o');
  expect(sql).toContain(
    'INNER JOIN "shop"."users" AS u ON o.tenant_id = u.tenant_id AND o.user_id = u.id',
  );
  expect(sql).toContain(
    'INNER JOIN "shop"."updates" AS u2 ON u2.tenant_id = u.tenant_id AND u2.user_id = u.id;',
  );
  expect(joinScript("postgresql", "users", tables, [edge])).toContain(
    "AS o ON o.tenant_id = u.tenant_id AND o.user_id = u.id",
  );
});
it("allows one explicit self reference with separate aliases", () => {
  expect(
    joinScript("postgresql", "users", tables, [{ ...edge, source: "users" }]),
  ).toContain("u.user_id = u2.id");
});
it("refuses cycles, duplicate IDs, unavailable endpoints, missing pairs and disconnection", () => {
  for (const choices of [
    [],
    [edge, edge],
    [edge, { ...edge, id: "other" }],
    [next],
    [edge, { ...next, target: "items" }],
    [edge, next, { ...next, id: "cycle", target: "orders" }],
    [{ ...edge, target: "absent" }],
  ]) {
    expect(joinScript("postgresql", "orders", tables, choices)).toBeNull();
  }
  for (const users of [
    table("users", ["id"]),
    { ...table("users"), unavailable: true },
    table("users", ["id", "tenant_id", "🚀".repeat(262144)]),
  ]) {
    expect(
      joinScript("postgresql", "orders", [table("orders"), users], [edge]),
    ).toBeNull();
  }
  expect(joinScript("clickhouse", "orders", tables, [edge])).toBeNull();
});
