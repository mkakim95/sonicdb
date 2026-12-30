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

export function sqlRelationName(
  sql: string,
  engine: SessionSnapshot["engine"],
) {
  return relationName(withoutLiteralText(sql, engine));
}
function relationName(visible: string) {
  const found = relation.exec(visible)?.[1];
  const parts = found?.match(identifierPart);
  const last = parts?.[parts.length - 1];
  return last
    ?.replace(/^['"`]|['"`]$/g, "")
    .replace(/""/g, '"')
    .replace(/``/g, "`");
}

function shortName(
  sql: string,
  ordinal: number,
  engine: SessionSnapshot["engine"],
): string {
  const visible = withoutLiteralText(sql, engine);
  const name = relationName(visible);
  if (name) return name;
  const excerpt = visible.replace(/\s+/g, " ").trim().replace(/;$/, "");
  if (!excerpt) return `Result ${ordinal}`;
  return excerpt.length <= 24 ? excerpt : `${excerpt.slice(0, 23)}…`;
}

const clock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
});

interface TabPresentation {
  name: string;
  time: string;
  rows: string;
  duration: string;
  partial: boolean;
  running: boolean;
  cleared: boolean;
  title: string;
}

const presentations = new WeakMap<
  ResultTab,
  {
    baseName: string;
    engine: SessionSnapshot["engine"];
    ordinal: number;
    startedAt: number;
    multipleSets: boolean;
    setIndex: number;
    rowCount: number;
    elapsedMs: number;
    view: TabPresentation;
  }
>();

export function resultTabPresentation(tab: ResultTab): TabPresentation {
  const { outcome, setIndex, sql, ordinal, startedAt } = tab;
  const engine = outcome.session.engine;
  const multipleSets = outcome.result.sets.length > 1;
  const rowCount = outcome.result.sets[setIndex]?.rowCount ?? 0;
  const { elapsedMs } = outcome;
  const running = outcome.status === "running";
  const partial =
    (!running && outcome.status !== "completed") ||
    !!outcome.result.limitReason;
  const cleared = outcome.result.status === "evicted";
  const previous = presentations.get(tab);
  const sameName =
    previous &&
    previous.view.title === sql &&
    previous.engine === engine &&
    previous.ordinal === ordinal;
  if (
    sameName &&
    previous.startedAt === startedAt &&
    previous.multipleSets === multipleSets &&
    previous.setIndex === setIndex &&
    previous.rowCount === rowCount &&
    previous.elapsedMs === elapsedMs &&
    previous.view.partial === partial &&
    previous.view.running === running &&
    previous.view.cleared === cleared
  )
    return previous.view;
  const baseName = sameName
    ? previous.baseName
    : shortName(sql, ordinal, engine);
  const view = {
    name: multipleSets ? `${baseName} #${setIndex + 1}` : baseName,
    time:
      previous?.startedAt === startedAt
        ? previous.view.time
        : clock.format(startedAt),
    rows:
      previous?.rowCount === rowCount
        ? previous.view.rows
        : formatRows(rowCount),
    duration:
      previous?.elapsedMs === elapsedMs
        ? previous.view.duration
        : `${formatCount(elapsedMs)} ms`,
    partial,
    running,
    cleared,
    title: sql,
  };
  presentations.set(tab, {
    baseName,
    engine,
    ordinal,
    startedAt,
    multipleSets,
    setIndex,
    rowCount,
    elapsedMs,
    view,
  });
  return view;
}
