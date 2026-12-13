import {
  snippet,
  closeCompletion,
  hasNextSnippetField,
} from "@codemirror/autocomplete";
import type { Command } from "@codemirror/view";
import type { Engine } from "../connections/types";
import {
  lexicalContextAtState,
  analyzeCompletionAt,
} from "./completionDocument";
const templates = new Map([
  ["sel", "SELECT ${1:*} FROM ${2:table_name}${0}"],
  [
    "ins",
    "INSERT INTO ${1:table_name} (${2:column_name}) VALUES (${3::value})${0}",
  ],
  [
    "upd",
    "UPDATE ${1:table_name} SET ${2:column_name} = ${3::value} WHERE ${4:id} = ${5::id}${0}",
  ],
  [
    "cte",
    "WITH ${1:source} AS (\n\t${2:SELECT 1}\n)\nSELECT * FROM ${1:source}${0}",
  ],
]);
export function templateFor(key: string, engine: Engine, readOnly: boolean) {
  if (readOnly && (key === "ins" || key === "upd")) return null;
  if (engine === "clickhouse" && key === "upd") return null;
  return templates.get(key) ?? null;
}

export function expandTemplate(engine: Engine, readOnly: boolean): Command {
  return (view) => {
    const { state } = view;
    const { head, empty } = state.selection.main;
    if (
      !empty ||
      state.selection.ranges.length !== 1 ||
      head < 3 ||
      hasNextSnippetField(state)
    )
      return false;
    const from = head - 3;
    const body = templateFor(state.sliceDoc(from, head), engine, readOnly);
    if (
      !body ||
      lexicalContextAtState(state, from, engine) ||
      /^[\p{L}\p{M}\p{N}_$.]/u.test(state.sliceDoc(head, head + 2))
    )
      return false;
    const { context } = analyzeCompletionAt(state, head, engine);
    if (context.partial || state.sliceDoc(context.statementFrom, from).trim())
      return false;
    closeCompletion(view);
    snippet(body)(view, null, from, head);
    return true;
  };
}
