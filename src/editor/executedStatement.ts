import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

export const executedStatement = StateEffect.define<{
  from: number;
  to: number;
}>();
export const executedStatementField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged || transaction.selection)
      value = Decoration.none;
    for (const effect of transaction.effects) {
      if (!effect.is(executedStatement)) continue;
      const { from, to } = effect.value;
      value =
        from < to && to <= transaction.newDoc.length
          ? Decoration.set([
              Decoration.mark({ class: "cm-query-executed" }).range(from, to),
            ])
          : Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
