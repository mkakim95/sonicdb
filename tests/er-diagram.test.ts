import { expect, it } from "vitest";
import { loadDiagram } from "../src/diagram/model";
import { exportDiagramText } from "../src/diagram/export";
import { databaseId, relationId, columnId } from "../src/metadata/tree";
import type { MetadataChildren, MetadataKind } from "../src/metadata/types";

it("shows a ClickHouse database's table structure without querying for foreign keys", async () => {
  const database = databaseId("metrics");
  const events = relationId(null, "metrics", "events");
  const makeNode = (
    id: string,
    kind: MetadataKind,
    name: string,
    detail = "",
    primaryKey = false,
  ) => ({ id, kind, name, detail, primaryKey, expandable: kind === "table" });
  const listing: Record<string, MetadataChildren["nodes"]> = {
    [database]: [
      makeNode(events, "table", "events"),
      makeNode(relationId(null, "metrics", "daily"), "view", "daily"),
    ],
    [events]: [
      makeNode(
        columnId(null, "metrics", "events", "id"),
        "column",
        "id",
        "UInt64",
        true,
      ),
      makeNode(
        columnId(null, "metrics", "events", "labels"),
        "column",
        "labels",
        "Array(String)",
      ),
    ],
  };
  const data = await loadDiagram(
    {
      children: async (_profile, parent) => ({
        nodes: listing[parent ?? ""] ?? [],
        truncated: false,
        source: "server",
        loadedAtMs: 0,
        warning: null,
      }),
      relation: async () => {
        throw new Error("ClickHouse diagrams use table columns.");
      },
    },
    {
      profileId: "metrics",
      targetKey: null,
      database: null,
      namespace: "metrics",
    },
    false,
    new AbortController().signal,
  );
  expect(data.partial).toBe(false);
  expect(data.tables.map(({ name, columns }) => ({ name, columns }))).toEqual([
    {
      name: "events",
      columns: [
        { name: "id", type: "UInt64", keys: ["PK"] },
        { name: "labels", type: "Array(String)", keys: [] },
      ],
    },
  ]);
  expect(data.relationships).toEqual([]);
});

it("escapes Mermaid table labels and preserves columns that start with a key token", () => {
  const diagram = {
    partial: false,
    relationships: [],
    tables: [
      {
        id: "orders",
        namespace: "public",
        name: "tax%rates\\current",
        unavailable: false,
        external: false,
        keys: [],
        columns: [{ name: "PK-value", type: "integer", keys: [] }],
      },
    ],
  };
  const output = exportDiagramText(diagram, "mmd");
  expect(output).toContain('table_1["public.tax#37;rates#92;current"]');
  expect(output).toContain('integer column_1 "PK-value: integer"');
});
