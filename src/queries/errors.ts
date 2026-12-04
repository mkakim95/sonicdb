import type { EditorState, Text } from "@codemirror/state";
import type { Engine } from "../connections/types";
import type { ParameterizedSql } from "./sqlParameters";
import { statementAt } from "./statement";
export interface ExecutionOrigin {
  document: Text;
  sql: string;
  parameters?: ParameterizedSql;
  from: number;
}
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
  let index = 1;
  let offset = 0;
  for (const char of sql) {
    if (index === position) return sourceRange(origin, offset, char.length);
    index++;
    offset += char.length;
  }
  return index === position ? sourceRange(origin, offset, 0) : null;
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
  const from = origin.from + offset - adjustment;
  return { from, to: from + length };
}
