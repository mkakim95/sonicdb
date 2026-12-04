import { EditorState } from "@codemirror/state";
import { highlightTree, classHighlighter } from "@lezer/highlight";
import { describe, expect, it } from "vitest";
import { dialectFor } from "../src/editor/sqlDialects";
import { builtinCallMarks } from "../src/editor/builtinCallHighlight";

describe("SQL call and type highlighting", () => {
  it.each([
    ["postgresql", "count", "integer"],
    ["clickhouse", "uniqExact", "UInt64"],
    ["redshift", "json_parse", "super"],
  ] as const)(
    "marks calls and types in %s without recoloring strings, comments or column names",
    (engine, fn, type) => {
      const sql = `SELECT ${fn}(x), CAST(x AS ${type}), '${fn}(x)', ${fn} FROM t -- ${fn}(x)`;
      const dialect = dialectFor(engine);
      const state = EditorState.create({
        doc: sql,
        extensions: [dialect.language],
      });
      const calls: string[] = [];
      builtinCallMarks(state, engine, [{ from: 0, to: sql.length }]).between(
        0,
        sql.length,
        (from, to) => {
          calls.push(sql.slice(from, to));
        },
      );
      expect(calls).toEqual([fn]);
      const types: string[] = [];
      highlightTree(
        dialect.language.parser.parse(sql),
        classHighlighter,
        (from, to, classes) => {
          if (classes.includes("tok-typeName")) types.push(sql.slice(from, to));
        },
      );
      expect(types).toEqual([type]);
    },
  );
});
