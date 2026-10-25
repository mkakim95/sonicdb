import { describe, expect, it } from "vitest";
import {
  parseRelationId,
  quoteIdentifier,
  tableSource,
} from "../src/metadata/tableData";
import { columnId, databaseId, relationId } from "../src/metadata/tree";
import type { MetadataKind, MetadataNode } from "../src/metadata/types";
import type { ConnectionProfile, Engine } from "../src/connections/types";

const node = (id: string, kind: MetadataKind, name: string): MetadataNode => ({
  id,
  kind,
  name,
  detail: "",
  expandable: kind !== "column",
});
const profile = (
  engine: Engine,
  database: string,
  name = "Warehouse",
): ConnectionProfile => ({
  id: "p1",
  name,
  engine,
  host: "db.example.test",
  port: engine === "postgresql" ? 5432 : 8123,
  database,
  username: "analyst",
  tlsMode: "disable",
  caCertificatePem: null,
  clientCertificatePath: "",
  clientKeyPath: "",
  clientCertificateAuth: false,
  connectTimeoutSeconds: 10,
  queryTimeoutSeconds: 30,
  ssh: null,
  historyEnabled: true,
  databases: [],
  hasPassword: true,
  readOnly: false,
  folder: "",
});

describe("relation node ids", () => {
  it("decodes both shapes the backend encodes", () => {
    expect(parseRelationId(relationId("shop", "public", "orders"))).toEqual({
      database: "shop",
      namespace: "public",
      relation: "orders",
    });
    expect(parseRelationId(relationId(null, "analytics", "events"))).toEqual({
      database: null,
      namespace: "analytics",
      relation: "events",
    });
  });
  it("refuses every level that is not a relation", () => {
    expect(parseRelationId(databaseId("shop"))).toBeNull();
    expect(parseRelationId(columnId("shop", "public", "orders", "id"))).toBe(
      null,
    );
    expect(parseRelationId("")).toBeNull();
  });
});

describe("identifier quoting", () => {
  it("doubles a quote for PostgreSQL and escapes for ClickHouse", () => {
    expect(quoteIdentifier("postgresql", 'we"ird')).toBe('"we""ird"');
    expect(quoteIdentifier("clickhouse", "we`ird")).toBe("`we\\`ird`");
    expect(quoteIdentifier("clickhouse", "back\\slash")).toBe(
      "`back\\\\slash`",
    );
  });
  // A name that is a keyword, upper case or holds a dot is exactly the one an
  // unquoted statement would read as something else.
  it("quotes a name that needs no quoting", () => {
    expect(quoteIdentifier("postgresql", "orders")).toBe('"orders"');
    expect(quoteIdentifier("clickhouse", "orders")).toBe("`orders`");
  });
});

describe("opening a table's rows", () => {
  it("reads a table in the session's own database", () => {
    expect(
      tableSource(
        profile("postgresql", "shop"),
        node(relationId("shop", "public", "orders"), "table", "orders"),
      ),
    ).toEqual({
      nodeId: relationId("shop", "public", "orders"),
      from: `"public"."orders"`,
      engine: "postgresql",
      title: "public.orders",
      database: "",
    });
  });
  it("opens a view the same way", () => {
    expect(
      tableSource(
        profile("postgresql", "shop"),
        node(relationId("shop", "sales", "monthly"), "view", "monthly"),
      )?.from,
    ).toBe(`"sales"."monthly"`);
  });
  it("names a ClickHouse database as the level above the table", () => {
    expect(
      tableSource(
        profile("clickhouse", "default"),
        node(relationId(null, "analytics", "events"), "table", "events"),
      ),
    ).toEqual({
      nodeId: relationId(null, "analytics", "events"),
      from: "`analytics`.`events`",
      engine: "clickhouse",
      title: "analytics.events",
      database: "",
    });
  });
  // ClickHouse reaches its whole server on one connection, so a database in
  // the tree is never a database the tab has to be moved to.
  it("never moves a ClickHouse tab, whatever the profile connects to", () => {
    expect(
      tableSource(
        profile("clickhouse", "default"),
        node(relationId(null, "logs", "access"), "table", "access"),
      )?.database,
    ).toBe("");
  });
  /**
   * The tree browses every database of a PostgreSQL server and a session stays
   * in the one it connected to, so the tab has to be opened on the database
   * the object lives in. Running it on the profile's own would name a schema
   * in the wrong database — an error, or another table of the same name.
   */
  it("moves a PostgreSQL tab to the database the table is in", () => {
    const source = tableSource(
      profile("postgresql", "shop"),
      node(relationId("reporting", "marts", "orders"), "table", "orders"),
    );
    expect(source?.from).toBe(`"marts"."orders"`);
    expect(source?.database).toBe("reporting");
  });
  it("opens nothing for a level that is not a table or a view", () => {
    const pg = profile("postgresql", "shop");
    expect(tableSource(pg, node(databaseId("shop"), "database", "shop"))).toBe(
      null,
    );
    expect(
      tableSource(
        pg,
        node(columnId("shop", "public", "orders", "id"), "column", "id"),
      ),
    ).toBeNull();
  });
  // A table node whose id does not decode is a contract break, not a table.
  it("opens nothing when the node id is not a relation id", () => {
    expect(
      tableSource(profile("postgresql", "shop"), node("t", "table", "orders")),
    ).toBeNull();
  });
});
