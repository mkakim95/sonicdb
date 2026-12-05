import type { ChangeDesc, EditorState, Text } from "@codemirror/state";
import type { Engine } from "../connections/types";
import { dialectFor } from "../editor/sqlDialects";
import type { ParameterizedSql } from "./sqlParameters";
import { statementAt } from "./statement";
export interface ExecutionOrigin {
  document: Text;
  sql: string;
  parameters?: ParameterizedSql;
  from: number;
  explain?: boolean;
  engine?: Engine;
}
export const EXPLAIN_PREFIX = "EXPLAIN ";
export interface ErrorRange {
  from: number;
  to: number;
}
export interface EditorError extends ErrorRange {
  message: string;
}
export function captureExecution(
  state: EditorState,
  engine?: Engine,
  ignoreSelection = false,
): ExecutionOrigin {
  const { from, sql } = statementAt(state, engine, ignoreSelection);
  return {
    document: state.doc,
    from,
    sql,
    engine,
  };
}
export function positionInEditor(
  origin: ExecutionOrigin | undefined,
  document: Text,
  position: number | null,
): ErrorRange | null {
  if (
    !origin ||
    origin.document !== document ||
    position === null ||
    !Number.isSafeInteger(position) ||
    position < 1
  )
    return null;
  const sql = origin.parameters?.sql ?? origin.sql;
  let index = 1 + (origin.explain ? EXPLAIN_PREFIX.length : 0);
  if (position < index) return null;
  let offset = 0;
  let length = 0;
  for (const char of sql) {
    if (index === position) {
      length = char.length;
      break;
    }
    index++;
    offset += char.length;
  }
  if (index !== position) return null;
  return sourceRange(origin, offset, length);
}

function sourceRange(origin: ExecutionOrigin, offset: number, length: number) {
  let adjustment = 0;
  for (const parameter of origin.parameters?.replacements ?? []) {
    const start = parameter.from + adjustment;
    if (offset < start) break;
    if (offset < start + parameter.length)
      return {
        from: origin.from + parameter.from,
        to: origin.from + parameter.to,
      };
    adjustment += parameter.length - (parameter.to - parameter.from);
  }
  const inSource = offset - adjustment;
  const from = origin.from + inSource;
  if (!length) return { from, to: from };
  const token = sqlToken(origin, inSource);
  return token
    ? { from: origin.from + token.from, to: origin.from + token.to }
    : tokenRange(origin.document, from, from + length);
}

function parseExecution(origin: ExecutionOrigin) {
  return dialectFor(origin.engine ?? "postgresql").language.parser.parse(
    origin.sql,
  );
}
const syntaxTrees = new WeakMap<
  ExecutionOrigin,
  ReturnType<typeof parseExecution>
>();

function sqlToken(origin: ExecutionOrigin, offset: number): ErrorRange | null {
  let tree = syntaxTrees.get(origin);
  if (!tree) {
    tree = parseExecution(origin);
    syntaxTrees.set(origin, tree);
  }
  const token = tree.resolveInner(offset, 1);
  if (
    token.from > offset ||
    token.to <= offset ||
    token.firstChild ||
    token.type.isError
  )
    return null;
  if (token.name === "Punctuation" && origin.sql[offset] === ":") {
    // The SQL grammar parses each colon of PostgreSQL's cast operator separately.
    const left = origin.sql[offset - 1] === ":" ? offset - 1 : offset;
    if (origin.sql.startsWith("::", left)) return { from: left, to: left + 2 };
  }
  return token.name === "Script" ? null : token;
}

function tokenRange(doc: Text, from: number, to: number): ErrorRange {
  if (from === to) return { from, to };
  const line = doc.lineAt(from);
  // Quoted names, string literals, and Unicode identifiers can all be tokens.
  const tokens =
    /"(?:""|\\.|[^"\\])*"|'(?:''|\\.|[^'\\])*'|`(?:``|\\.|[^`\\])*`|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[\p{L}\p{M}\p{N}_$]+|::|[-+*/<>=~!@#%^&|?]+|\S/gu;
  for (const m of line.text.matchAll(tokens)) {
    const start = line.from + m.index;
    if (start > from) break;
    const end = start + m[0].length;
    if (from < end) return { from: start, to: end };
  }
  return { from, to };
}

/** Keep a range through edits beside it and discard it when its token changes. */
export function mapErrorRange<T extends ErrorRange>(
  range: T,
  changes: ChangeDesc,
  before: Text,
  after: Text,
): T | null {
  if (changes.empty) return range;
  let touched = false;
  let touchesBoundary = false;
  changes.iterChangedRanges((from, to) => {
    if (
      (from < range.to && to > range.from) ||
      (range.from === range.to && from === range.from)
    )
      touched = true;
    if (to === range.from || from === range.to) touchesBoundary = true;
  });
  if (touched) return null;
  const from = changes.mapPos(range.from, 1);
  const to = changes.mapPos(range.to, -1);
  if (touchesBoundary) {
    const originalToken = tokenRange(before, range.from, range.to);
    if (originalToken.from === range.from && originalToken.to === range.to) {
      const mappedToken = tokenRange(after, from, to);
      if (mappedToken.from !== from || mappedToken.to !== to) return null;
    }
  }
  return { ...range, from, to };
}
