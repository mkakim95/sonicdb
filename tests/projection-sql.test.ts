import { it, expect } from "vitest";
import { aliasFor, projectionSql } from "../src/editor/projectionSql";
it("allocates distinct aliases and quotes each segment", () => {
  expect(aliasFor("order_items", ["oi", "oi2"])).toBe("oi3");
  expect(
    projectionSql("postgresql", "o", [
      { name: "id", type: "int8" },
      { name: "Unit Price", type: "numeric" },
    ]),
  ).toBe('o.id, o."Unit Price"');
  expect(projectionSql("postgresql", null, [])).toBeNull();
});
it("avoids reserved words and ambiguous or empty identifiers", () => {
  expect(aliasFor("all_sales", [])).toBe("as2");
  expect(aliasFor("123", [])).toBe("t");
  const id = { name: "id", type: "int" };
  expect(projectionSql("postgresql", null, [id, id])).toBeNull();
  expect(projectionSql("postgresql", "", [id])).toBeNull();
  expect(projectionSql("postgresql", "a.b", [{ ...id, name: 'a"b' }])).toBe(
    '"a.b"."a""b"',
  );
});
