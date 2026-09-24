import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
import {
  consoleDatabase,
  loadCompletionSchema,
  MAX_COMPLETION_NAMESPACES,
  sqlNamespace,
} from "../src/metadata/completion";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataChildren, MetadataNode } from "../src/metadata/types";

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

function catalog(listings: Record<string, MetadataNode[]>) {
  const asked: (string | null)[] = [];
  return {
    asked,
    api: {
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
      truncated: false,
    });
    // The database the console is on, never the profile's.
    expect(asked).toEqual([
      databaseId("shop"),
      namespaceId("shop", "public"),
      namespaceId("shop", "sales"),
    ]);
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
    expect(schema.relations).toEqual([
      { namespace: "events", name: "hits", kind: "table" },
    ]);
  });
});

/** What the editor offers at the end of `doc`, with these hints installed. */
async function offered(doc: string, hints: ReturnType<typeof sqlNamespace>) {
  const state = EditorState.create({
    doc,
    extensions: sql({
      dialect: PostgreSQL,
      schema: hints,
      defaultSchema: "public",
    }),
  });
  const context = new CompletionContext(state, doc.length, false);
  const sources = state.languageDataAt<
    (
      context: CompletionContext,
    ) => CompletionResult | null | Promise<CompletionResult | null>
  >("autocomplete", doc.length);
  const options = [];
  for (const source of sources) {
    const result = await source(context);
    if (result) options.push(...result.options);
  }
  return options;
}

describe("sqlNamespace", () => {
  const hints = sqlNamespace({
    relations: [
      { namespace: "public", name: "orders", kind: "table" },
      { namespace: "public", name: "order_totals", kind: "view" },
      { namespace: "sales", name: "monthly", kind: "view" },
    ],
    defaultSchema: "public",
    truncated: false,
  });

  it("offers the default schema's tables and views unqualified, typed as such", async () => {
    const options = await offered("SELECT * FROM ord", hints);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "orders", type: "table" }),
        expect.objectContaining({ label: "order_totals", type: "view" }),
        expect.objectContaining({ label: "sales", type: "namespace" }),
      ]),
    );
    expect(options.map(({ label }) => label)).not.toContain("monthly");
  });

  it("offers another schema's relations after its name", async () => {
    const options = await offered("SELECT * FROM sales.", hints);
    expect(options.map(({ label }) => label)).toContain("monthly");
    expect(options.map(({ label }) => label)).not.toContain("orders");
  });
});
