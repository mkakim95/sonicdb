import { expect, it } from "vitest";
import { generateSql, type GenerationInput } from "../src/queries/generateSql";
import { sqlParameters } from "../src/queries/sqlParameters";
const base = {
  engine: "postgresql",
  namespace: "sales",
  name: "Order",
  readOnly: false,
  ordinary: true,
  columns: ["tenant", "id", "Order Total"].map((name) => ({
    name,
    generated: false,
    identityAlways: false,
    hasDefault: false,
  })),
  primary: ["tenant", "id"],
} satisfies GenerationInput;
it("uses the complete key and distinct value parameters", () => {
  const sql = generateSql(base, "update")!;
  expect(sql).toContain('WHERE "tenant" = :key_tenant AND "id" = :key_id');
  expect(sqlParameters(sql, "postgresql").map((p) => p.name)).toEqual([
    ":set_order_total",
    ":key_tenant",
    ":key_id",
  ]);
  expect(
    generateSql({ ...base, primary: ["id", "missing"] }, "delete"),
  ).toBeNull();
});
it("quotes each identifier and allocates unique names for normalized collisions", () => {
  const input = {
    ...base,
    namespace: "a.b",
    name: 'a"b',
    columns: ["select", "A B", "a_b", "a_b_2"].map((name) => ({
      ...base.columns[0],
      name,
    })),
  };
  expect(generateSql(input, "columns")).toBe(
    'SELECT "select", "A B", "a_b", "a_b_2" FROM "a.b"."a""b";',
  );
  expect(
    sqlParameters(generateSql(input, "insert")!, "postgresql").map(
      (p) => p.name,
    ),
  ).toEqual([":value_select", ":value_a_b", ":value_a_b_2", ":value_a_b_2_2"]);
});
it("omits default and managed columns on insert and rejects unknown flags", () => {
  const [a, b, c] = base.columns;
  expect(
    generateSql(
      {
        ...base,
        columns: [{ ...a, generated: true }, { ...b, hasDefault: true }, c],
      },
      "insert",
    ),
  ).toBe(
    'INSERT INTO "sales"."Order" ("Order Total") VALUES (:value_order_total);',
  );
  expect(
    generateSql(
      { ...base, columns: [{ ...c, identityAlways: true }] },
      "insert",
    ),
  ).toBeNull();
  expect(
    generateSql(
      { ...base, columns: [{ name: "unknown" } as typeof c] },
      "insert",
    ),
  ).toBeNull();
});
it.each(["byKey", "update", "delete"] as const)(
  "requires a complete verified PostgreSQL key for %s",
  (action) => {
    for (const primary of [
      null,
      [],
      ["tenant", "tenant"],
      ["tenant", "missing"],
    ])
      expect(generateSql({ ...base, primary }, action)).toBeNull();
    for (const engine of ["clickhouse", "redshift"] as const)
      expect(generateSql({ ...base, engine }, action)).toBeNull();
    expect(generateSql({ ...base, ordinary: false }, action)).toBeNull();
    expect(generateSql(base, action)).toContain(
      'WHERE "tenant" = :key_tenant AND "id" = :key_id;',
    );
  },
);
it("keeps reads on read-only profiles and enforces the UTF-8 limit", () => {
  for (const action of ["delete", "insert", "update"] as const)
    expect(generateSql({ ...base, readOnly: true }, action)).toBeNull();
  expect(generateSql({ ...base, readOnly: true }, "byKey")).toMatch(/^SELECT/);
  expect(generateSql({ ...base, columns: [] }, "columns")).toBeNull();
  expect(generateSql({ ...base, columns: [] }, "count")).toBe(
    'SELECT COUNT(*) FROM "sales"."Order";',
  );
  expect(
    generateSql({ ...base, name: "🚀".repeat(262144) }, "count"),
  ).toBeNull();
});
it("refuses potentially truncated Redshift metadata", () => {
  const input = {
    ...base,
    engine: "redshift" as const,
    columns: Array.from({ length: 1001 }, (_, i) => ({
      ...base.columns[0],
      name: "c" + i,
    })),
  };
  expect(generateSql(input, "columns")).toBeNull();
  expect(generateSql(input, "insert")).toBeNull();
  expect(generateSql(input, "count")).toBeTruthy();
});
