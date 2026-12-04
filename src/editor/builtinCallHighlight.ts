import { syntaxTree } from "@codemirror/language";
import { Prec, type EditorState, type Range } from "@codemirror/state";
import {
  Decoration,
  ViewPlugin,
  type EditorView,
  type ViewUpdate,
} from "@codemirror/view";
import type { Engine } from "../connections/types";
import { builtinsFor } from "./sqlBuiltins";

const functions = new Map<Engine, ReadonlySet<string>>();
const wordNodes = new Set(["Keyword", "Type", "Identifier", "Builtin"]);
const mark = Decoration.mark({ class: "cm-sql-builtin" });

/**
 * SQL's grammar treats several functions as ordinary identifiers or keywords.
 * Use the call's parentheses to distinguish e.g. LEFT(str, 2) from LEFT JOIN.
 * Only visit parsed nodes in the visible ranges, including folded documents.
 */
export function builtinCallMarks(
  state: EditorState,
  engine: Engine,
  ranges: readonly { from: number; to: number }[],
) {
  const known = functions.get(engine) ?? new Set(builtinsFor(engine).functions);
  functions.set(engine, known);
  const tree = syntaxTree(state);
  const marks: Range<Decoration>[] = [];
  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (!wordNodes.has(node.name) || node.to - node.from > 64) return;
        const word = state.sliceDoc(node.from, node.to);
        if (!known.has(engine === "clickhouse" ? word : word.toLowerCase()))
          return;
        let next = node.node.nextSibling;
        while (next?.name === "LineComment" || next?.name === "BlockComment")
          next = next.nextSibling;
        if (
          next?.name === "Parens" &&
          marks[marks.length - 1]?.from !== node.from
        )
          marks.push(mark.range(node.from, node.to));
      },
    });
  }
  return Decoration.set(marks);
}

export function builtinCallHighlight(engine: Engine) {
  return Prec.highest(
    ViewPlugin.fromClass(
      class {
        decorations;
        constructor(view: EditorView) {
          this.decorations = builtinCallMarks(
            view.state,
            engine,
            view.visibleRanges,
          );
        }
        update(update: ViewUpdate) {
          if (
            update.docChanged ||
            update.viewportChanged ||
            syntaxTree(update.startState) !== syntaxTree(update.state)
          )
            this.decorations = builtinCallMarks(
              update.state,
              engine,
              update.view.visibleRanges,
            );
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
  );
}
