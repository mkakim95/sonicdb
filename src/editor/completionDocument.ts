import {
  StateField,
  type EditorState,
  type Text,
  type Transaction,
} from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  analyzeCompletion,
  emptyCompletionAnalysis,
  MAX_STATEMENT_LENGTH,
  scanCompletionTokens,
  type CompletionAnalysis,
} from "./completionContext";

interface LexicalSpan {
  kind: "comment" | "string" | "quoted";
  from: number;
  to: number;
  closed: boolean;
}
interface LastAnalysis {
  text: string;
  pos: number;
  analysis: CompletionAnalysis;
}
interface DocumentIndex {
  separators: number[];
  spans: LexicalSpan[];
  last?: LastAnalysis;
}
type Indexes = Map<Engine, DocumentIndex>;

/** The first separator at or after a position; every separator is neutral SQL. */
function lowerBound(values: readonly number[], pos: number): number {
  let low = 0,
    high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (values[mid] < pos) low = mid + 1;
    else high = mid;
  }
  return low;
}

function scanIndex(
  text: string,
  engine: Engine,
  offset = 0,
  cursor = -1,
): DocumentIndex {
  const separators: number[] = [];
  const spans: LexicalSpan[] = [];
  scanCompletionTokens(
    text,
    0,
    text.length,
    engine,
    cursor,
    (kind, from, to, closed) => {
      if (kind === "punct" && text[from] === ";")
        separators.push(from + offset);
      else if (kind === "comment" || kind === "string" || kind === "quoted")
        spans.push({ kind, from: from + offset, to: to + offset, closed });
    },
  );
  return { separators, spans };
}

function updated(
  index: DocumentIndex,
  transaction: Transaction,
  engine: Engine,
): DocumentIndex {
  let first = transaction.startState.doc.length,
    last = 0;
  transaction.changes.iterChangedRanges((from, to) => {
    first = Math.min(first, from);
    last = Math.max(last, to);
  });
  const before = lowerBound(index.separators, first);
  const from = before ? index.separators[before - 1] + 1 : 0;
  const doc = transaction.newDoc;
  const shift = doc.length - transaction.startState.doc.length;
  let candidate = lowerBound(index.separators, last);
  let step = 1;
  while (true) {
    const oldEnd = index.separators[candidate];
    const to = oldEnd === undefined ? doc.length : oldEnd + shift + 1;
    const scanned = scanIndex(doc.sliceString(from, to), engine, from);
    // Once the unchanged old delimiter is neutral again, the unchanged tail
    // has the same lexical state. Quotes/comments can force a longer rescan.
    if (
      oldEnd === undefined ||
      scanned.separators[scanned.separators.length - 1] === to - 1
    ) {
      return {
        separators: [
          ...index.separators.slice(0, before),
          ...scanned.separators,
          ...index.separators.slice(candidate + 1).map((pos) => pos + shift),
        ],
        spans: [
          ...index.spans.filter((span) => span.from < from),
          ...scanned.spans,
          ...(oldEnd === undefined
            ? []
            : index.spans
                .filter((span) => span.from > oldEnd)
                .map((span) => ({
                  ...span,
                  from: span.from + shift,
                  to: span.to + shift,
                }))),
        ],
        last: index.last,
      };
    }
    candidate = Math.min(index.separators.length, candidate + step);
    step *= 2;
  }
}

/** Lazy per-document, per-dialect indexes, updated without retaining old states. */
export const completionDocumentField = StateField.define<Indexes>({
  create: () => new Map(),
  update(indexes, transaction) {
    if (!transaction.docChanged) return indexes;
    return new Map(
      [...indexes].map(([engine, index]) => [
        engine,
        updated(index, transaction, engine),
      ]),
    );
  },
});

// Standalone callers can inspect an EditorState without installing extensions.
const standalone = new WeakMap<Text, Indexes>();
function indexFor(state: EditorState, engine: Engine): DocumentIndex {
  let indexes =
    state.field(completionDocumentField, false) ?? standalone.get(state.doc);
  if (!indexes) {
    indexes = new Map();
    standalone.set(state.doc, indexes);
  }
  let index = indexes.get(engine);
  if (!index) {
    index = scanIndex(state.doc.toString(), engine);
    indexes.set(engine, index);
  }
  return index;
}

function spanAt(index: DocumentIndex, pos: number): LexicalSpan | null {
  let low = 0,
    high = index.spans.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (index.spans[mid].from < pos) low = mid + 1;
    else high = mid;
  }
  const span = index.spans[low - 1];
  return span && (pos < span.to || (pos === span.to && !span.closed))
    ? span
    : null;
}

export function lexicalContextAtState(
  state: EditorState,
  pos: number,
  engine: Engine,
): LexicalSpan["kind"] | null {
  return spanAt(indexFor(state, engine), pos)?.kind ?? null;
}

export function analyzeCompletionAt(
  state: EditorState,
  pos: number,
  engine: Engine,
): CompletionAnalysis {
  const index = indexFor(state, engine);
  let after = lowerBound(index.separators, pos);
  const from = after ? index.separators[after - 1] + 1 : 0;
  let to = index.separators[after] ?? state.doc.length;
  const quoted = spanAt(index, pos)?.kind === "quoted";
  if (!quoted && to - from > MAX_STATEMENT_LENGTH)
    return emptyCompletionAnalysis(engine, pos, { from, to }, true);
  let text = state.doc.sliceString(from, to);
  if (quoted) {
    // A still-open identifier at the cursor can recover SQL after it. Follow
    // that cursor-specific scan until it rejoins an unchanged neutral delimiter.
    let step = 1;
    while (after < index.separators.length) {
      to = index.separators[after] + 1;
      text = state.doc.sliceString(from, to);
      const scanned = scanIndex(text, engine, from, pos - from);
      if (scanned.separators[scanned.separators.length - 1] === to - 1) break;
      after = Math.min(index.separators.length, after + step);
      step *= 2;
      if (after === index.separators.length) {
        to = state.doc.length;
        text = state.doc.sliceString(from, to);
      }
    }
  }
  const relativePos = pos - from;
  if (!index.last || index.last.text !== text || index.last.pos !== relativePos)
    index.last = {
      text,
      pos: relativePos,
      analysis: analyzeCompletion(text, relativePos, engine),
    };
  const { context, scope } = index.last.analysis;
  return {
    context: {
      ...context,
      statementFrom: context.statementFrom + from,
      statementTo: context.statementTo + from,
      replaceFrom: context.replaceFrom + from,
      replaceTo: context.replaceTo + from,
    },
    scope,
  };
}
