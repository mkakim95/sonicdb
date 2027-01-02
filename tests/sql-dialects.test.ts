import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import {
  CompletionContext,
  insertCompletionText,
  type Completion,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { redo, undo } from "@codemirror/commands";
import { MySQL, PostgreSQL } from "@codemirror/lang-sql";
import {
  createSqlState,
  sqlLanguage,
  sqlLanguageFor,
} from "../src/editor/config";
import { dialectFor, localCompletionSource } from "../src/editor/sqlDialects";
import type { Engine } from "../src/connections/types";
import type {
  CompletionConfig,
  CompletionLoader,
} from "../src/metadata/useConsoleMetadata";

type Source = (
  context: CompletionContext,
) => CompletionResult | null | Promise<CompletionResult | null>;

/** `|` marks the cursor; it is not part of the SQL. */
function stateAt(sql: string, language: Extension) {
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  return { state: EditorState.create({ doc, extensions: language }), pos };
}

async function complete(
  sql: string,
  engine: Engine,
  options: { loader?: CompletionLoader | null; explicit?: boolean } = {},
) {
  const { state, pos } = stateAt(
    sql,
    sqlLanguageFor(engine, options.loader ?? null),
  );
  const context = new CompletionContext(state, pos, options.explicit ?? true);
  const sources = state.languageDataAt<Source>("autocomplete", pos);
  const results = (
    await Promise.all(sources.map((source) => source(context)))
  ).filter((result): result is CompletionResult => !!result);
  const options_ = results.flatMap((result) =>
    result.options.map((option) => ({ option, from: result.from })),
  );
  return {
    state,
    pos,
    results,
    labels: options_.map(({ option }) => option.label),
    find(label: string) {
      return options_.find(({ option }) => option.label === label);
    },
  };
}

/** The document after accepting `label` the way the popup would. */
function accept(
  state: EditorState,
  pos: number,
  found: { option: Completion; from: number } | undefined,
) {
  expect(found).toBeDefined();
  const { option, from } = found!;
  const text = typeof option.apply === "string" ? option.apply : option.label;
  expect(typeof option.apply === "function").toBe(false);
  return state
    .update(insertCompletionText(state, text, from, pos))
    .state.doc.toString();
}

function countingLoader() {
  const loader = Object.assign(
    async (): Promise<CompletionConfig | null> => {
      loader.calls++;
      return null;
    },
    { calls: 0 },
  );
  return loader;
}

describe("dialectFor", () => {
  it("keeps PostgreSQL's dialect and defines ClickHouse's own", () => {
    expect(dialectFor("postgresql")).toBe(PostgreSQL);
    const clickhouse = dialectFor("clickhouse");
    expect(clickhouse).not.toBe(PostgreSQL);
    expect(clickhouse).not.toBe(MySQL);
    expect(clickhouse.spec.identifierQuotes).toContain("`");
    expect(clickhouse.spec.identifierQuotes).toContain('"');
    expect(clickhouse.spec.backslashEscapes).toBe(true);
    expect(clickhouse.spec.doubleQuotedStrings ?? false).toBe(false);
  });
});

describe("sqlLanguageFor", () => {
  it("chooses the language by engine even with no catalog to read", () => {
    const postgres = sqlLanguageFor("postgresql", null);
    const clickhouse = sqlLanguageFor("clickhouse", null);
    expect(clickhouse).not.toBe(postgres);
    expect(sqlLanguageFor("clickhouse", null)).toBe(clickhouse);
  });

  it("builds one extension per engine and loader, never shared between engines", () => {
    const loader = countingLoader();
    const postgres = sqlLanguageFor("postgresql", loader);
    const clickhouse = sqlLanguageFor("clickhouse", loader);
    expect(clickhouse).not.toBe(postgres);
    expect(sqlLanguageFor("postgresql", loader)).toBe(postgres);
    expect(sqlLanguageFor("clickhouse", loader)).toBe(clickhouse);
    expect(loader.calls).toBe(0);
  });
});

describe("local keywords, types and functions", () => {
  it("does not offer SQL words inside a ClickHouse // comment", async () => {
    const loader = countingLoader();
    const result = await complete(
      "SELECT 1 // comment FROM ord|",
      "clickhouse",
      {
        loader,
      },
    );
    expect(result.labels).toEqual([]);
    expect(loader.calls).toBe(0);
  });

  it("offers PostgreSQL's own words without a connection", async () => {
    for (const [typed, expected] of [
      ["SELECT 1 retur|", "returning"],
      ["INSERT INTO t VALUES (1) on|", "on conflict"],
      ["INSERT INTO t VALUES (1) ON confl|", "conflict"],
      ["WHERE name ilik|", "ilike"],
      ["SELECT '{}'::json|", "jsonb"],
      ["SELECT NULL::uui|", "uuid"],
      ["SELECT cou|", "count"],
      ["SELECT su|", "sum"],
      ["SELECT coal|", "coalesce"],
      ["SELECT date_t|", "date_trunc"],
      ["SELECT no|", "now"],
      ["SELECT jsonb_b|", "jsonb_build_object"],
      ["SELECT string_a|", "string_agg"],
    ] as const) {
      const { labels } = await complete(typed, "postgresql");
      expect(labels, typed).toContain(expected);
    }
  });

  it("offers ClickHouse's own words, keywords and exact-case types and functions", async () => {
    const { labels } = await complete("SELECT |", "clickhouse");
    for (const word of [
      "prewhere",
      "final",
      "array join",
      "limit by",
      "settings",
      "format",
      "sample",
      "qualify",
      "UInt64",
      "String",
      "DateTime64",
      "Nullable",
      "LowCardinality",
      "Array",
      "Tuple",
      "Map",
      "count",
      "sum",
      "countIf",
      "sumIf",
      "uniqExact",
      "argMax",
      "toDateTime",
      "toStartOfInterval",
      "JSONExtractString",
    ])
      expect(labels, word).toContain(word);
  });

  it("does not mix one engine's words into the other's", async () => {
    const clickhouse = (await complete("SELECT |", "clickhouse")).labels;
    for (const word of [
      "returning",
      "on conflict",
      "jsonb",
      "date_trunc",
      "jsonb_build_object",
      "string_agg",
    ])
      expect(clickhouse, word).not.toContain(word);
    const postgres = (await complete("SELECT |", "postgresql")).labels;
    for (const word of [
      "prewhere",
      "array join",
      "UInt64",
      "LowCardinality",
      "uniqExact",
      "countIf",
      "JSONExtractString",
    ])
      expect(postgres, word).not.toContain(word);
  });

  it("marks functions as functions and lists each word once", async () => {
    const { labels, find } = await complete("SELECT |", "postgresql");
    expect(find("count")?.option.type).toBe("function");
    expect(find("jsonb")?.option.type).toBe("type");
    expect(find("returning")?.option.type).toBe("keyword");
    expect(labels.filter((label) => label === "count")).toHaveLength(1);
    const clickhouse = await complete("SELECT |", "clickhouse");
    expect(clickhouse.find("tuple")?.option.type).toBe("function");
    expect(clickhouse.find("Tuple")?.option.type).toBe("type");
  });

  it("offers a keyword phrase whole from its first word", async () => {
    const { state, pos, find } = await complete(
      "SELECT * FROM t arr|",
      "clickhouse",
    );
    expect(accept(state, pos, find("array join"))).toBe(
      "SELECT * FROM t array join",
    );
  });

  it("offers no local words after a qualifier's dot", async () => {
    expect((await complete("SELECT o.|", "postgresql")).labels).toEqual([]);
    expect((await complete("SELECT o.su|", "clickhouse")).labels).toEqual([]);
  });

  it("inserts the function's exact name and nothing more", async () => {
    const clickhouse = await complete("SELECT uniqE|", "clickhouse");
    expect(
      accept(clickhouse.state, clickhouse.pos, clickhouse.find("uniqExact")),
    ).toBe("SELECT uniqExact");
    const lower = await complete("SELECT jsonextracts|", "clickhouse");
    expect(
      accept(lower.state, lower.pos, lower.find("JSONExtractString")),
    ).toBe("SELECT JSONExtractString");
    const postgres = await complete("SELECT jsonb_b|", "postgresql");
    expect(
      accept(postgres.state, postgres.pos, postgres.find("jsonb_build_object")),
    ).toBe("SELECT jsonb_build_object");
    const types = await complete("CAST(x AS uint6|", "clickhouse");
    expect(accept(types.state, types.pos, types.find("UInt64"))).toBe(
      "CAST(x AS UInt64",
    );
  });
});

describe("no SQL hints inside comments and literals", () => {
  it("checks the cursor when CodeMirror has not parsed a long script yet", async () => {
    const prefix = "SELECT 1;\n".repeat(1_000);
    const inside = await complete(`${prefix}SELECT 'FROM ord|`, "postgresql");
    expect(inside.results).toEqual([]);
    const outside = await complete(`${prefix}SELECT ret|`, "postgresql");
    expect(outside.labels).toContain("returning");
  });

  const silent: [Engine, string][] = [
    ["postgresql", "SELECT 'FROM ord|"],
    ["postgresql", "SELECT 'a;b', 'FROM ord|'"],
    ["postgresql", "SELECT 1 -- FROM ord|"],
    ["postgresql", "SELECT /* FROM ord| */ 1"],
    ["postgresql", "SELECT /* unfinished FROM ord|"],
    ["postgresql", "SELECT $$ FROM ord|"],
    ["postgresql", "SELECT $fn$ it's FROM ord|$fn$"],
    ["postgresql", "SELECT E'it\\'s FROM ord|"],
    ["clickhouse", "SELECT 'it\\'s FROM ord|"],
    ["clickhouse", "SELECT 1 -- FROM ord|"],
    ["clickhouse", "SELECT 1 --FROM ord|"],
    ["clickhouse", "SELECT /* FROM ord| */ 1"],
    ["clickhouse", "SELECT 1 # FROM ord|"],
    ["clickhouse", "SELECT 1 #!FROM ord|"],
    ["clickhouse", "SELECT $heredoc$ FROM ord|"],
  ];
  for (const [engine, sql] of silent)
    it(`${engine}: ${sql}`, async () => {
      const loader = countingLoader();
      const { results } = await complete(sql, engine, { loader });
      expect(results).toEqual([]);
      expect(loader.calls).toBe(0);
    });

  it("completes again right after a closed literal or comment", async () => {
    for (const [engine, sql] of [
      ["postgresql", "SELECT 'a' |"],
      ["postgresql", "SELECT /* c */ |"],
      ["postgresql", "SELECT 'it''s' |"],
      ["clickhouse", "SELECT 'it\\'s' |"],
      ["clickhouse", "SELECT '#' |"],
      ["postgresql", "SELECT 1 -- c\n|"],
      ["clickhouse", "SELECT 1 # it's\nSELECT |"],
    ] as [Engine, string][]) {
      const { labels } = await complete(sql, engine);
      expect(labels, sql).toContain("from");
    }
  });

  it("asks the catalog inside an unfinished quoted identifier", async () => {
    for (const [engine, sql] of [
      ["postgresql", 'SELECT * FROM "Ord|'],
      ["clickhouse", "SELECT * FROM `Ord|"],
      ["clickhouse", 'SELECT * FROM "Ord|'],
    ] as [Engine, string][]) {
      const loader = countingLoader();
      await complete(sql, engine, { loader });
      expect(loader.calls, sql).toBe(1);
    }
  });
});

describe("switching the dialect", () => {
  it("keeps the text, selection and undo history, and records no edit", () => {
    let state = createSqlState("SELECT 1");
    state = state.update({
      changes: { from: 8, insert: " FROM orders" },
      selection: { anchor: 9, head: 13 },
      userEvent: "input.type",
    }).state;
    const reconfigured = state.update({
      effects: sqlLanguage.reconfigure(sqlLanguageFor("clickhouse", null)),
    });
    expect(reconfigured.docChanged).toBe(false);
    state = reconfigured.state;
    expect(sqlLanguage.get(state)).toBe(sqlLanguageFor("clickhouse", null));
    expect(state.doc.toString()).toBe("SELECT 1 FROM orders");
    expect(state.selection.main).toMatchObject({ anchor: 9, head: 13 });

    let current = state;
    const dispatch = (tr: { state: EditorState }) => (current = tr.state);
    expect(undo({ state: current, dispatch })).toBe(true);
    expect(current.doc.toString()).toBe("SELECT 1");
    expect(undo({ state: current, dispatch })).toBe(false);
    expect(redo({ state: current, dispatch })).toBe(true);
    expect(current.doc.toString()).toBe("SELECT 1 FROM orders");
    expect(sqlLanguage.get(current)).toBe(sqlLanguageFor("clickhouse", null));
  });
});

it("offers Redshift storage clauses, SUPER types and JSON functions", async () => {
  const redshift = dialectFor("redshift");
  expect(redshift).not.toBe(PostgreSQL);
  expect(redshift.spec.identifierQuotes).toBe(PostgreSQL.spec.identifierQuotes);
  const result = await complete("SELECT |", "redshift");
  expect(result.find("diststyle")?.option.type).toBe("keyword");
  expect(result.find("super")?.option.type).toBe("type");
  expect(result.find("json_parse")?.option.type).toBe("function");
});

describe.each(["postgresql", "redshift", "clickhouse"] as const)(
  "local word ranking in %s",
  (engine) => {
    const state = EditorState.create({
      doc: "s",
      extensions: [sqlLanguageFor(engine, null)],
    });
    const result = localCompletionSource(engine)(
      new CompletionContext(state, 1, true),
    ) as CompletionResult;
    /**
     * The first word CodeMirror lists for a typed prefix. It sorts by boost,
     * takes the length off a word matched in another case, and breaks a tie
     * by label.
     */
    const first = (typed: string) => {
      const folded = typed !== typed.toLowerCase();
      const score = ({ label, boost = 0 }: Completion) =>
        boost - (folded ? label.length : 0);
      return result.options
        .filter(({ label }) => label.startsWith(typed.toLowerCase()))
        .sort((a, b) => score(b) - score(a) || a.label.localeCompare(b.label))
        .at(0)?.label;
    };

    it.each([
      ["sel", "select"],
      ["ins", "insert"],
      ["upd", "update"],
      ["del", "delete"],
      ["fr", "from"],
      ["wh", "where"],
      ["jo", "join"],
      ["gr", "group"],
      ["ord", "order"],
      ["ha", "having"],
      ["li", "limit"],
      ["val", "values"],
      ["offs", "offset"],
      ["trun", "truncate"],
      ["expl", "explain"],
    ])("offers %s as %s in either case", (typed, keyword) => {
      expect(first(typed)).toBe(keyword);
      expect(first(typed.toUpperCase())).toBe(keyword);
    });

    it("stays behind schema objects and ahead of their aliased forms", () => {
      for (const { label, boost = 0 } of result.options) {
        expect(boost, label).toBeLessThanOrEqual(-1);
        expect(boost, label).toBeGreaterThan(-5);
      }
    });
  },
);

describe("window and catalog words", () => {
  const offered = (engine: Engine) => {
    const state = EditorState.create({
      doc: "s",
      extensions: [sqlLanguageFor(engine, null)],
    });
    const result = localCompletionSource(engine)(
      new CompletionContext(state, 1, true),
    ) as CompletionResult;
    return result.options.map(({ label }) => label);
  };
  const shared = [
    ..."over partition rows unbounded preceding following nulls".split(" "),
    "database",
  ];

  it("completes them in Redshift without the syntax it lacks", () => {
    const words = offered("redshift");
    expect(words).toEqual(
      expect.arrayContaining([...shared, "ilike", "merge", "show", "use"]),
    );
    // Its frames are ROWS only, and it has no WINDOW clause and no indexes.
    for (const word of ["range", "window", "index"])
      expect(words).not.toContain(word);
  });

  it("completes them in ClickHouse with RANGE, WINDOW and INDEX", () => {
    expect(offered("clickhouse")).toEqual(
      expect.arrayContaining([...shared, "range", "window", "index"]),
    );
  });
});
