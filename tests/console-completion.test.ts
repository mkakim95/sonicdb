import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  consoleDatabase,
  completionForSearchPath,
  loadCompletionSchema,
  loadRelationColumns,
  MAX_COMPLETION_NAMESPACES,
  namespacesOf,
  relationsIn,
  resolveRelation,
  visibleRelations,
} from "../src/metadata/completion";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataChildren, MetadataNode } from "../src/metadata/types";
import { sqlLanguageFor } from "../src/editor/config";

const node = (id: string, kind: MetadataNode["kind"], name: string) => ({
  id,
  kind,
  name,
  detail: "",
  expandable: kind !== "column",
});
const reply = (nodes: MetadataNode[], truncated = false): MetadataChildren => ({
  nodes,
  truncated,
  source: "server",
  loadedAtMs: 0,
  warning: null,
});

function catalog(listings: Record<string, MetadataNode[]>, path = ["public"]) {
  const asked: (string | null)[] = [];
  return {
    asked,
    api: {
      async searchPath() {
        return path;
      },
      async children(_profile: string, parent: string | null) {
        asked.push(parent);
        return reply(listings[parent ?? ""] ?? []);
      },
    },
  };
}

describe("consoleDatabase", () => {
  it("is empty for the profile's own database and names any other", () => {
    expect(consoleDatabase({ database: "analytics" }, "analytics")).toBe("");
    expect(consoleDatabase({ database: "analytics" }, "reporting")).toBe(
      "reporting",
    );
  });
});

describe("loadCompletionSchema", () => {
  it("reads every schema of a PostgreSQL database, and tells tables from views", async () => {
    const { api, asked } = catalog({
      [databaseId("shop")]: [
        node(namespaceId("shop", "public"), "namespace", "public"),
        node(namespaceId("shop", "sales"), "namespace", "sales"),
      ],
      [namespaceId("shop", "public")]: [
        node(relationId("shop", "public", "orders"), "table", "orders"),
      ],
      [namespaceId("shop", "sales")]: [
        node(relationId("shop", "sales", "monthly"), "view", "monthly"),
      ],
    });
    const schema = await loadCompletionSchema(
      api,
      { id: "p", engine: "postgresql" },
      "shop",
    );
    expect(schema).toEqual({
      relations: [
        { namespace: "public", name: "orders", kind: "table" },
        { namespace: "sales", name: "monthly", kind: "view" },
      ],
      defaultSchema: "public",
      searchPath: ["public"],
      truncated: false,
    });
    // The database the console is on, never the profile's.
    expect(asked).toEqual([
      databaseId("shop"),
      namespaceId("shop", "public"),
      namespaceId("shop", "sales"),
    ]);
  });

  it("uses the server's effective search_path, not public by default", async () => {
    const { api } = catalog(
      {
        [databaseId("shop")]: [
          node(namespaceId("shop", "sales"), "namespace", "sales"),
          node(namespaceId("shop", "public"), "namespace", "public"),
        ],
      },
      ["sales", "public"],
    );
    const schema = await loadCompletionSchema(
      api,
      { id: "p", engine: "postgresql" },
      "shop",
    );
    expect(schema.searchPath).toEqual(["sales", "public"]);
    expect(schema.defaultSchema).toBe("sales");
  });

  it("offers nothing unqualified where there is no public schema", async () => {
    const { api } = catalog({
      [databaseId("shop")]: [
        node(namespaceId("shop", "core"), "namespace", "core"),
      ],
    });
    const schema = await loadCompletionSchema(
      api,
      { id: "p", engine: "postgresql" },
      "shop",
    );
    expect(schema.defaultSchema).toBeUndefined();
  });

  it("stops reading schemas at the cap and says so", async () => {
    const namespaces = Array.from(
      { length: MAX_COMPLETION_NAMESPACES + 5 },
      (_, index) =>
        node(namespaceId("shop", `s${index}`), "namespace", `s${index}`),
    );
    const { api, asked } = catalog({ [databaseId("shop")]: namespaces });
    const schema = await loadCompletionSchema(
      api,
      { id: "p", engine: "postgresql" },
      "shop",
    );
    expect(asked).toHaveLength(1 + MAX_COMPLETION_NAMESPACES);
    expect(schema.truncated).toBe(true);
  });

  it("reads a ClickHouse database's tables directly, and completes them unqualified", async () => {
    const { api, asked } = catalog({
      [databaseId("events")]: [
        node(relationId(null, "events", "hits"), "table", "hits"),
      ],
    });
    const schema = await loadCompletionSchema(
      api,
      { id: "p", engine: "clickhouse" },
      "events",
    );
    expect(asked).toEqual([databaseId("events")]);
    expect(schema.defaultSchema).toBe("events");
    expect(schema.searchPath).toEqual(["events"]);
    expect(schema.relations).toEqual([
      { namespace: "events", name: "hits", kind: "table" },
    ]);
  });
});

describe("relation lookup", () => {
  const schema = {
    relations: [
      { namespace: "public", name: "orders", kind: "table" as const },
      { namespace: "public", name: "order_totals", kind: "view" as const },
      { namespace: "sales", name: "orders", kind: "table" as const },
      { namespace: "sales", name: "monthly", kind: "view" as const },
    ],
    searchPath: ["sales", "public"],
    defaultSchema: "sales",
    truncated: false,
  };

  it("offers each unqualified name once, from the first schema on the path", () => {
    expect(visibleRelations(schema)).toEqual([
      schema.relations[2],
      schema.relations[3],
      schema.relations[1],
    ]);
  });

  it("keeps a schema's own relations apart from the path's", () => {
    expect(relationsIn(schema, "public")).toEqual([
      schema.relations[0],
      schema.relations[1],
    ]);
    expect(namespacesOf(schema)).toEqual(["public", "sales"]);
  });

  it("offers later search_path relations when the first schema is empty", () => {
    expect(
      visibleRelations({ ...schema, searchPath: ["empty", "public"] }).map(
        ({ name }) => name,
      ),
    ).toEqual(["orders", "order_totals"]);
  });

  it("resolves by search_path unqualified and exactly when qualified", () => {
    expect(resolveRelation(schema, ["orders"])).toBe(schema.relations[2]);
    expect(resolveRelation(schema, ["public", "orders"])).toBe(
      schema.relations[0],
    );
    expect(resolveRelation(schema, ["public", "monthly"])).toBeNull();
    expect(resolveRelation(schema, ["shop", "public", "orders"])).toBeNull();
  });

  it("applies the active SQL session's search_path after SET", () => {
    const changed = completionForSearchPath(schema, ["public", "sales"]);
    expect(changed.defaultSchema).toBe("public");
    expect(changed.searchPath).toEqual(["public", "sales"]);
    expect(resolveRelation(changed, ["orders"])).toBe(schema.relations[0]);
  });
});

describe("column completion", () => {
  const schema = {
    relations: [
      { namespace: "public", name: "orders", kind: "table" as const },
      { namespace: "sales", name: "orders", kind: "table" as const },
    ],
    searchPath: ["sales", "public"],
    defaultSchema: "sales",
    truncated: false,
  };

  it("reads only the referenced table's columns and offers them after its alias", async () => {
    const id = relationId("shop", "sales", "orders");
    const { api, asked } = catalog({
      [id]: [
        node(`${id}\u001fid`, "column", "id"),
        node(`${id}\u001ftotal`, "column", "total"),
      ],
    });
    const doc = "SELECT o. FROM orders o";
    const state = EditorState.create({
      doc,
      extensions: sqlLanguageFor("postgresql", async () => ({
        engine: "postgresql",
        schemaInfo: schema,
        columns: (relation) => loadRelationColumns(api, "p", "shop", relation),
      })),
    });
    const position = doc.indexOf("o.") + 2;
    const context = new CompletionContext(state, position, true);
    const sources = state.languageDataAt<
      (
        context: CompletionContext,
      ) => CompletionResult | null | Promise<CompletionResult | null>
    >("autocomplete", position);
    const options = (
      await Promise.all(sources.map((source) => source(context)))
    ).flatMap((result) => result?.options ?? []);
    expect(options.map((option) => option.label)).toEqual(
      expect.arrayContaining(["id", "total"]),
    );
    expect(asked).toEqual([id]);
  });
});
