import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";

export interface SqlRange {
  from: number;
  to: number;
  sql: string;
}

interface JsonObjectArguments {
  depth: number;
  bracketDepth: number;
  hasSeparator: boolean;
  keyCanEnd: boolean;
}

const identifierStart = /[A-Za-z_\u0080-\uFFFF]/;
const identifierPart = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const expectsOperand =
  /^(?:AND|CASE|ELSE|FROM|IN|INFIX NOT|IS|IS NOT|NOT|OR|THEN|WHEN)$/;
const infixOperator = /^(?:BETWEEN|ESCAPE|ILIKE|LIKE|SIMILAR)$/;

/** Split only at SQL terminators outside quoted text and comments. */
function statementRanges(
  doc: string,
  engine: Engine,
  parameter?: (from: number, to: number, name: string) => void,
) {
  const statements: { from: number; to: number }[] = [];
  let start = -1;
  let i = 0;
  let depth = 0;
  let topTokens: string[] = [];
  let nativePositional = false;
  let headerWords: string[] = [];
  let createsRoutine = false;
  let inAtomicBody = false;
  const brackets: number[] = [];
  const postgresParameters = parameter && engine === "postgresql";
  const jsonObjects: JsonObjectArguments[] = [];
  let token = "";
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
    const previousToken = token;
    token = char;
    const jsonObject = jsonObjects[jsonObjects.length - 1];
    const json =
      jsonObject?.depth === depth && jsonObject.bracketDepth === brackets.length
        ? jsonObject
        : undefined;
    const readingJsonKey = json && !json.hasSeparator;
    const postgres = engine === "postgresql";
    const readHeader =
      (postgres || (parameter && engine === "redshift")) &&
      depth === 0 &&
      headerWords.length < 4;
    if (
      (postgresParameters ||
        readHeader ||
        (postgres && createsRoutine && depth === 0)) &&
      identifierStart.test(char)
    ) {
      const wordStart = i++;
      while (i < doc.length && identifierPart.test(doc[i]!)) i++;
      const word = doc.slice(wordStart, i).toUpperCase();
      token = previousToken === "." ? ".identifier" : word;
      if (word === "NOT" && previousToken === "IS") token = "IS NOT";
      if (
        word === "JSON" &&
        (previousToken === "IS" || previousToken === "IS NOT")
      )
        token = "IS JSON";
      if (word === "TIME" && previousToken === "AT") token = "AT TIME";
      if (readHeader) {
        headerWords.push(word);
        const [first, second, third, fourth] = headerWords;
        const kind = second === "OR" && third === "REPLACE" ? fourth : second;
        createsRoutine =
          first === "CREATE" && (kind === "FUNCTION" || kind === "PROCEDURE");
        nativePositional = first === "PREPARE" || createsRoutine;
      }
      if (postgres && createsRoutine && depth === 0) {
        if (!inAtomicBody && token === "ATOMIC" && previousToken === "BEGIN") {
          inAtomicBody = true;
          token = "<atomic body start>";
        } else if (
          inAtomicBody &&
          token === "END" &&
          (previousToken === ";" || previousToken === "<atomic body start>")
        ) {
          // A CASE or column alias can also contain END inside a body statement.
          inAtomicBody = false;
        }
      }
      if (readingJsonKey) {
        if (token === "NOT" && json.keyCanEnd) token = "INFIX NOT";
        if (token === "VALUE" && previousToken !== "IS JSON" && json.keyCanEnd)
          json.hasSeparator = true;
        else
          json.keyCanEnd =
            !expectsOperand.test(token) &&
            !(
              (json.keyCanEnd || previousToken === "INFIX NOT") &&
              infixOperator.test(token)
            ) &&
            !(token === "TO" && previousToken === "SIMILAR") &&
            !(token === "ZONE" && previousToken === "AT TIME") &&
            !(
              (token === "SYMMETRIC" || token === "ASYMMETRIC") &&
              previousToken === "BETWEEN"
            );
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      if (readingJsonKey) json.keyCanEnd = true;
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
    if (parameter && engine === "clickhouse" && char === "{") {
      const prefix = /^\{\s*[A-Za-z_][A-Za-z0-9_]*\s*:/.exec(doc.slice(i))?.[0];
      if (prefix) {
        i += prefix.length;
        continue;
      }
    }
    const previous = doc[i - 1] ?? "";
    if (char === "$" && !identifierPart.test(previous)) {
      const tag =
        /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(
          doc.slice(i),
        )?.[0];
      if (tag) {
        const end = doc.indexOf(tag, i + tag.length);
        i = end < 0 ? doc.length : end + tag.length;
        if (readingJsonKey) json.keyCanEnd = true;
        continue;
      }
    }
    // JSON_OBJECT and JSON_OBJECTAGG accept either VALUE or a single colon
    // between expressions. Only the constructor's own argument level counts.
    if (
      readingJsonKey &&
      json.keyCanEnd &&
      char === ":" &&
      previous !== ":" &&
      next !== ":"
    ) {
      json.hasSeparator = true;
      i++;
      continue;
    }
    if (
      parameter &&
      ((char === ":" &&
        previous !== ":" &&
        !identifierPart.test(previous) &&
        (engine === "clickhouse" || brackets[brackets.length - 1] !== depth)) ||
        (char === "$" && !nativePositional && !identifierPart.test(previous)))
    ) {
      const name = (
        char === ":" ? /^:[A-Za-z_][A-Za-z0-9_]*/ : /^\$[1-9][0-9]*/
      ).exec(doc.slice(i))?.[0];
      if (name && !identifierPart.test(doc[i + name.length] ?? "")) {
        parameter(i, i + name.length, name);
        if (readingJsonKey) json.keyCanEnd = true;
        i += name.length;
        if (engine === "clickhouse" && depth === 0)
          topTokens.push("<parameter>");
        continue;
      }
    }
    if (engine === "clickhouse" && identifierStart.test(char)) {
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
    if (char === ";" && depth === 0 && !inAtomicBody) {
      statements.push({ from: start, to: i + 1 });
      start = -1;
      topTokens = [];
      headerWords = [];
      nativePositional = false;
      createsRoutine = false;
      brackets.length = 0;
      jsonObjects.length = 0;
    }
    if (json && char === ",") {
      json.hasSeparator = false;
      json.keyCanEnd = false;
    } else if (readingJsonKey) {
      json.keyCanEnd =
        char === "[" ||
        (char === "(" && previousToken !== "OPERATOR") ||
        /[0-9]/.test(char);
    }
    if (engine === "clickhouse" && depth === 0 && char !== ";")
      topTokens.push(char);
    // A bare colon at subscript depth is the PostgreSQL slice operator.
    // Parentheses allow an unambiguous named value in a subscript.
    if (parameter && char === "[") brackets.push(depth);
    if (parameter && char === "]") brackets.pop();
    if (char === "(") {
      depth++;
      if (
        postgresParameters &&
        (previousToken === "JSON_OBJECT" || previousToken === "JSON_OBJECTAGG")
      )
        jsonObjects.push({
          depth,
          bracketDepth: brackets.length,
          hasSeparator: false,
          keyCanEnd: false,
        });
    }
    if (char === ")") {
      if (jsonObject?.depth === depth) jsonObjects.pop();
      depth = Math.max(0, depth - 1);
    }
    i++;
  }
  if (start >= 0) statements.push({ from: start, to: doc.length });
  return statements;
}

export function scanSqlParameters(
  sql: string,
  engine: Engine,
  visit: (from: number, to: number, name: string) => void,
) {
  statementRanges(sql, engine, visit);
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
    statements.find((span) => span.from <= head && head < span.to) ??
    [...statements].reverse().find((span) => span.to <= head);
  return chosen
    ? { ...chosen, sql: doc.slice(chosen.from, chosen.to) }
    : { from: head, to: head, sql: "" };
}
