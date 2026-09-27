import { describe, expect, it } from "vitest";
import { relationId } from "../src/metadata/tree";
import { tableRouteMatches } from "../src/queries/tableRoute";

const postgres = {
  engine: "postgresql" as const,
  database: "app",
  targetKey: "route",
};
const clickhouse = {
  engine: "clickhouse" as const,
  database: "default",
  targetKey: "route",
};
const binding = (database = "", targetKey = "route") => ({
  profileId: "p",
  database,
  targetKey,
});
const orders = (database: string) => ({
  engine: "postgresql" as const,
  nodeId: relationId(database, "public", "orders"),
});

describe("tableRouteMatches", () => {
  it("matches a PostgreSQL page in the database the tab names", () => {
    expect(
      tableRouteMatches(postgres, binding("analytics"), orders("analytics")),
    ).toBe(true);
  });
  it("falls back to the profile's own database when the tab names none", () => {
    expect(tableRouteMatches(postgres, binding(), orders("app"))).toBe(true);
  });
  it("refuses a different route", () => {
    expect(
      tableRouteMatches(postgres, binding("", "other"), orders("app")),
    ).toBe(false);
  });
  it("refuses a profile whose route is unknown", () => {
    expect(
      tableRouteMatches(
        { ...postgres, targetKey: undefined },
        binding(),
        orders("app"),
      ),
    ).toBe(false);
  });
  it("refuses a page of the other engine", () => {
    expect(tableRouteMatches(clickhouse, binding(), orders("app"))).toBe(false);
  });
  it("refuses a PostgreSQL relation in another database", () => {
    expect(tableRouteMatches(postgres, binding(), orders("billing"))).toBe(
      false,
    );
  });
  it("ignores the database on ClickHouse, where one connection reaches all", () => {
    expect(
      tableRouteMatches(clickhouse, binding("elsewhere"), {
        engine: "clickhouse",
        nodeId: relationId("events", "events", "hits"),
      }),
    ).toBe(true);
  });
});
