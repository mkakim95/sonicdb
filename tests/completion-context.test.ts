import { describe, expect, it } from "vitest";
import {
  analyzeCompletion,
  bindingFor,
  MAX_QUERY_BLOCKS,
  MAX_STATEMENT_LENGTH,
} from "../src/editor/completionContext";
import type { Engine } from "../src/connections/types";

/** `|` marks the cursor; it is not part of the SQL. */
function at(sql: string, engine: Engine = "postgresql") {
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  const analysis = analyzeCompletion(doc, pos, engine);
  return { ...analysis, doc, pos };
}
const names = (sql: string, engine: Engine = "postgresql") =>
  at(sql, engine).scope.bindings.map((binding) => binding.name);
const bound = (sql: string, qualifier: string[], engine?: Engine) =>
  bindingFor(at(sql, engine).scope, qualifier)?.parts ?? null;

describe("clause and mode", () => {
  it("completes an alias's columns when its FROM follows the cursor", () => {
    const { context, scope, pos } = at("SELECT o.| FROM orders o");
    expect(context).toMatchObject({
      mode: "expression",
      qualifier: ["o"],
      prefix: "",
      replaceFrom: pos,
      replaceTo: pos,
      partial: false,
    });
    expect(scope.bindings).toMatchObject([
      { name: "o", parts: ["orders"], kind: "relation", aliased: true },
    ]);
  });

  it("names relations after FROM, JOIN, a FROM comma and a schema", () => {
    const from = at("SELECT * FROM ord|");
    expect(from.context).toMatchObject({
      mode: "relation",
      qualifier: [],
      prefix: "ord",
      replaceFrom: from.doc.indexOf("ord"),
    });
    expect(at("SELECT * FROM orders o JOIN |").context.mode).toBe("relation");
    expect(at("SELECT * FROM orders o LEFT JOIN u|").context.mode).toBe(
      "relation",
    );
    expect(at("SELECT * FROM orders o, |").context.mode).toBe("relation");
    expect(at("SELECT * FROM sales.ord|").context).toMatchObject({
      mode: "relation",
      qualifier: ["sales"],
      prefix: "ord",
    });
  });

  it("offers no catalog names where an alias is being written", () => {
    expect(at("SELECT * FROM orders |").context.mode).toBe("none");
    expect(at("SELECT * FROM orders AS |").context.mode).toBe("none");
    expect(at("SELECT id AS |").context.mode).toBe("none");
  });

  it("completes expressions after JOIN ON and in every expression clause", () => {
    const joined = at("SELECT * FROM orders o JOIN users u ON u.|");
    expect(joined.context).toMatchObject({
      mode: "expression",
      qualifier: ["u"],
    });
    expect(joined.scope.bindings.map(({ name }) => name)).toEqual(["o", "u"]);
    for (const sql of [
      "SELECT | FROM orders",
      "SELECT a, | FROM orders",
      "SELECT * FROM orders WHERE |",
      "SELECT * FROM orders WHERE a = 1 AND |",
      "SELECT * FROM orders GROUP BY |",
      "SELECT * FROM orders ORDER BY a, |",
      "SELECT count(*) FROM orders HAVING |",
      "SELECT * FROM orders WHERE lower(|",
      "INSERT INTO t SELECT * FROM orders RETURNING |",
    ])
      expect(at(sql).context.mode, sql).toBe("expression");
  });

  it("tells DML target columns from their expressions", () => {
    const update = at("UPDATE orders SET |");
    expect(update.context.mode).toBe("targetColumn");
    expect(update.scope.target?.parts).toEqual(["orders"]);
    expect(at("UPDATE orders SET a = 1, |").context.mode).toBe("targetColumn");
    expect(at("UPDATE orders SET a = |").context.mode).toBe("expression");
    expect(at("UPDATE orders o SET a = 1 WHERE o.|").context).toMatchObject({
      mode: "expression",
      qualifier: ["o"],
    });
    const insert = at("INSERT INTO orders (|");
    expect(insert.context.mode).toBe("targetColumn");
    expect(insert.scope.target).toMatchObject({
      parts: ["orders"],
      kind: "relation",
    });
    expect(
      at("INSERT INTO sales.orders (id, |) VALUES (1, 2)").scope.target?.parts,
    ).toEqual(["sales", "orders"]);
    expect(at("INSERT INTO orders (id) VALUES (|").context.mode).toBe("none");
    const remove = at("DELETE FROM orders WHERE |");
    expect(remove.context.mode).toBe("expression");
    expect(remove.scope.bindings.map(({ parts }) => parts)).toEqual([
      ["orders"],
    ]);
    expect(at("UPDATE |").context.mode).toBe("relation");
    expect(at("INSERT INTO |").context.mode).toBe("relation");
  });

  it("recognises type positions", () => {
    expect(at("SELECT x::|").context.mode).toBe("type");
    expect(at("SELECT CAST(x AS |)").context.mode).toBe("type");
  });
});

describe("identifiers and qualifiers", () => {
  it("decodes quoted aliases and folds PostgreSQL's unquoted ones", () => {
    expect(bound('SELECT "O".| FROM orders AS "O"', ["O"])).toEqual(["orders"]);
    expect(at("SELECT O.| FROM orders o").context.qualifier).toEqual(["o"]);
    expect(bound("SELECT O.| FROM orders o", ["o"])).toEqual(["orders"]);
    expect(bound('SELECT o.| FROM orders AS "O"', ["o"])).toBeNull();
  });

  it("keeps ClickHouse names exactly as written", () => {
    const sql = "SELECT E.| FROM analytics.Events AS E";
    expect(at(sql, "clickhouse").context.qualifier).toEqual(["E"]);
    expect(bound(sql, ["E"], "clickhouse")).toEqual(["analytics", "Events"]);
    expect(
      bound("SELECT e.| FROM Events AS E", ["e"], "clickhouse"),
    ).toBeNull();
  });

  it("reads quotes, dots and backslashes inside a quoted name as one name", () => {
    expect(at('SELECT * FROM "we""ird".|').context.qualifier).toEqual([
      'we"ird',
    ]);
    expect(
      at("SELECT * FROM `we\\`ird`.|", "clickhouse").context.qualifier,
    ).toEqual(["we`ird"]);
    expect(at('SELECT "a.b".| FROM t AS "a.b"').context.qualifier).toEqual([
      "a.b",
    ]);
    expect(bound('SELECT "a.b".| FROM t AS "a.b"', ["a.b"])).toEqual(["t"]);
  });

  it("replaces only the token under the cursor", () => {
    const middle = at("SELECT * FROM ord|ers WHERE 1 = 1");
    expect(middle.context).toMatchObject({
      prefix: "ord",
      replaceFrom: middle.doc.indexOf("orders"),
      replaceTo: middle.doc.indexOf("orders") + "orders".length,
    });
    const qualified = at("SELECT o.to|tal FROM orders o");
    expect(qualified.context).toMatchObject({
      qualifier: ["o"],
      prefix: "to",
      replaceFrom: qualified.doc.indexOf("total"),
      replaceTo: qualified.doc.indexOf("total") + 5,
    });
  });

  it("completes inside an unclosed or closed quoted identifier", () => {
    const open = at('SELECT * FROM "Ord|');
    expect(open.context).toMatchObject({
      mode: "relation",
      quote: '"',
      quoteClosed: false,
      prefix: "Ord",
      replaceFrom: open.doc.indexOf('"') + 1,
      replaceTo: open.pos,
    });
    const closed = at('SELECT * FROM "Ord|ers" o');
    expect(closed.context).toMatchObject({
      quote: '"',
      quoteClosed: true,
      prefix: "Ord",
      replaceTo: closed.doc.indexOf('" o') + 1,
    });
    // The rest of the line after an unclosed quote is still read as SQL.
    const rest = at('SELECT o."Tot| FROM orders o');
    expect(rest.context).toMatchObject({
      mode: "expression",
      qualifier: ["o"],
    });
    expect(rest.scope.bindings.map(({ name }) => name)).toEqual(["o"]);
    // An unclosed quote does not pair with a later quoted name on its line.
    const before = at('SELECT o."Tot| FROM orders AS "o"');
    expect(before.context).toMatchObject({
      mode: "expression",
      qualifier: ["o"],
      quoteClosed: false,
      replaceTo: before.pos,
    });
    expect(before.scope.bindings.map(({ name }) => name)).toEqual(["o"]);
    // A name with a space in it, cursor inside, is still one name.
    expect(at('SELECT o."Order To|tal" FROM orders o').context).toMatchObject({
      prefix: "Order To",
      quoteClosed: true,
    });
    const backtick = at("SELECT * FROM `Ev|", "clickhouse");
    expect(backtick.context).toMatchObject({ quote: "`", prefix: "Ev" });
  });

  it("counts positions in UTF-16 units, as the editor does", () => {
    const emoji = at("SELECT '😀', o.| FROM orders o");
    expect(emoji.context.replaceFrom).toBe(emoji.pos);
    expect(emoji.context.qualifier).toEqual(["o"]);
    expect(
      at('SELECT "naïve😀".| FROM t AS "naïve😀"').context.qualifier,
    ).toEqual(["naïve😀"]);
  });
});

describe("statements, comments and literals", () => {
  it("ignores names inside comments and literals", () => {
    expect(names("SELECT o.| FROM t x -- FROM orders o")).toEqual(["x"]);
    expect(names("SELECT o.| FROM t x /* JOIN orders o */")).toEqual(["x"]);
    expect(names("SELECT '; FROM orders o', o.| FROM t x")).toEqual(["x"]);
    expect(names("SELECT $$ ; FROM orders o $$, o.| FROM t x")).toEqual(["x"]);
    expect(names("SELECT E'\\'; FROM orders o', o.| FROM t x")).toEqual(["x"]);
    expect(
      names("SELECT 'it\\'s; FROM orders o', o.| FROM t x", "clickhouse"),
    ).toEqual(["x"]);
    expect(names("SELECT o.| FROM t x # JOIN orders o", "clickhouse")).toEqual([
      "x",
    ]);
    expect(names("SELECT o.| FROM t x // JOIN orders u", "clickhouse")).toEqual(
      ["x"],
    );
    expect(names('SELECT "a;b", o.| FROM t x')).toEqual(["x"]);
  });

  it("keeps each statement to itself", () => {
    const second = at("SELECT * FROM orders o; SELECT o.| FROM users u");
    expect(second.scope.bindings.map(({ name }) => name)).toEqual(["u"]);
    expect(second.context.statementFrom).toBe(second.doc.indexOf(";") + 1);
    expect(names("SELECT o.| FROM users u; SELECT * FROM orders o")).toEqual([
      "u",
    ]);
    expect(names("SELECT 1;|")).toEqual([]);
  });
});

describe("query blocks and scope", () => {
  it("lets an inner alias hide an outer one", () => {
    expect(
      bound(
        "SELECT o.id FROM orders o WHERE EXISTS (SELECT 1 FROM users o WHERE o.|)",
        ["o"],
      ),
    ).toEqual(["users"]);
  });

  it("sees an outer alias from a PostgreSQL correlated subquery only", () => {
    const sql =
      "SELECT * FROM orders o WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = o.|)";
    expect(bound(sql, ["o"])).toEqual(["orders"]);
    expect(bound(sql, ["o"], "clickhouse")).toBeNull();
  });

  it("keeps UNION branches and sibling subqueries apart", () => {
    expect(names("SELECT a.| FROM x a UNION SELECT 1 FROM y b")).toEqual(["a"]);
    expect(names("SELECT 1 FROM x a UNION ALL SELECT b.| FROM y b")).toEqual([
      "b",
    ]);
    expect(
      bound(
        "SELECT * FROM (SELECT 1 FROM orders o) s JOIN (SELECT o.| FROM users u) t ON true",
        ["o"],
      ),
    ).toBeNull();
    expect(
      bound("SELECT * FROM orders o, (SELECT o.| FROM users u) x", ["o"]),
    ).toBeNull();
  });

  it("names a derived table and a CTE without looking them up as tables", () => {
    const derived = at("SELECT x.| FROM (SELECT id FROM orders) x");
    expect(derived.scope.bindings).toMatchObject([
      { name: "x", kind: "derived" },
    ]);
    const cte = at("WITH recent AS (SELECT 1) SELECT r.| FROM recent r");
    expect(cte.scope.bindings).toMatchObject([
      { name: "r", kind: "cte", parts: ["recent"] },
    ]);
    expect(cte.scope.ctes).toEqual(["recent"]);
  });

  it("records USING columns of a join", () => {
    expect([
      ...at("SELECT | FROM a JOIN b USING (id, kind)").scope.using,
    ]).toEqual(["id", "kind"]);
  });
});

describe("ClickHouse clauses", () => {
  it("does not take FINAL, SAMPLE or PREWHERE for an alias", () => {
    for (const sql of [
      "SELECT * FROM events FINAL WHERE |",
      "SELECT * FROM events PREWHERE |",
      "SELECT * FROM events SAMPLE 0.1 WHERE |",
      "SELECT * FROM events QUALIFY |",
    ]) {
      const { context, scope } = at(sql, "clickhouse");
      expect(context.mode, sql).toBe("expression");
      expect(scope.bindings, sql).toMatchObject([
        { name: "events", aliased: false, parts: ["events"] },
      ]);
    }
  });

  it("does not read ARRAY JOIN as a join of another table", () => {
    const { context, scope } = at(
      "SELECT x FROM t ARRAY JOIN arr AS a WHERE |",
      "clickhouse",
    );
    expect(context.mode).toBe("expression");
    expect(scope.bindings.map(({ name }) => name)).toEqual(["t"]);
    expect(
      at("SELECT x FROM t LEFT ARRAY JOIN |", "clickhouse").context.mode,
    ).toBe("expression");
  });
});

describe("limits", () => {
  it("falls back to local hints for an oversized statement", () => {
    const sql = `SELECT o.| FROM orders o WHERE x IN (${"1, ".repeat(
      MAX_STATEMENT_LENGTH / 3,
    )}1)`;
    const { context, scope } = at(sql);
    expect(context).toMatchObject({ mode: "none", partial: true });
    expect(scope.bindings).toEqual([]);
  });

  it("falls back past the nesting limit rather than guessing", () => {
    const depth = MAX_QUERY_BLOCKS + 1;
    const sql =
      "SELECT * FROM ".repeat(1) +
      "(SELECT * FROM ".repeat(depth) +
      "orders o WHERE o.|" +
      ") x".repeat(depth);
    expect(at(sql).context).toMatchObject({ mode: "none", partial: true });
  });
});

describe("CTEs and derived tables", () => {
  it("binds a CTE by name, and never a scalar WITH alias", () => {
    const cte = at("WITH r AS (SELECT 1) SELECT | FROM r", "clickhouse");
    expect(cte.scope.bindings).toMatchObject([{ name: "r", kind: "cte" }]);
    const scalar = at(
      "WITH 10 AS lim, (SELECT max(id) FROM t) AS m SELECT | FROM events",
      "clickhouse",
    );
    expect(scalar.scope.ctes).toEqual([]);
    expect(scalar.scope.scalars).toEqual(["lim", "m"]);
    expect(scalar.scope.bindings).toMatchObject([
      { name: "events", kind: "relation" },
    ]);
    // PostgreSQL has no scalar WITH; the same text names nothing.
    expect(at("WITH 10 AS lim SELECT | FROM events").scope.scalars).toEqual([]);
  });

  it("sees an outer query's CTE from a subquery", () => {
    const { scope } = at(
      "WITH a AS (SELECT 1 AS x) SELECT * FROM (SELECT s.| FROM a s) t",
    );
    expect(scope.bindings).toMatchObject([{ name: "s", kind: "cte" }]);
  });

  it("lets a CTE body see only the CTEs before it", () => {
    const later = at("WITH a AS (SELECT b.| FROM b), b AS (SELECT 1) SELECT 1");
    expect(later.scope.bindings).toMatchObject([
      { name: "b", kind: "relation" },
    ]);
    const earlier = at(
      "WITH a AS (SELECT 1), b AS (SELECT a.| FROM a) SELECT 1",
    );
    expect(earlier.scope.bindings).toMatchObject([{ name: "a", kind: "cte" }]);
  });

  it("names projected columns from AS, bare references and column lists", () => {
    const { scope } = at(
      "SELECT x.| FROM (SELECT id AS order_id, o.total, lower(name) lname, total * 2, count(*) FROM orders o) x",
    );
    expect(scope.bindings[0].projection?.items).toEqual([
      { name: "order_id" },
      { name: "total" },
      { name: "lname" },
    ]);
    expect(scope.bindings[0].projection?.partial).toBe(true);
    const listed = at(
      "WITH recent(order_id) AS (SELECT id FROM orders) SELECT r.| FROM recent r",
    );
    expect(listed.scope.bindings[0].columnList).toEqual(["order_id"]);
    const aliased = at(
      "SELECT x.| FROM (SELECT id, total FROM orders) AS x(a, b)",
    );
    expect(aliased.scope.bindings[0].columnList).toEqual(["a", "b"]);
  });

  it("keeps a star as the sources it expands to", () => {
    const { scope } = at(
      "WITH r AS (SELECT o.*, 1 AS flag FROM orders o JOIN users u ON true) SELECT r.| FROM r",
    );
    const items = scope.bindings[0].projection!.items;
    expect(items).toHaveLength(2);
    expect("star" in items[0] && items[0].star.map(({ name }) => name)).toEqual(
      ["o"],
    );
    expect(items[1]).toEqual({ name: "flag" });
  });

  it("stops at a recursive CTE's reference to itself and at the depth limit", () => {
    const recursive = at(
      "WITH RECURSIVE t AS (SELECT * FROM t) SELECT t.| FROM t",
    );
    const star = recursive.scope.bindings[0].projection!.items[0];
    expect("star" in star && star.star[0].projection?.partial).toBe(true);
    const deep =
      "SELECT x.| FROM " +
      "(SELECT * FROM ".repeat(MAX_QUERY_BLOCKS + 8) +
      "orders" +
      ") y".repeat(MAX_QUERY_BLOCKS + 8).replace(/ y$/, " x");
    expect(() => at(deep)).not.toThrow();
  });
});

it("identifies actions in the innermost query block", () => {
  expect(
    at("SELECT * FROM orders o JOIN users u ON | JOIN regions r ON true").site,
  ).toMatchObject({
    kind: "join",
    right: { name: "u" },
    left: [{ name: "o" }],
  });
  expect(at("SELECT o.*| FROM orders o").site).toMatchObject({
    kind: "star",
    binding: { name: "o" },
    from: 7,
    to: 10,
  });
  expect(
    at('SELECT "a.b".|* FROM orders "a.b" JOIN u ON true').site,
  ).toMatchObject({ kind: "star", binding: { name: "a.b" } });
  expect(at("SELECT * FROM orders o WHERE o.status = |").site).toMatchObject({
    kind: "value",
    column: "status",
    binding: { name: "o" },
  });
  expect(
    at(
      "SELECT * FROM outer_table o WHERE EXISTS (SELECT * FROM inner_table i WHERE status <> |)",
    ).site,
  ).toMatchObject({ kind: "value", binding: { name: "i" } });
  expect(at("SELECT * FROM orders o JOIN public.us|").site).toMatchObject({
    kind: "alias",
    used: expect.arrayContaining(["o"]),
  });
});
it.each([
  "SELECT *| FROM a,b",
  "SELECT a.*| FROM a NATURAL JOIN b",
  "SELECT a.*| FROM a JOIN b USING(id)",
  "SELECT count(*|) FROM a",
  "SELECT x *| y FROM a",
  "SELECT a./*keep*/*| FROM a",
  "SELECT *| EXCEPT (id) FROM t",
  "SELECT *| REPLACE (1 AS n) FROM t",
  "SELECT *| APPLY(sum) FROM a",
  "SELECT *| FROM a t(x)",
  "SELECT *| FROM (select 1) t",
  "WITH a AS (SELECT 1) SELECT *| FROM a",
  "SELECT *| FROM f()",
  "SELECT * FROM a| AS b",
  "SELECT * FROM a WHERE name = 'x|'",
  "SELECT * FROM a WHERE status = -- |",
  "SELECT * FROM a JOIN b ON true WHERE status = |",
  "SELECT a.*| FROM a JOIN b a ON true",
  "SELECT *| FROM a JOIN (b JOIN c ON true) ON true",
])("rejects unsafe site %s", (sql) => expect(at(sql).site).toBeUndefined());
it.each([
  "SELECT * FROM -- |",
  "SELECT *| FROM a,",
  "SELECT *| FROM a JOIN",
  "SELECT * FROM a WHERE name = |'literal'",
  "SELECT * FROM a JOIN u ON |u.id = a.id",
])("suppresses actions at incomplete or occupied sites %s", (sql) =>
  expect(at(sql).site).toBeUndefined(),
);

it.each([
  "SELECT *| FROM sales.",
  "SELECT *| FROM db.sales.",
  "SELECT *| FROM orders AS",
  "SELECT o.*| FROM orders o JOIN users u ON",
  "SELECT o.*| FROM orders o JOIN users u",
])("rejects incomplete sources for %s", (sql) =>
  expect(at(sql).site).toBeUndefined(),
);
it("does not suggest ON predicates across comma join boundaries", () => {
  expect(at("SELECT * FROM a x, b y JOIN c z ON |").site).toBeUndefined();
});
