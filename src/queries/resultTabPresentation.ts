import type { ResultTab, SessionSnapshot } from "./sessions";
import { formatCount, formatRows } from "../formatCount";

const identifier = String.raw`(?:"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|[A-Za-z_][\w$]*)`;
const relation = new RegExp(
  String.raw`\b(?:FROM|UPDATE|INTO)\s+(${identifier}(?:\s*\.\s*${identifier})*)`,
  "i",
);
const identifierPart = /"(?:[^"]|"")*"|`(?:[^`]|``)*`|[A-Za-z_][\w$]*/g;

function withoutLiteralText(
  sql: string,
  engine: SessionSnapshot["engine"],
): string {
  let visible = "";
  for (let i = 0; i < sql.length;) {
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i + 2);
      i = end < 0 ? sql.length : end;
    } else if (sql.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      visible += " ";
    } else if (sql[i] === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? sql.length : end + tag.length;
        visible += " ";
      } else visible += sql[i++];
    } else if (sql[i] === '"' || sql[i] === "`") {
      const quote = sql[i]!;
      visible += quote;
      i++;
      while (i < sql.length) {
        visible += sql[i];
        if (sql[i] === quote && sql[i + 1] === quote) {
          visible += sql[i + 1];
          i += 2;
        } else if (sql[i++] === quote) break;
      }
    } else if (sql[i] === "'") {
      const backslashEscapes =
        engine === "clickhouse" ||
        (/[eE]/.test(sql[i - 1] ?? "") &&
          (i < 2 || !/[A-Za-z0-9_$]/.test(sql[i - 2]!)));
      i++;
      while (i < sql.length) {
        if (backslashEscapes && sql[i] === "\\" && i + 1 < sql.length) i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") {
          i++;
          break;
        } else i++;
      }
      visible += " ";
    } else visible += sql[i++];
  }
  return visible;
}

function shortName(
  sql: string,
  ordinal: number,
  engine: SessionSnapshot["engine"],
): string {
  const visible = withoutLiteralText(sql, engine);
  const found = relation.exec(visible)?.[1];
  if (found) {
    const parts = found.match(identifierPart);
    const last = parts?.[parts.length - 1];
    if (last) return last.replace(/^['"`]|['"`]$/g, "").replace(/""/g, '"');
  }
  const excerpt = visible.replace(/\s+/g, " ").trim().replace(/;$/, "");
  if (!excerpt) return `Result ${ordinal}`;
  return excerpt.length <= 24 ? excerpt : `${excerpt.slice(0, 23)}…`;
}

export function resultTabPresentation(tab: ResultTab) {
  const { outcome, setIndex } = tab;
  const name = shortName(tab.sql, tab.ordinal, outcome.session.engine);
  return {
    name: outcome.result.sets.length > 1 ? `${name} #${setIndex + 1}` : name,
    time: new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(tab.startedAt),
    rows: formatRows(outcome.result.sets[setIndex]?.rowCount ?? 0),
    duration: `${formatCount(outcome.elapsedMs)} ms`,
    partial:
      (outcome.status !== "completed" && outcome.status !== "running") ||
      !!outcome.result.limitReason,
    running: outcome.status === "running",
    cleared: outcome.result.status === "evicted",
    title: tab.sql,
  };
}
