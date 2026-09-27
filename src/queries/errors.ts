import type { EditorState, Text } from "@codemirror/state";
import type { Engine } from "../connections/types";
import { statementAt } from "./statement";
export interface ExecutionOrigin {
  document: Text;
  sql: string;
  from: number;
}
export interface ErrorRange {
  from: number;
  to: number;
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
  let index = 1,
    offset = 0;
  for (const char of origin.sql) {
    if (index === position)
      return {
        from: origin.from + offset,
        to: origin.from + offset + char.length,
      };
    index++;
    offset += char.length;
  }
  return index === position
    ? { from: origin.from + offset, to: origin.from + offset }
    : null;
}
