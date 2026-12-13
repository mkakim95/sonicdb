import { StateField, type EditorState, type Text } from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  analyzeCompletion,
  emptyCompletionAnalysis,
  MAX_STATEMENT_LENGTH,
  scanCompletionTokens,
  type CompletionAnalysis,
} from "./completionContext";
import {
  appendIndex,
  indexBefore,
  indexEntry,
  indexFrom,
  indexFromPosition,
  shiftIndex,
  type Index,
} from "./completionIndex";

interface LexicalSpan {
  kind: "comment" | "string" | "quoted";
  length: number;
  closed: boolean;
}

interface LastAnalysis {
  text: string;
  pos: number;
  analysis: CompletionAnalysis;
}

interface IndexedText {
  separators: Index<null>;
  spans: Index<LexicalSpan>;
  to: number;
}

interface DocumentIndex {
  prefix: IndexedText;
  // The unchanged text after the edits, reusable once the lexer reaches a
  // separator that both versions read as neutral SQL.
  tail?: IndexedText;
  last?: LastAnalysis;
  lastProbe?: { pos: number; kind: LexicalSpan["kind"] | null };
}
type Indexes = Map<Engine, DocumentIndex>;

function updated(
  index: DocumentIndex,
  first: number,
  last: number,
  shift: number,
): DocumentIndex {
  const { prefix } = index;
  const to =
    first > prefix.to
      ? prefix.to
      : (indexEntry(prefix.separators, first, "before")?.at ?? -1) + 1;
  const previousTail = index.tail ?? prefix;
  const tailFrom = indexEntry(previousTail.separators, last)?.at;
  return {
    prefix:
      to === prefix.to
        ? prefix
        : {
            to,
            separators: indexBefore(prefix.separators, to),
            spans: indexBefore(prefix.spans, to),
          },
    tail:
      tailFrom === undefined
        ? undefined
        : {
            to: previousTail.to + shift,
            separators: shiftIndex(
              indexFromPosition(previousTail.separators, tailFrom),
              shift,
            ),
            spans: shiftIndex(
              indexFromPosition(previousTail.spans, tailFrom),
              shift,
            ),
          },
    last: index.last,
  };
}

/** Track edit boundaries by sharing the unchanged index. Queries drive lexing. */
export const completionDocumentField = StateField.define<Indexes>({
  create: () => new Map(),
  update(indexes, transaction) {
    if (!transaction.docChanged || !indexes.size) return indexes;
    let first = transaction.startState.doc.length;
    let last = 0;
    transaction.changes.iterChangedRanges((from, to) => {
      first = Math.min(first, from);
      last = Math.max(last, to);
    });
    const shift = transaction.newDoc.length - transaction.startState.doc.length;
    return new Map(
      [...indexes].map(([engine, index]) => [
        engine,
        updated(index, first, last, shift),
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
    index = { prefix: { separators: null, spans: null, to: 0 } };
    indexes.set(engine, index);
  }
  return index;
}

function spanAt(text: IndexedText, pos: number): LexicalSpan["kind"] | null {
  const entry = indexEntry(text.spans, pos, "before");
  if (!entry) return null;
  const end = entry.at + entry.value.length;
  return pos < end || (pos === end && !entry.value.closed)
    ? entry.value.kind
    : null;
}

function scan(
  index: DocumentIndex,
  doc: Text,
  engine: Engine,
  pos: number,
  through: "cursor" | "statement",
): LexicalSpan["kind"] | null {
  const { prefix, tail } = index;
  const separators: { at: number; value: null }[] = [];
  const spans: { at: number; value: LexicalSpan }[] = [];
  let stableTo = prefix.to;
  let matched = false;
  let candidate = indexEntry(tail?.separators ?? null, prefix.to)?.at;
  let context: LexicalSpan["kind"] | null = null;
  const stopAtCursor = through === "cursor";
  const limit = stopAtCursor ? pos : doc.length;
  let lastTokenEnd = prefix.to;
  const end = scanCompletionTokens(
    doc,
    prefix.to,
    limit,
    engine,
    -1,
    (kind, from, to, closed, first) => {
      lastTokenEnd = to;
      if (kind === "punct" && first === ";") {
        separators.push({ at: from, value: null });
        stableTo = to;
        if (candidate !== undefined && from > candidate)
          candidate = indexEntry(tail?.separators ?? null, from)?.at;
        matched = from === candidate;
        if (matched || (!stopAtCursor && from >= pos)) return false;
      } else if (kind === "comment" || kind === "string" || kind === "quoted") {
        if (from < pos && (pos < to || (pos === to && !closed))) context = kind;
        // A token cut by the probe is accurate at the cursor but cannot serve
        // as a checkpoint for resuming the neutral scan.
        if (to < limit || !stopAtCursor || limit === doc.length) {
          spans.push({ at: from, value: { kind, length: to - from, closed } });
        }
      }
      if (to < limit) stableTo = to;
    },
  );
  if (end === limit && (limit === doc.length || lastTokenEnd < limit))
    stableTo = limit;

  index.prefix = {
    separators: appendIndex(prefix.separators, indexFrom(separators)),
    spans: appendIndex(prefix.spans, indexFrom(spans)),
    to: stableTo,
  };
  if (matched && tail) {
    index.prefix = {
      separators: appendIndex(
        index.prefix.separators,
        indexFromPosition(tail.separators, end),
      ),
      spans: appendIndex(
        index.prefix.spans,
        indexFromPosition(tail.spans, end),
      ),
      to: tail.to,
    };
    index.tail = undefined;
  }
  return pos <= index.prefix.to ? spanAt(index.prefix, pos) : context;
}

function lexicalAt(
  index: DocumentIndex,
  doc: Text,
  engine: Engine,
  pos: number,
): LexicalSpan["kind"] | null {
  if (pos <= index.prefix.to) return spanAt(index.prefix, pos);
  if (index.lastProbe?.pos === pos) return index.lastProbe.kind;
  const tail = index.tail;
  let kind = scan(index, doc, engine, pos, "cursor");
  if (tail && !index.tail && pos > index.prefix.to)
    kind = scan(index, doc, engine, pos, "cursor");
  index.lastProbe = { pos, kind };
  return kind;
}

export function lexicalContextAtState(
  state: EditorState,
  pos: number,
  engine: Engine,
): LexicalSpan["kind"] | null {
  return lexicalAt(indexFor(state, engine), state.doc, engine, pos);
}

function statementEnd(
  index: DocumentIndex,
  doc: Text,
  engine: Engine,
  pos: number,
) {
  let next = indexEntry(index.prefix.separators, pos);
  while (!next && index.prefix.to < doc.length) {
    scan(index, doc, engine, pos, "statement");
    next = indexEntry(index.prefix.separators, pos);
  }
  return next?.at ?? doc.length;
}

function quoteAwareEnd(doc: Text, from: number, pos: number, engine: Engine) {
  let end = doc.length;
  scanCompletionTokens(
    doc,
    from,
    end,
    engine,
    pos,
    (kind, start, _to, _closed, first) => {
      if (kind === "punct" && first === ";" && start >= pos) {
        end = start;
        return false;
      }
    },
  );
  return end;
}

export function analyzeCompletionAt(
  state: EditorState,
  pos: number,
  engine: Engine,
): CompletionAnalysis {
  const index = indexFor(state, engine);
  const doc = state.doc;
  const quoted = lexicalAt(index, doc, engine, pos) === "quoted";
  const from =
    (indexEntry(index.prefix.separators, pos, "before")?.at ?? -1) + 1;
  const to = quoted
    ? quoteAwareEnd(doc, from, pos, engine)
    : statementEnd(index, doc, engine, pos);
  if (to - from > MAX_STATEMENT_LENGTH)
    return emptyCompletionAnalysis(engine, pos, { from, to }, true);
  const text = doc.sliceString(from, to);
  const relativePos = pos - from;
  if (!index.last || index.last.text !== text || index.last.pos !== relativePos)
    index.last = {
      text,
      pos: relativePos,
      analysis: analyzeCompletion(text, relativePos, engine),
    };
  const { context, scope, site } = index.last.analysis;
  return {
    context: {
      ...context,
      statementFrom: context.statementFrom + from,
      statementTo: context.statementTo + from,
      replaceFrom: context.replaceFrom + from,
      replaceTo: context.replaceTo + from,
    },
    scope,
    ...(site
      ? {
          site:
            site.kind === "star"
              ? { ...site, from: site.from + from, to: site.to + from }
              : site,
        }
      : {}),
  };
}
