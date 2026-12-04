import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { EditorError } from "../queries/errors";
export const queryError = StateEffect.define<EditorError | null>();
export const queryErrorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) value = Decoration.none;
    for (const effect of transaction.effects) {
      if (!effect.is(queryError)) continue;
      const range = effect.value;
      value =
        range && range.to <= transaction.newDoc.length
          ? Decoration.set([
              range.from === range.to
                ? Decoration.line({
                    class: "cm-query-error-line",
                    attributes: { title: range.message },
                  }).range(transaction.newDoc.lineAt(range.from).from)
                : Decoration.mark({
                    class: "cm-query-error",
                    attributes: { title: range.message },
                  }).range(range.from, range.to),
            ])
          : Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
