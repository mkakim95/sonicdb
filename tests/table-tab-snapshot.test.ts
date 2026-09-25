import { describe, expect, it } from "vitest";
import {
  restoreTablePage,
  type TableTabSnapshot,
} from "../src/queries/tableTabSnapshot";

const table: TableTabSnapshot = {
  engine: "postgresql",
  nodeId: ["t", "analytics", "public", "orders"].join("\x1f"),
  sql: 'SELECT * FROM "public"."orders" WHERE status = \'paid\' ORDER BY id DESC LIMIT 100 OFFSET 200',
  size: 100,
  offset: 200,
  filter: "status = 'paid'",
  order: "id DESC",
};
const binding = { profileId: "p", database: "analytics", targetKey: "route" };

describe("table tab snapshot", () => {
  it("restores the exact PostgreSQL page without runtime rows", () => {
    expect(restoreTablePage(table, table.sql, binding)).toMatchObject({
      source: {
        nodeId: table.nodeId,
        from: '"public"."orders"',
        engine: "postgresql",
        database: "analytics",
      },
      size: 100,
      offset: 200,
      filter: "status = 'paid'",
      order: "id DESC",
      rows: -1,
      total: -1,
      complete: false,
      sql: table.sql,
    });
  });
  it("keeps edited SQL and rejects invalid or mismatched table context", () => {
    expect(restoreTablePage(table, "SELECT 1", binding)).toBeNull();
    expect(
      restoreTablePage({ ...table, offset: -1 }, table.sql, binding),
    ).toBeNull();
    expect(
      restoreTablePage(
        { ...table, nodeId: "d\x1fanalytics" },
        table.sql,
        binding,
      ),
    ).toBeNull();
    expect(
      restoreTablePage({ ...table, engine: "clickhouse" }, table.sql, binding),
    ).toBeNull();
  });
});
