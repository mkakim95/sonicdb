import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";

export interface SqlRange {
  from: number;
  to: number;
  sql: string;
}

/** Split only at SQL terminators outside quoted text and comments. */
function statementRanges(doc: string, engine: Engine) {
  const statements: { from: number; to: number }[] = [];
  let start = -1;
  let i = 0;
  let depth = 0;
  let topTokens: string[] = [];
  while (i < doc.length) {
    const char = doc[i]!;
    const next = doc[i + 1];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (
      (char === "-" && next === "-") ||
      (engine === "clickhouse" &&
        ((char === "/" && next === "/") ||
          (char === "#" && (next === " " || next === "!"))))
    ) {
      i += 2;
      while (i < doc.length && doc[i] !== "\n" && doc[i] !== "\r") i++;
      continue;
    }
    if (char === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < doc.length && depth) {
        if (doc[i] === "/" && doc[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (doc[i] === "*" && doc[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    if (char === ";" && start < 0) {
      i++;
      continue;
    }
    if (start < 0) start = i;
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      if (engine === "clickhouse" && depth === 0) topTokens.push("<quoted>");
      const backslashEscapes =
        engine === "clickhouse" ||
        (char === "'" &&
          (engine === "redshift" ||
            (/[eE]/.test(doc[i - 1] ?? "") &&
              (i < 2 || !/[A-Za-z0-9_$]/.test(doc[i - 2]!)))));
      i++;
      while (i < doc.length) {
        if (backslashEscapes && doc[i] === "\\" && i + 1 < doc.length) {
          i += 2;
        } else if (doc[i] === quote) {
          if (doc[i + 1] === quote) i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      continue;
    }
    if (char === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(doc.slice(i))?.[0];
      if (tag) {
        const end = doc.indexOf(tag, i + tag.length);
        i = end < 0 ? doc.length : end + tag.length;
        continue;
      }
    }
    if (engine === "clickhouse" && /[A-Za-z_\u0080-\uFFFF]/.test(char)) {
      const wordStart = i++;
      while (i < doc.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(doc[i]!)) i++;
      if (depth === 0) {
        const previous = topTokens[topTokens.length - 2];
        const rawFormat =
          topTokens.length >= 4 &&
          topTokens[0] === "INSERT" &&
          topTokens[1] === "INTO" &&
          topTokens[topTokens.length - 1] === "FORMAT" &&
          previous !== "INTO" &&
          previous !== "." &&
          !topTokens
            .slice(2, -1)
            .some((token) => token === "SELECT" || token === "VALUES");
        if (rawFormat) {
          i = doc.length;
          break;
        }
        topTokens.push(doc.slice(wordStart, i).toUpperCase());
      }
      continue;
    }
    if (char === ";" && depth === 0) {
      statements.push({ from: start, to: i + 1 });
      start = -1;
      topTokens = [];
    }
    if (engine === "clickhouse" && depth === 0 && char !== ";")
      topTokens.push(char);
    if (char === "(") depth++;
    if (char === ")") depth = Math.max(0, depth - 1);
    i++;
  }
  if (start >= 0) statements.push({ from: start, to: doc.length });
  return statements;
}

export function splitSqlStatements(
  sql: string,
  engine: Engine = "postgresql",
): string[] {
  return statementRanges(sql, engine).map(({ from, to }) =>
    sql.slice(from, to),
  );
}

export function statementAt(
  state: EditorState,
  engine: Engine = "postgresql",
  ignoreSelection = false,
): SqlRange {
  const { from, to, head } = state.selection.main;
  if (from !== to && !ignoreSelection)
    return { from, to, sql: state.sliceDoc(from, to) };

  const doc = state.doc.toString();
  const statements = statementRanges(doc, engine);
  const chosen =
    statements.find((span) => span.from <= head && head <= span.to) ??
    [...statements].reverse().find((span) => span.to < head);
  return chosen
    ? { ...chosen, sql: doc.slice(chosen.from, chosen.to) }
    : { from: head, to: head, sql: "" };
}
