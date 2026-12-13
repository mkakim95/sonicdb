import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  insertCompletionText,
  type Completion,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sqlLanguageFor } from "../src/editor/config";
import { identifierSql } from "../src/editor/completionApply";
import type { Engine } from "../src/connections/types";
import { CompletionCatalog } from "../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../src/metadata/tree";
import type { MetadataNode } from "../src/metadata/types";

describe("identifierSql", () => {
  it("quotes a PostgreSQL name only when folding or syntax would change it", () => {
    expect(identifierSql("postgresql", "orders")).toBe("orders");
    expect(identifierSql("postgresql", "order_2$")).toBe("order_2$");
    expect(identifierSql("postgresql", "UserID")).toBe('"UserID"');
    expect(identifierSql("postgresql", "Order Total")).toBe('"Order Total"');
    expect(identifierSql("postgresql", "order-total")).toBe('"order-total"');
    expect(identifierSql("postgresql", "select")).toBe('"select"');
    expect(identifierSql("postgresql", "current_schema")).toBe(
      '"current_schema"',
    );
    expect(identifierSql("postgresql", 'we"ird')).toBe('"we""ird"');
    expect(identifierSql("postgresql", "a.b")).toBe('"a.b"');
    expect(identifierSql("postgresql", "1st")).toBe('"1st"');
  });

  it("keeps a ClickHouse name's case and backtick-quotes the rest", () => {
    expect(identifierSql("clickhouse", "UserID")).toBe("UserID");
    expect(identifierSql("clickhouse", "Order Total")).toBe("`Order Total`");
    expect(identifierSql("clickhouse", "a.b")).toBe("`a.b`");
    expect(identifierSql("clickhouse", "we`ird")).toBe("`we\\`ird`");
    expect(identifierSql("clickhouse", "select")).toBe("`select`");
  });
});

type Columns = Record<string, [name: string, type: string][]>;

const node = (kind: MetadataNode["kind"], name: string, detail = "") => ({
  id: name,
  kind,
  name,
  detail,
  expandable: kind !== "column",
});

/**
 * A server whose catalog holds `namespace/relation` → columns, read through
 * the real completion catalog; `reads` lists the column listings asked for.
 */
function catalog(
  engine: Engine,
  columns: Columns,
  path: string[],
  views: string[] = [],
) {
  const reads: string[] = [];
  const clickhouse = engine === "clickhouse";
  const database = clickhouse ? path[0] : "shop";
  const listings = new Map<string | null, MetadataNode[]>();
  const add = (parent: string | null, item: MetadataNode) =>
    listings.set(parent, [...(listings.get(parent) ?? []), item]);
  const namespaces = new Set<string>();
  for (const [key, list] of Object.entries(columns)) {
    const [namespace, name] = key.split("/");
    if (!namespaces.has(namespace)) {
      namespaces.add(namespace);
      add(
        clickhouse ? null : databaseId(database),
        node(clickhouse ? "database" : "namespace", namespace),
      );
    }
    add(
      clickhouse ? databaseId(namespace) : namespaceId(database, namespace),
      node(views.includes(key) ? "view" : "table", name),
    );
    const parent = relationId(clickhouse ? null : database, namespace, name);
    listings.set(
      parent,
      list.map(([column, type]) => node("column", column, type)),
    );
  }
  const columnParents = new Map(
    Object.keys(columns).map((key) => {
      const [namespace, name] = key.split("/");
      return [relationId(clickhouse ? null : database, namespace, name), key];
    }),
  );
  const api = {
    async searchPath() {
      return path;
    },
    async children(_profile: string, parent: string | null) {
      const key = parent && columnParents.get(parent);
      if (key) reads.push(key);
      return {
        nodes: listings.get(parent) ?? [],
        truncated: false,
        source: "server" as const,
        loadedAtMs: 0,
        warning: null,
      };
    },
  };
  const config = new CompletionCatalog(api).config(
    { id: "p", engine, targetKey: "route" },
    database,
    null,
  );
  return { reads, loader: async () => config };
}

const shop = () =>
  catalog(
    "postgresql",
    {
      "public/orders": [
        ["id", "int4"],
        ["user_id", "int4"],
        ["total", "numeric"],
        ["Order Total", "numeric"],
      ],
      "public/users": [
        ["id", "int4"],
        ["name", "text"],
      ],
      "sales/orders": [
        ["id", "int4"],
        ["region", "text"],
      ],
      "sales/invoices": [["id", "int4"]],
    },
    ["sales", "public"],
  );

const events = () =>
  catalog(
    "clickhouse",
    {
      "analytics/Events": [
        ["UserID", "UInt64"],
        ["Order Total", "Decimal(18, 2)"],
        ["a.b", "String"],
        ["EventTime", "DateTime64(3)"],
      ],
      "analytics/users": [["UserID", "UInt64"]],
    },
    ["analytics"],
  );

/** Complete at `|` with the catalog's source only. */
async function hints(
  sql: string,
  source: ReturnType<typeof catalog>,
  engine: Engine = "postgresql",
  explicit = true,
) {
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  const state = EditorState.create({
    doc,
    extensions: sqlLanguageFor(engine, source.loader),
  });
  const context = new CompletionContext(state, pos, explicit);
  const [, catalogSource] = state.languageDataAt<
    (context: CompletionContext) => Promise<CompletionResult | null>
  >("autocomplete", pos);
  const result = await catalogSource(context);
  const options = result?.options ?? [];
  return {
    result,
    options,
    labels: options.map((option) => option.displayLabel ?? option.label),
    /** The document after accepting the option shown as `shown`. */
    accept(shown: string) {
      const option = options.find(
        (candidate: Completion) =>
          (candidate.displayLabel ?? candidate.label) === shown,
      );
      expect(option, shown).toBeDefined();
      const text =
        typeof option!.apply === "string" ? option!.apply : option!.label;
      return state
        .update(
          insertCompletionText(
            state,
            text,
            result!.from,
            result!.to ?? state.selection.main.head,
          ),
        )
        .state.doc.toString();
    },
  };
}

describe("relations", () => {
  it("resolves an unqualified name by search_path, the first schema winning", async () => {
    const source = shop();
    const { labels } = await hints("SELECT o.| FROM orders o", source);
    expect(labels).toEqual(expect.arrayContaining(["id", "region"]));
    expect(labels).not.toContain("total");
    expect(source.reads).toEqual(["sales/orders"]);
  });

  it("keeps an explicitly qualified relation to its own schema", async () => {
    const source = shop();
    const { labels } = await hints("SELECT p.| FROM public.orders p", source);
    expect(labels).toEqual(expect.arrayContaining(["id", "total"]));
    expect(labels).not.toContain("region");
    expect(source.reads).toEqual(["public/orders"]);
  });

  it("offers only the named schema's relations after its dot", async () => {
    const { labels } = await hints("SELECT * FROM public.|", shop());
    expect(labels.sort()).toEqual([
      "orders",
      "orders AS o",
      "users",
      "users AS u",
    ]);
    const sales = await hints("SELECT * FROM sales.|", shop());
    expect(sales.labels.sort()).toEqual([
      "invoices",
      "invoices AS i",
      "orders",
      "orders AS o",
    ]);
  });

  it("offers each visible relation once, and the schemas", async () => {
    const { options } = await hints("SELECT * FROM |", shop());
    const orders = options.filter((option) => option.label === "orders");
    expect(orders).toHaveLength(1);
    expect(orders[0].detail).toContain("sales");
    expect(options.map((option) => option.label)).toEqual(
      expect.arrayContaining(["invoices", "users", "public", "sales"]),
    );
  });

  it("inserts a relation name quoted when it needs to be", async () => {
    const source = catalog(
      "postgresql",
      { "public/Order Items": [], "public/orders": [] },
      ["public"],
    );
    const { accept } = await hints("SELECT * FROM Ord|", source);
    expect(accept("Order Items")).toBe('SELECT * FROM "Order Items"');
  });

  it("offers nothing in a comment or where an alias is written", async () => {
    expect(
      (await hints("SELECT o.| FROM t x -- FROM orders o", shop())).options,
    ).toEqual([]);
    expect((await hints("SELECT * FROM orders |", shop())).result).toBeNull();
  });
});

describe("columns", () => {
  it("keeps a current_schema column distinct from PostgreSQL's special expression", async () => {
    const { accept } = await hints(
      'SELECT cur| FROM (SELECT 42 AS "current_schema") x',
      shop(),
    );
    expect(accept("current_schema")).toBe(
      'SELECT "current_schema" FROM (SELECT 42 AS "current_schema") x',
    );
  });

  it("replaces an identifier whose quoted name contains FROM after the cursor", async () => {
    const source = catalog(
      "postgresql",
      { "public/orders": [["Order from partner", "text"]] },
      ["public"],
    );
    const { accept } = await hints(
      'SELECT * FROM orders o WHERE o."Order| from partner" = 1',
      source,
    );
    expect(accept("Order from partner")).toBe(
      'SELECT * FROM orders o WHERE o."Order from partner" = 1',
    );
  });

  it("offers qualified variants for a name two sources share, never a bare one", async () => {
    const { options, labels, accept } = await hints(
      "SELECT | FROM public.orders o JOIN users u ON o.user_id = u.id",
      shop(),
    );
    expect(labels).toEqual(
      expect.arrayContaining(["o.id", "u.id", "total", "name", "user_id"]),
    );
    expect(
      options.filter((option) => option.label === "id" && !option.displayLabel),
    ).toEqual([]);
    expect(accept("o.id")).toBe(
      "SELECT o.id FROM public.orders o JOIN users u ON o.user_id = u.id",
    );
    expect(accept("u.id")).toBe(
      "SELECT u.id FROM public.orders o JOIN users u ON o.user_id = u.id",
    );
    expect(options.find((option) => option.label === "name")?.detail).toBe(
      "text · u",
    );
  });

  it("offers a USING column once, bare", async () => {
    const { options } = await hints(
      "SELECT | FROM public.orders o JOIN users u USING (id)",
      shop(),
    );
    expect(
      options.filter((option) => option.label === "id").map((o) => o.apply),
    ).toEqual([undefined]);
  });

  it("qualifies a USING name when another joined table has that column", async () => {
    const { labels, options, accept } = await hints(
      "SELECT | FROM public.orders o JOIN users u USING (id) JOIN sales.invoices t ON true",
      shop(),
    );
    expect(labels).toEqual(expect.arrayContaining(["o.id", "u.id", "t.id"]));
    expect(
      options.find((option) => option.label === "id" && !option.displayLabel),
    ).toBeUndefined();
    expect(accept("t.id")).toBe(
      "SELECT t.id FROM public.orders o JOIN users u USING (id) JOIN sales.invoices t ON true",
    );
  });

  it("offers only the qualified alias's columns, and the name quoted", async () => {
    const source = shop();
    const { labels, accept } = await hints(
      "SELECT o.| FROM public.orders o JOIN users u ON true",
      source,
    );
    expect(labels.sort()).toEqual(["Order Total", "id", "total", "user_id"]);
    expect(source.reads).toEqual(["public/orders"]);
    expect(accept("Order Total")).toBe(
      'SELECT o."Order Total" FROM public.orders o JOIN users u ON true',
    );
  });

  it("finishes a started quote once, whether or not it was closed", async () => {
    const open = await hints('SELECT o."Ord| FROM public.orders o', shop());
    expect(open.accept("Order Total")).toBe(
      'SELECT o."Order Total" FROM public.orders o',
    );
    const closed = await hints('SELECT o."Ord|" FROM public.orders o', shop());
    expect(closed.accept("Order Total")).toBe(
      'SELECT o."Order Total" FROM public.orders o',
    );
  });

  it("replaces the whole token under the cursor, and counts emoji right", async () => {
    const middle = await hints("SELECT o.to|tal FROM public.orders o", shop());
    expect(middle.accept("total")).toBe("SELECT o.total FROM public.orders o");
    const emoji = await hints("SELECT '😀', o.| FROM public.orders o", shop());
    expect(emoji.accept("id")).toBe("SELECT '😀', o.id FROM public.orders o");
  });

  it("offers nothing for an unknown qualifier or a table hidden by its alias", async () => {
    const source = shop();
    expect((await hints("SELECT x.| FROM orders o", source)).options).toEqual(
      [],
    );
    expect(
      (await hints("SELECT orders.| FROM orders o", source)).options,
    ).toEqual([]);
    expect(source.reads).toEqual([]);
  });

  it("resolves schema.table.column for an unaliased reference", async () => {
    const { labels } = await hints(
      "SELECT public.orders.| FROM public.orders",
      shop(),
    );
    expect(labels).toContain("total");
  });

  it("completes DML target columns from the target table only", async () => {
    for (const sql of [
      "UPDATE public.orders SET |",
      "INSERT INTO public.orders (|",
      "DELETE FROM public.orders WHERE |",
    ]) {
      const source = shop();
      const { labels } = await hints(sql, source);
      expect(labels, sql).toEqual(
        expect.arrayContaining(["id", "total", "user_id"]),
      );
      expect(source.reads, sql).toEqual(["public/orders"]);
    }
  });
});

describe("ClickHouse", () => {
  it("keeps names' case and quotes with backticks", async () => {
    const { labels, accept, options } = await hints(
      "SELECT E.| FROM analytics.Events AS E",
      events(),
      "clickhouse",
    );
    expect(labels).toEqual(
      expect.arrayContaining(["UserID", "Order Total", "a.b", "EventTime"]),
    );
    expect(options.find((o) => o.label === "UserID")?.detail).toBe(
      "UInt64 · E",
    );
    expect(accept("UserID")).toBe("SELECT E.UserID FROM analytics.Events AS E");
    expect(accept("Order Total")).toBe(
      "SELECT E.`Order Total` FROM analytics.Events AS E",
    );
    expect(accept("a.b")).toBe("SELECT E.`a.b` FROM analytics.Events AS E");
  });

  it("finishes a started backtick", async () => {
    const { accept } = await hints(
      "SELECT E.`Ord| FROM analytics.Events AS E",
      events(),
      "clickhouse",
    );
    expect(accept("Order Total")).toBe(
      "SELECT E.`Order Total` FROM analytics.Events AS E",
    );
  });

  it("completes PREWHERE from the table, which PREWHERE does not alias", async () => {
    const { labels } = await hints(
      "SELECT * FROM Events PREWHERE |",
      events(),
      "clickhouse",
    );
    expect(labels).toEqual(expect.arrayContaining(["UserID", "EventTime"]));
  });

  it("does not match a qualifier in another case", async () => {
    const source = events();
    expect(
      (await hints("SELECT e.| FROM Events AS E", source, "clickhouse"))
        .options,
    ).toEqual([]);
  });
});
