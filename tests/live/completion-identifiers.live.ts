import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  insertCompletionText,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sqlLanguageFor } from "../../src/editor/config";
import type { Engine } from "../../src/connections/types";
import { CompletionCatalog } from "../../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../../src/metadata/tree";
import type { MetadataNode } from "../../src/metadata/types";

/**
 * The SQL completion inserts, run on real servers. Names come from each
 * server's own catalog (information_schema, system.columns) — the backend's
 * metadata reads are proven against the same servers by the Rust live suite —
 * and each accepted statement is executed by the server's own client, which
 * must return the value stored in exactly that column.
 */
const pgContainer = process.env.SONICDB_TEST_PG_CONTAINER;
const chContainer = process.env.SONICDB_TEST_CH_CONTAINER;
if (!pgContainer || !chContainer)
  throw new Error("Run through scripts/test-completion-live.sh.");

const pg = (sql: string) =>
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      pgContainer,
      "psql",
      "-U",
      "sonicdb",
      "-d",
      "sonicdb",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
    ],
    { input: sql, encoding: "utf8" },
  ).trim();
const ch = (sql: string) =>
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      chContainer,
      "clickhouse-client",
      "--user",
      "sonicdb",
      "--password",
      "sonicdb-test-only",
      "--multiquery",
    ],
    { input: sql, encoding: "utf8" },
  ).trim();

/** Column name → the value stored in it, distinct for every column. */
const PG_COLUMNS: [string, string][] = [
  ["id", "int", "1"],
  ["Order Total", "numeric", "12.75"],
  ["UserID", "int", "42"],
  ["a.b", "text", "dotted"],
  ['we"ird', "text", "quoted"],
  ["select", "int", "7"],
  ["current_schema", "text", "from_column"],
  ["заказ", "text", "кириллица"],
].map(([name, type, value]) => [name, `${type}|${value}`]);
const CH_COLUMNS: [string, string][] = [
  ["UserID", "UInt64|42"],
  ["Order Total", "Decimal(18, 2)|12.75"],
  ["a.b", "String|dotted"],
  ["we`ird", "String|quoted"],
  ["select", "UInt8|7"],
];
const pgIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const chIdent = (name: string) =>
  "`" + name.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";

beforeAll(() => {
  pg(`
    CREATE SCHEMA sales;
    CREATE TABLE sales."Order Items" (${PG_COLUMNS.map(([name, spec]) => `${pgIdent(name)} ${spec.split("|")[0]}`).join(", ")});
    INSERT INTO sales."Order Items" VALUES (${PG_COLUMNS.map(([, spec]) => `'${spec.split("|")[1]}'`).join(", ")});
  `);
  ch(`
    CREATE DATABASE analytics;
    CREATE TABLE analytics.Events (${CH_COLUMNS.map(([name, spec]) => `${chIdent(name)} ${spec.split("|")[0]}`).join(", ")}) ENGINE = Memory;
    INSERT INTO analytics.Events VALUES (${CH_COLUMNS.map(([, spec]) => `'${spec.split("|")[1]}'`).join(", ")});
  `);
});

const node = (kind: MetadataNode["kind"], name: string) => ({
  id: name,
  kind,
  name,
  detail: "",
  expandable: kind !== "column",
});

/** The completion catalog over what each server itself lists. */
function catalogFor(engine: Engine) {
  const listings: Record<string, MetadataNode[]> = {};
  if (engine === "postgresql") {
    const tables = pg(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'sales' ORDER BY 1",
    ).split("\n");
    const cols = pg(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'sales' AND table_name = 'Order Items' ORDER BY ordinal_position",
    ).split("\n");
    listings[databaseId("sonicdb")] = [
      node("namespace", "public"),
      node("namespace", "sales"),
    ];
    listings[namespaceId("sonicdb", "sales")] = tables.map((t) =>
      node("table", t),
    );
    listings[relationId("sonicdb", "sales", "Order Items")] = cols.map((c) =>
      node("column", c),
    );
  } else {
    const tables = ch(
      "SELECT name FROM system.tables WHERE database = 'analytics' ORDER BY name FORMAT TSVRaw",
    ).split("\n");
    const cols = ch(
      "SELECT name FROM system.columns WHERE database = 'analytics' AND table = 'Events' ORDER BY position FORMAT TSVRaw",
    ).split("\n");
    listings[""] = [node("database", "default"), node("database", "analytics")];
    listings[databaseId("analytics")] = tables.map((t) => node("table", t));
    listings[relationId(null, "analytics", "Events")] = cols.map((c) =>
      node("column", c),
    );
  }
  const api = {
    async searchPath() {
      return ["public"];
    },
    async children(_profile: string, parent: string | null) {
      return {
        nodes: listings[parent ?? ""] ?? [],
        truncated: false,
        source: "server" as const,
        loadedAtMs: 0,
        warning: null,
      };
    },
  };
  return new CompletionCatalog(api).config(
    { id: "live", engine, targetKey: "live" },
    engine === "postgresql" ? "sonicdb" : "default",
    null,
  );
}

/** Complete at `|`, accept `name`, and return the resulting SQL. */
async function completed(sql: string, engine: Engine, name: string) {
  const config = catalogFor(engine);
  const pos = sql.indexOf("|");
  const doc = sql.slice(0, pos) + sql.slice(pos + 1);
  const state = EditorState.create({
    doc,
    extensions: sqlLanguageFor(engine, async () => config),
  });
  const [, source] = state.languageDataAt<
    (context: CompletionContext) => Promise<CompletionResult | null>
  >("autocomplete", pos);
  const result = await source(new CompletionContext(state, pos, true));
  const option = result?.options.find((o) => o.label === name);
  expect(option, `${name} offered at ${sql}`).toBeDefined();
  const text =
    typeof option!.apply === "string" ? option!.apply : option!.label;
  return state
    .update(insertCompletionText(state, text, result!.from, result!.to ?? pos))
    .state.doc.toString();
}

describe("PostgreSQL runs what completion inserts", () => {
  for (const [name, spec] of PG_COLUMNS)
    it(`column ${name}`, async () => {
      const value = spec.split("|")[1];
      const plain = await completed(
        'SELECT o.| FROM sales."Order Items" o',
        "postgresql",
        name,
      );
      expect(pg(`${plain};`)).toBe(value);
      const started = await completed(
        `SELECT o."${name.slice(0, 1).replace(/"/g, '""')}| FROM sales."Order Items" o`,
        "postgresql",
        name,
      );
      expect(pg(`${started};`)).toBe(value);
    });

  it("a table name with a space", async () => {
    const sql = await completed(
      "SELECT count(*) FROM sales.Ord|",
      "postgresql",
      "Order Items",
    );
    expect(sql).toBe('SELECT count(*) FROM sales."Order Items"');
    expect(pg(`${sql};`)).toBe("1");
  });

  it("unqualified current_schema means the column, not the server expression", async () => {
    const sql = await completed(
      'SELECT cur| FROM sales."Order Items"',
      "postgresql",
      "current_schema",
    );
    expect(sql).toBe('SELECT "current_schema" FROM sales."Order Items"');
    expect(pg(`${sql};`)).toBe("from_column");
  });
});

describe("ClickHouse runs what completion inserts", () => {
  for (const [name, spec] of CH_COLUMNS)
    it(`column ${name}`, async () => {
      const value = spec.split("|")[1];
      const plain = await completed(
        "SELECT E.| FROM analytics.Events AS E",
        "clickhouse",
        name,
      );
      expect(ch(`${plain} FORMAT TSVRaw`)).toBe(value);
      const started = await completed(
        "SELECT E.`" + name.slice(0, 1) + "| FROM analytics.Events AS E",
        "clickhouse",
        name,
      );
      expect(ch(`${started} FORMAT TSVRaw`)).toBe(value);
    });

  it("a table in another database, by its qualifier", async () => {
    const sql = await completed(
      "SELECT count() FROM analytics.Ev|",
      "clickhouse",
      "Events",
    );
    expect(sql).toBe("SELECT count() FROM analytics.Events");
    expect(ch(`${sql} FORMAT TSVRaw`)).toBe("1");
  });
});
