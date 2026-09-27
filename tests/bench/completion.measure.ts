import { it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname } from "node:path";
import { EditorState } from "@codemirror/state";
import {
  CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { sqlLanguageFor } from "../../src/editor/config";
import { CompletionCatalog } from "../../src/metadata/completionCatalog";
import { databaseId, namespaceId, relationId } from "../../src/metadata/tree";

/**
 * Completion latency on representative SQL: local words, the catalog source
 * on a warm cache, and on a cold one whose server answers at once — so the
 * cold figures are this code's own cost, and a real server's listing time
 * (see 2026-09-14-m2-metadata.md) adds to them per read.
 */
const SCHEMAS = 5;
const TABLES = 300;
const COLUMNS = 30;

const listings = new Map<string | null, unknown[]>();
const node = (kind: string, name: string, detail = "") => ({
  id: name,
  kind,
  name,
  detail,
  expandable: kind !== "column",
});
listings.set(
  databaseId("shop"),
  Array.from({ length: SCHEMAS }, (_, s) =>
    node("namespace", s ? `schema_${s}` : "public"),
  ),
);
for (let s = 0; s < SCHEMAS; s++) {
  const schema = s ? `schema_${s}` : "public";
  listings.set(
    namespaceId("shop", schema),
    Array.from({ length: TABLES }, (_, t) => node("table", `table_${t}`)),
  );
  for (let t = 0; t < TABLES; t++)
    listings.set(
      relationId("shop", schema, `table_${t}`),
      Array.from({ length: COLUMNS }, (_, c) =>
        node("column", `column_${c}`, "int4"),
      ),
    );
}
let reads = 0;
const api = {
  async searchPath() {
    return ["public"];
  },
  async children(_profile: string, parent: string | null) {
    reads++;
    return {
      nodes: (listings.get(parent) ?? []) as never,
      truncated: false,
      source: "server" as const,
      loadedAtMs: 0,
      warning: null,
    };
  },
};
const profile = { id: "p", engine: "postgresql" as const, targetKey: "r" };

const statement = `WITH recent AS (
  SELECT o.*, c.column_3 AS customer FROM table_1 o JOIN table_2 c ON c.column_0 = o.column_1
  WHERE o.column_5 > now() - interval '7 days'
)
SELECT r.column_2, t3.column_4, count(*) AS n
FROM recent r
JOIN table_3 t3 ON t3.column_0 = r.column_0
LEFT JOIN table_4 t4 ON t4.column_1 = t3.column_1
WHERE r.column_7 IN (SELECT column_0 FROM table_5 WHERE column_2 = 'it''s; FROM x')
GROUP BY 1, 2
ORDER BY n DESC`;
const filler =
  "SELECT o.column_1, u.column_2, 'text; FROM x y' FROM table_7 o JOIN table_8 u ON o.column_0 = u.column_0 -- note\n;\n";
const documents = {
  statement: (active: string) => active,
  "script-200KB": (active: string) =>
    filler.repeat(900) + active + ";\n" + filler.repeat(900),
  "script-1MB": (active: string) =>
    filler.repeat(4500) + active + ";\n" + filler.repeat(4500),
};
const scenarios: Record<string, string> = {
  "local keywords (`WHERE co|`)": statement.replace(
    "WHERE r.column_7",
    "WHERE co| AND r.column_7",
  ),
  "alias columns (`t3.|`)": statement.replace(
    "SELECT r.column_2, t3.column_4",
    "SELECT r.column_2, t3.|, t3.column_4",
  ),
  "unqualified, 3 relations + CTE (`SELECT |`)": statement.replace(
    "SELECT r.column_2,",
    "SELECT |, r.column_2,",
  ),
  "CTE with alias.* (`r.|`)": statement.replace(
    "SELECT r.column_2,",
    "SELECT r.|, r.column_2,",
  ),
  "relations after FROM (`JOIN |`)": statement.replace(
    "LEFT JOIN table_4",
    "LEFT JOIN | table_4",
  ),
};

type Source = (
  context: CompletionContext,
) => CompletionResult | null | Promise<CompletionResult | null>;

function percentile(sorted: number[], p: number) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

it("measures completion", async () => {
  const rows: Record<string, unknown>[] = [];
  for (const [documentName, build] of Object.entries(documents))
    for (const [scenario, text] of Object.entries(scenarios)) {
      const pos = text.indexOf("|");
      const active = text.slice(0, pos) + text.slice(pos + 1);
      const doc = build(active);
      const at = doc.indexOf(active) + pos;
      const runs = documentName === "script-1MB" ? 60 : 200;
      for (const cache of ["warm", "cold"] as const) {
        const catalog = new CompletionCatalog(api);
        let config = catalog.config(profile, "shop", null);
        const state = () =>
          EditorState.create({
            doc,
            extensions: sqlLanguageFor("postgresql", async () => config),
          });
        let current = state();
        const [local, remote] = current.languageDataAt<Source>(
          "autocomplete",
          at,
        );
        const source = scenario.startsWith("local") ? local : remote;
        // One untimed attempt: fills the warm cache, warms the JIT for both.
        await source(new CompletionContext(current, at, true));
        const times: number[] = [];
        let readsPerAttempt = 0;
        for (let i = 0; i < runs; i++) {
          if (cache === "cold") {
            config = new CompletionCatalog(api).config(profile, "shop", null);
            current = state();
          }
          const [l, r] = current.languageDataAt<Source>("autocomplete", at);
          const run = scenario.startsWith("local") ? l : r;
          const before = reads;
          const started = performance.now();
          const result = await run(new CompletionContext(current, at, true));
          times.push(performance.now() - started);
          readsPerAttempt = reads - before;
          if (!result?.options.length)
            throw new Error(`${scenario} offered nothing`);
        }
        times.sort((a, b) => a - b);
        rows.push({
          document: documentName,
          documentChars: doc.length,
          scenario,
          cache: scenario.startsWith("local") ? "none" : cache,
          runs,
          catalogReadsPerAttempt: readsPerAttempt,
          p50Ms: +percentile(times, 0.5).toFixed(2),
          p95Ms: +percentile(times, 0.95).toFixed(2),
          maxMs: +times[times.length - 1].toFixed(2),
        });
        if (scenario.startsWith("local")) break;
      }
    }
  const report = {
    measuredAt: new Date().toISOString(),
    environment: {
      cpu: cpus()[0]?.model,
      cores: cpus().length,
      memoryGiB: Math.round(totalmem() / 2 ** 30),
      os: `${platform()} ${release()}`,
      node: process.version,
      runner: "vitest (node), not the WebKit view",
    },
    catalog: {
      schemas: SCHEMAS,
      tablesPerSchema: TABLES,
      columnsPerTable: COLUMNS,
      searchPath: ["public"],
    },
    rows,
  };
  const out =
    process.env.NIMBLEDB_COMPLETION_REPORT ?? "artifacts/completion-bench.json";
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.table(
    rows.map(
      ({
        document,
        scenario,
        cache,
        catalogReadsPerAttempt,
        p50Ms,
        p95Ms,
        maxMs,
      }) => ({
        document,
        scenario,
        cache,
        reads: catalogReadsPerAttempt,
        p50Ms,
        p95Ms,
        maxMs,
      }),
    ),
  );
});
