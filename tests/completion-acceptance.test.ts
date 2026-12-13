import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import {
  CompletionContext,
  insertCompletionText,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sqlLanguageFor } from "../src/editor/config";
import type { Engine } from "../src/connections/types";
import { CompletionCatalog } from "../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataNode } from "../src/metadata/types";

/**
 * The acceptance matrix of the autocompletion plan (section E6), row by row,
 * through the editor's real sources and the real catalog over a fake server:
 * what is offered, what accepting it leaves in the document, and which
 * catalog listings were read. Rows about switching tabs, a server going
 * offline and a USE that ran live in use-console-metadata.test.ts and
 * tests/ui/autocompletion.spec.ts.
 */

const node = (kind: MetadataNode["kind"], name: string, detail = "") => ({
  id: name,
  kind,
  name,
  detail,
  expandable: kind !== "column",
});
const columns = (...list: [string, string][]) =>
  list.map(([name, type]) => node("column", name, type));

const postgres: Record<string, MetadataNode[]> = {
  [databaseId("shop")]: [
    node("namespace", "public"),
    node("namespace", "sales"),
  ],
  [namespaceId("shop", "public")]: [
    node("table", "orders"),
    node("table", "users"),
    node("table", "заказы"),
  ],
  [namespaceId("shop", "sales")]: [
    node("table", "orders"),
    node("table", "invoices"),
  ],
  [relationId("shop", "public", "orders")]: columns(
    ["id", "int4"],
    ["user_id", "int4"],
    ["total", "numeric"],
    ["UserID", "int4"],
    ["Order Total", "numeric"],
    ["a.b", "text"],
  ),
  [relationId("shop", "public", "users")]: columns(
    ["id", "int4"],
    ["name", "text"],
  ),
  [relationId("shop", "sales", "orders")]: columns(
    ["id", "int4"],
    ["region", "text"],
  ),
};
const clickhouse: Record<string, MetadataNode[]> = {
  "": [node("database", "analytics")],
  [databaseId("analytics")]: [node("table", "Events"), node("table", "events")],
  [relationId(null, "analytics", "Events")]: columns(
    ["UserID", "UInt64"],
    ["EventTime", "DateTime64(3)"],
    ["Order Total", "Decimal(18, 2)"],
  ),
  [relationId(null, "analytics", "events")]: columns(
    ["id", "UInt64"],
    ["kind", "LowCardinality(String)"],
  ),
};

/** Offer at `|`, from both sources, and read what the catalog was asked. */
async function at(
  sql: string,
  engine: Engine,
  path = ["public"],
  {
    incoming = "complete",
    multi = false,
  }: { incoming?: "complete" | "missing" | "capped"; multi?: boolean } = {},
) {
  const asked: (string | null)[] = [];
  const listings = engine === "clickhouse" ? clickhouse : postgres;
  const enumReads: string[] = [];
  const relationships: string[] = [];
  const api = {
    async enumLabels(_profile: string, id: string, column: string) {
      enumReads.push(id + "." + column);
      if (column !== "status") return [];
      return id === relationId("shop", "public", "shipments")
        ? [
            "waiting",
            "O'Brien",
            "NULL",
            "true",
            "123",
            "雪",
            "",
            "a\\b",
            "line\nbreak",
          ]
        : ["other"];
    },
    async relation(_profile: string, id: string) {
      relationships.push(id);
      const fk = {
        name: "orders_user_fk",
        columns: ["user_id"],
        targetColumns: ["id"],
        sourceNamespace: "public",
        sourceRelation: "orders",
        targetNamespace: "public",
        targetRelation: "users",
      };
      const users = id === relationId("shop", "public", "users");
      const orders = id === relationId("shop", "public", "orders");
      return {
        columns: [],
        keys: [],
        indexes: [],
        rowKey: null,
        view: false,
        foreignKeys: orders
          ? [fk, { ...fk, name: "parent", targetRelation: "orders" }]
          : [],
        referencedBy:
          incoming === "missing"
            ? undefined!
            : users && incoming === "capped"
              ? Array.from({ length: 200 }, (_, i) => ({
                  ...fk,
                  sourceRelation: "other_" + i,
                }))
              : users
                ? [
                    fk,
                    { ...fk, name: "owner", columns: ["id"] },
                    { ...fk, name: "hidden", columns: ["secret"] },
                  ]
                : [],
      };
    },
    async searchPath() {
      return path;
    },
    async children(_profile: string, parent: string | null) {
      asked.push(parent);
      return {
        nodes:
          sql.includes("shipments") && parent?.startsWith("n")
            ? [...(listings[parent] ?? []), node("table", "shipments")]
            : parent?.endsWith("shipments")
              ? columns(["status", "status"], ["note", "text"])
              : (listings[parent ?? ""] ?? []),
        truncated: false,
        source: "server" as const,
        loadedAtMs: 0,
        warning: null,
      };
    },
  };
  const config = new CompletionCatalog(api).config(
    { id: "p", engine, targetKey: "route" },
    engine === "clickhouse" ? "analytics" : "shop",
    null,
  );
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  const state = EditorState.create({
    doc,
    selection: multi
      ? EditorSelection.create(
          [EditorSelection.cursor(0), EditorSelection.cursor(pos)],
          1,
        )
      : undefined,
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      sqlLanguageFor(engine, async () => config),
    ],
  });
  const context = new CompletionContext(state, pos, true);
  const [local, catalog] = state.languageDataAt<
    (
      context: CompletionContext,
    ) => CompletionResult | null | Promise<CompletionResult | null>
  >("autocomplete", pos);
  const results = {
    local: (await local(context)) as CompletionResult | null,
    catalog: await catalog(context),
  };
  const shown = (result: CompletionResult | null) =>
    result?.options.map((option) => option.displayLabel ?? option.label) ?? [];
  return {
    enumReads,
    relationships,
    catalog: shown(results.catalog),
    local: shown(results.local),
    /** Column listings read, as `namespace.relation`. */
    columnReads: asked
      .filter((parent) => parent?.startsWith("t"))
      .map((parent) => parent!.split("\u001f").slice(-2).join(".")),
    detail(label: string) {
      return results.catalog?.options.find((o) => o.label === label)?.detail;
    },
    accept(label: string, from: "catalog" | "local" = "catalog") {
      const result = results[from]!;
      const option = result.options.find(
        (candidate) => (candidate.displayLabel ?? candidate.label) === label,
      );
      expect(option, label).toBeDefined();
      const text =
        typeof option!.apply === "string" ? option!.apply : option!.label;
      return state
        .update(
          insertCompletionText(state, text, result.from, result.to ?? pos),
        )
        .state.doc.toString();
    },
  };
}

describe("acceptance matrix", () => {
  it("PG `SELECT o.| FROM orders o`: orders from the first search_path schema", async () => {
    const hit = await at("SELECT o.| FROM orders o", "postgresql", [
      "sales",
      "public",
    ]);
    expect(hit.catalog).toEqual(["id", "region"]);
    expect(hit.columnReads).toEqual(["sales.orders"]);
  });

  it("PG `SELECT p.| FROM public.orders p`: only public.orders, with sales.orders present", async () => {
    const hit = await at("SELECT p.| FROM public.orders p", "postgresql", [
      "sales",
      "public",
    ]);
    expect(hit.catalog).toContain("total");
    expect(hit.catalog).not.toContain("region");
    expect(hit.columnReads).toEqual(["public.orders"]);
  });

  it("PG `SELECT * FROM public.|`: a sales-only table is not offered", async () => {
    const hit = await at("SELECT * FROM public.|", "postgresql", [
      "sales",
      "public",
    ]);
    expect(hit.catalog.slice(0, 3).sort()).toEqual([
      "orders",
      "users",
      "заказы",
    ]);
    expect(hit.catalog).not.toContain("invoices");
    expect(hit.local).toEqual([]);
  });

  it("`SELECT | FROM orders o JOIN users u …`: shared id only qualified", async () => {
    const hit = await at(
      "SELECT | FROM orders o JOIN users u ON o.user_id=u.id",
      "postgresql",
    );
    expect(hit.catalog).toEqual(
      expect.arrayContaining(["o.id", "u.id", "name", "total"]),
    );
    expect(hit.catalog).not.toContain("id");
    expect(hit.accept("u.id")).toBe(
      "SELECT u.id FROM orders o JOIN users u ON o.user_id=u.id",
    );
    expect(hit.columnReads.sort()).toEqual(["public.orders", "public.users"]);
  });

  it("`WITH recent(order_id) AS (…) SELECT r.| FROM recent r`: order_id, no source id", async () => {
    const hit = await at(
      "WITH recent(order_id) AS (SELECT id FROM orders) SELECT r.| FROM recent r",
      "postgresql",
    );
    expect(hit.catalog).toEqual(["order_id"]);
    expect(hit.columnReads).toEqual([]);
  });

  it("`SELECT x.| FROM (SELECT id AS order_id FROM orders) x`: order_id only", async () => {
    const hit = await at(
      "SELECT x.| FROM (SELECT id AS order_id FROM orders) x",
      "postgresql",
    );
    expect(hit.catalog).toEqual(["order_id"]);
    expect(hit.columnReads).toEqual([]);
  });

  it("`… WHERE EXISTS (SELECT 1 FROM users o WHERE o.|)`: the inner o is users", async () => {
    const hit = await at(
      "SELECT o.id FROM orders o WHERE EXISTS (SELECT 1 FROM users o WHERE o.|)",
      "postgresql",
    );
    expect(hit.catalog).toEqual(["id", "name"]);
    expect(hit.columnReads).toEqual(["public.users"]);
  });

  it("CH `SELECT E.| FROM analytics.Events AS E`: case kept, ClickHouse types shown", async () => {
    const hit = await at("SELECT E.| FROM analytics.Events AS E", "clickhouse");
    expect(hit.catalog).toEqual(["UserID", "EventTime", "Order Total"]);
    expect(hit.detail("EventTime")).toBe("DateTime64(3) · E");
    expect(hit.columnReads).toEqual(["analytics.Events"]);
  });

  it("CH `SELECT * FROM events PREWHERE |`: events' columns, PREWHERE no alias", async () => {
    const hit = await at("SELECT * FROM events PREWHERE |", "clickhouse");
    expect(hit.catalog).toEqual(expect.arrayContaining(["id", "kind"]));
    expect(hit.catalog).not.toContain("prewhere");
    expect(hit.columnReads).toEqual(["analytics.events"]);
  });

  it("CH backtick-quoted alias and a name with a space: escaping and range", async () => {
    const hit = await at(
      "SELECT `E v`.| FROM analytics.Events AS `E v`",
      "clickhouse",
    );
    expect(hit.accept("Order Total")).toBe(
      "SELECT `E v`.`Order Total` FROM analytics.Events AS `E v`",
    );
    const started = await at(
      "SELECT `E v`.`Ord| FROM analytics.Events AS `E v`",
      "clickhouse",
    );
    expect(started.accept("Order Total")).toBe(
      "SELECT `E v`.`Order Total` FROM analytics.Events AS `E v`",
    );
    const unqualified = await at(
      "SELECT | FROM analytics.Events AS `E v`",
      "clickhouse",
    );
    expect(unqualified.accept("E v")).toBe(
      "SELECT `E v` FROM analytics.Events AS `E v`",
    );
  });

  it("UserID, quoted `Order Total`, a literal dot: the real name survives", async () => {
    const hit = await at("SELECT o.| FROM orders o", "postgresql");
    expect(hit.accept("UserID")).toBe('SELECT o."UserID" FROM orders o');
    expect(hit.accept("Order Total")).toBe(
      'SELECT o."Order Total" FROM orders o',
    );
    expect(hit.accept("a.b")).toBe('SELECT o."a.b" FROM orders o');
    const ch = await at("SELECT E.| FROM analytics.Events AS E", "clickhouse");
    expect(ch.accept("UserID")).toBe(
      "SELECT E.UserID FROM analytics.Events AS E",
    );
  });

  it("a comment or string with `FROM orders o` or `;` binds nothing and opens nothing", async () => {
    const commented = await at(
      "SELECT o.| FROM users x -- FROM orders o;",
      "postgresql",
    );
    expect(commented.catalog).toEqual([]);
    expect(commented.columnReads).toEqual([]);
    const literal = await at(
      "SELECT 'a; FROM orders o', x.| FROM users x",
      "postgresql",
    );
    expect(literal.catalog).toEqual(["id", "name"]);
    const inside = await at("SELECT 'FROM orders o.|'", "postgresql");
    expect([...inside.catalog, ...inside.local]).toEqual([]);
  });

  it("CH `uniqE|`, PG `jsonb_b|`: the engine's own functions, exact case", async () => {
    const ch = await at("SELECT uniqE|", "clickhouse");
    expect(ch.local).toContain("uniqExact");
    expect(ch.accept("uniqExact", "local")).toBe("SELECT uniqExact");
    const pg = await at("SELECT jsonb_b|", "postgresql");
    expect(pg.local).toContain("jsonb_build_object");
    expect(pg.local).not.toContain("uniqExact");
    expect(ch.local).not.toContain("jsonb_build_object");
  });

  it("a Cyrillic name completes and inserts as written", async () => {
    const hit = await at("SELECT * FROM зак|", "postgresql");
    expect(hit.catalog).toContain("заказы");
    expect(hit.accept("заказы")).toBe('SELECT * FROM "заказы"');
  });
});
it("adds a distinct alias after ordinary completion without replacing the schema", async () => {
  const hit = await at("SELECT * FROM users o JOIN sales.ord|", "postgresql");
  expect(hit.catalog).toEqual(["orders", "orders AS o2"]);
  expect(hit.accept("orders AS o2")).toBe(
    "SELECT * FROM users o JOIN sales.orders AS o2",
  );
  expect(
    (await at("SELECT * FROM ord| o", "postgresql")).catalog.some((option) =>
      option.includes(" AS "),
    ),
  ).toBe(false);
});

it("offers only readable foreign keys after ON with one right-side lookup", async () => {
  const result = await at(
    "SELECT * FROM orders o JOIN users u ON |",
    "postgresql",
  );
  expect(result.catalog).toContain("o.user_id = u.id");
  expect(result.catalog).toContain("o.id = u.id");
  expect(result.detail("o.user_id = u.id")).toContain("orders_user_fk");
  expect(result.catalog.join(" ")).not.toContain("secret");
  expect(result.relationships).toEqual([relationId("shop", "public", "users")]);
  expect(
    (await at("SELECT * FROM users u JOIN orders o ON o|", "redshift")).detail(
      "o.user_id = u.id",
    ),
  ).toMatch(/informational/i);
  expect(
    (await at("SELECT * FROM orders o JOIN orders p ON |", "postgresql"))
      .catalog,
  ).toEqual(expect.arrayContaining(["o.user_id = p.id", "p.user_id = o.id"]));
});
it("does not infer joins or read relationships for ordinary expressions", async () => {
  for (const sql of [
    "SELECT | FROM orders",
    "SELECT * FROM orders o JOIN users u ON |o.id = u.id",
    "WITH orders AS (SELECT 1) SELECT * FROM orders o JOIN users u ON |",
  ]) {
    expect((await at(sql, "postgresql")).relationships).toEqual([]);
  }
  const other = await at(
    "SELECT * FROM orders o JOIN users u ON |",
    "postgresql",
    ["sales", "public"],
  );
  expect(other.catalog.some((label) => label.includes(" = "))).toBe(false);
  expect(
    (await at("SELECT * FROM events a JOIN Events b ON |", "clickhouse"))
      .relationships,
  ).toEqual([]);
});
it("checks the bound left source when the provider omits reverse references", async () => {
  const hit = await at(
    "SELECT * FROM orders o JOIN users u ON |",
    "postgresql",
    ["public"],
    { incoming: "missing" },
  );
  expect(hit.catalog).toContain("o.user_id = u.id");
  expect(hit.relationships).toEqual([
    relationId("shop", "public", "users"),
    relationId("shop", "public", "orders"),
  ]);
});

it("keeps ON predicates separate from the next clause and preserves boolean literals", async () => {
  const result = await at(
    "SELECT * FROM orders o JOIN users u ON |WHERE u.id > 0",
    "postgresql",
  );
  expect(result.accept("o.user_id = u.id")).toBe(
    "SELECT * FROM orders o JOIN users u ON o.user_id = u.id WHERE u.id > 0",
  );
  for (const literal of ["TRUE", "false", "null"]) {
    const existing = await at(
      "SELECT * FROM orders o JOIN users u ON " + literal + "|",
      "postgresql",
    );
    expect(existing.relationships).toEqual([]);
  }
});
it("does not offer a predicate to multiple cursors in different scopes", async () => {
  const result = await at(
    "SELECT * FROM orders o JOIN users u ON |",
    "postgresql",
    ["public"],
    { multi: true },
  );
  expect(result.relationships).toEqual([]);
});
it("keeps ordinary relation hints without cross-cursor alias insertion", async () => {
  const result = await at("SELECT * FROM ord|", "postgresql", ["public"], {
    multi: true,
  });
  expect(result.catalog).toContain("orders");
  expect(result.catalog).not.toContain("orders AS o");
});
it("checks the selected left table when the reverse lookup reaches the native limit", async () => {
  const hit = await at(
    "SELECT * FROM orders o JOIN users u ON |",
    "postgresql",
    ["public"],
    { incoming: "capped" },
  );
  expect(
    hit.catalog.filter((label) => label === "o.user_id = u.id"),
  ).toHaveLength(1);
  expect(hit.relationships).toHaveLength(2);
});

it("offers direct enum values in declaration order and encodes text literals", async () => {
  const hit = await at(
    "SELECT * FROM shipments s WHERE s.status = |",
    "postgresql",
  );
  expect(hit.catalog).toContain("O'Brien");
  expect(hit.enumReads).toEqual([
    relationId("shop", "public", "shipments") + ".status",
  ]);
  expect(hit.accept("O'Brien")).toContain("s.status = E'O''Brien'");
  for (const label of ["NULL", "true", "123", "雪"])
    expect(hit.accept(label)).toContain("E'" + label + "'");
  expect(hit.accept("(empty)")).toContain("E''");
  expect(hit.accept("a\\b")).toContain("E'a\\\\b'");
  expect(hit.accept("line\\nbreak")).toContain("E'line\\nbreak'");
  expect(hit.catalog.indexOf("waiting")).toBeLessThan(
    hit.catalog.indexOf("O'Brien"),
  );
  expect(hit.catalog).toContain("note");
  expect(
    (
      await at(
        "SELECT * FROM sales.shipments s WHERE status <> o|",
        "postgresql",
      )
    ).accept("other"),
  ).toContain("E'other'");
  expect(
    (await at("SELECT * FROM shipments WHERE note != |", "postgresql")).catalog,
  ).not.toContain("waiting");
});
it("skips enum reads in ambiguous or unsupported contexts", async () => {
  for (const sql of [
    "SELECT * FROM shipments s, shipments t WHERE status = |",
    "SELECT * FROM shipments WHERE status = 'w|'",
    "SELECT * FROM shipments WHERE unknown = |",
  ])
    expect((await at(sql, "postgresql")).enumReads).toEqual([]);
  expect(
    (await at("SELECT * FROM shipments WHERE status = |", "redshift"))
      .enumReads,
  ).toEqual([]);
  expect(
    (await at("SELECT * FROM events WHERE kind = |", "clickhouse")).enumReads,
  ).toEqual([]);
});
