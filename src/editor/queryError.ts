import { RangeSet, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  hoverTooltip,
  lineNumberMarkers,
} from "@codemirror/view";
import { mapErrorRange, type EditorError } from "../queries/errors";

export const queryError = StateEffect.define<EditorError | null>();

class QueryErrorMarker extends GutterMarker {
  constructor(
    readonly number: number,
    readonly message: string,
  ) {
    super();
  }
  eq(other: QueryErrorMarker) {
    return this.number === other.number && this.message === other.message;
  }
  toDOM() {
    const marker = document.createElement("span");
    marker.className = "cm-query-error-marker";
    marker.textContent = String(this.number);
    marker.title = this.message;
    return marker;
  }
}

export const queryErrorField = StateField.define<EditorError | null>({
  create: () => null,
  update(value, transaction) {
    if (value && transaction.docChanged)
      value = mapErrorRange(
        value,
        transaction.changes,
        transaction.startState.doc,
        transaction.newDoc,
      );
    for (const effect of transaction.effects) {
      if (effect.is(queryError)) value = effect.value;
    }
    return value && value.to <= transaction.newDoc.length ? value : null;
  },
  provide: (field) => [
    EditorView.decorations.compute(["doc", field], (state) => {
      const error = state.field(field);
      if (!error) return Decoration.none;
      const { from, to } = error;
      return Decoration.set([
        from === to
          ? Decoration.line({ class: "cm-query-error-line" }).range(
              state.doc.lineAt(from).from,
            )
          : Decoration.mark({ class: "cm-query-error" }).range(from, to),
      ]);
    }),
    lineNumberMarkers.compute(["doc", field], (state) => {
      const error = state.field(field);
      if (!error) return RangeSet.empty;
      const line = state.doc.lineAt(error.from);
      return RangeSet.of(
        new QueryErrorMarker(line.number, error.message).range(line.from),
      );
    }),
    hoverTooltip(
      (view, pos, side) => {
        const error = view.state.field(field);
        if (!error) return null;
        const { from, to, message } = error;
        const empty = from === to;
        const line = view.state.doc.lineAt(from);
        if (
          empty
            ? pos < line.from || pos > line.to
            : pos < from ||
              pos > to ||
              (pos === from && side < 0) ||
              (pos === to && side > 0)
        )
          return null;
        return {
          pos: empty ? line.from : from,
          end: empty ? line.to : to,
          above: true,
          create() {
            const dom = document.createElement("div");
            dom.className = "cm-query-error-tooltip";
            dom.textContent = message;
            return { dom };
          },
        };
      },
      {
        hideOn: (transaction) =>
          transaction.docChanged ||
          transaction.effects.some((effect) => effect.is(queryError)),
      },
    ),
  ],
});
