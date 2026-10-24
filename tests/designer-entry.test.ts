import { expect, it } from "vitest";
import { designerMode } from "../src/designer/entry";
import type { MetadataNode } from "../src/metadata/types";

const unit = "\u001f";
const node = (
  id: string,
  kind: MetadataNode["kind"],
  designTable = false,
): MetadataNode => ({
  id,
  kind,
  name: id.split(unit).at(-1)!,
  detail: "",
  expandable: true,
  capabilities: {
    createKinds: [],
    showDdl: true,
    editSql: true,
    dropSql: true,
    designTable,
  },
});

it("opens New Table on a PostgreSQL schema and a ClickHouse database", () => {
  expect(
    designerMode(
      "postgresql",
      node(["n", "sonicdb", "public"].join(unit), "namespace"),
      "design:new",
    ),
  ).toEqual({ kind: "create", database: "sonicdb", namespace: "public" });
  expect(
    designerMode(
      "clickhouse",
      node(["d", "analytics"].join(unit), "database"),
      "design:new",
    ),
  ).toEqual({ kind: "create", database: "analytics", namespace: "analytics" });
  expect(
    designerMode(
      "postgresql",
      node(["d", "sonicdb"].join(unit), "database"),
      "design:new",
    ),
  ).toBeNull();
});

it("opens Modify Table only on a table the backend allows", () => {
  const id = ["t", "sonicdb", "public", "orders"].join(unit);
  expect(
    designerMode("postgresql", node(id, "table", true), "design:modify"),
  ).toEqual({
    kind: "modify",
    nodeId: id,
    database: "sonicdb",
    namespace: "public",
    name: "orders",
  });
  expect(
    designerMode("postgresql", node(id, "table", false), "design:modify"),
  ).toBeNull();
  const ch = ["t", "analytics", "events"].join(unit);
  expect(
    designerMode("clickhouse", node(ch, "table", true), "design:modify"),
  ).toMatchObject({
    database: "analytics",
    namespace: "analytics",
    name: "events",
  });
});

it("opens Add column only for a supported table", () => {
  for (const engine of ["postgresql", "clickhouse"] as const) {
    const id = (
      engine === "postgresql"
        ? ["t", "sonicdb", "public", "orders"]
        : ["t", "analytics", "events"]
    ).join(unit);
    expect(
      designerMode(engine, node(id, "table", true), "design:add-column"),
    ).toMatchObject({ kind: "addColumn", nodeId: id });
    expect(
      designerMode(engine, node(id, "table", false), "design:add-column"),
    ).toBeNull();
    expect(
      designerMode(engine, node("invalid", "table", true), "design:add-column"),
    ).toBeNull();
  }
});
