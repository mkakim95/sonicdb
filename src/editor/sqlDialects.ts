import {
  CompletionContext,
  type Completion,
  type CompletionSource,
} from "@codemirror/autocomplete";
import {
  PostgreSQL,
  SQLDialect,
  StandardSQL,
  keywordCompletionSource,
} from "@codemirror/lang-sql";
import {
  ensureSyntaxTree,
  syntaxTree,
  syntaxTreeAvailable,
} from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";
import { builtinsFor } from "./sqlBuiltins";
import { lexicalContextAtState } from "./completionDocument";

/** The words a lang-sql dialect already knows, as it would complete them. */
function dictionary(dialect: SQLDialect): readonly Completion[] {
  const context = new CompletionContext(EditorState.create(), 0, true);
  const result = keywordCompletionSource(dialect)(context);
  return result && "options" in result ? result.options : [];
}

const standard = dictionary(StandardSQL);
const standardKeywords = standard.filter(({ type }) => type !== "type");
const standardTypes = standard.filter(({ type }) => type === "type");
const clickhouseBuiltins = builtinsFor("clickhouse");

/**
 * ClickHouse, which lang-sql does not ship. Its identifiers are quoted with
 * double quotes or backticks and keep their case, so a name with capitals
 * needs no quotes — lang-sql calls that `caseInsensitiveIdentifiers`. Its
 * strings take backslash escapes and `$tag$` heredocs; its line comments
 * start with `--`, `//`, `# ` or `#!`. A bare `#` is not valid ClickHouse anywhere
 * outside a literal, so reading every `#` as a comment only misreads text
 * the server would reject — where the narrower reading would let the `'` of
 * `# it's` open a string that swallows the rest of the script.
 */
const ClickHouse = SQLDialect.define({
  keywords: [
    ...standardKeywords.map(({ label }) => label),
    ...clickhouseBuiltins.keywords.flatMap((word) => word.split(" ")),
  ].join(" "),
  types: [
    ...standardTypes.map(({ label }) => label),
    ...clickhouseBuiltins.types.map((type) => type.toLowerCase()),
  ].join(" "),
  identifierQuotes: '"`',
  caseInsensitiveIdentifiers: true,
  backslashEscapes: true,
  doubleDollarQuotedStrings: true,
  hashComments: true,
  slashComments: true,
  specialVar: "",
});

const redshiftBuiltins = builtinsFor("redshift");
const Redshift = SQLDialect.define({
  ...PostgreSQL.spec,
  backslashEscapes: true,
  keywords: [
    ...standardKeywords.map(({ label }) => label),
    ...redshiftBuiltins.keywords.flatMap((word) => word.split(" ")),
  ].join(" "),
  types: [
    ...standardTypes.map(({ label }) => label),
    ...redshiftBuiltins.types,
  ].join(" "),
  builtin: redshiftBuiltins.functions.join(" "),
});

export function dialectFor(engine: Engine): SQLDialect {
  return engine === "clickhouse"
    ? ClickHouse
    : engine === "redshift"
      ? Redshift
      : PostgreSQL;
}

const rank: Record<string, number> = { function: 3, type: 2, keyword: 1 };

/** The words that open the statements and clauses people write most. */
const clauseWords = new Set(
  (
    "select insert update delete create alter drop truncate explain " +
    "with from where join left right inner full cross on using " +
    "group order by having limit offset union values set into as and"
  ).split(" "),
);

/**
 * Local words stay behind schema objects, which carry no boost or a positive
 * one, and ahead of the aliased relations at -5. Within that range, clause
 * words lead by 3.5: CodeMirror takes a label's length off its score when the
 * typed case differs, so `SEL` would otherwise offer `self` before `select`.
 */
const CLAUSE_BOOST = -1;
const WORD_BOOST = -4.5;

/**
 * Every word one engine completes locally, each once: a name that is both a
 * keyword and a function — `count`, `coalesce` — is offered as a function.
 * Names differing only in case stay apart, as ClickHouse's `tuple` function
 * and `Tuple` type do.
 */
function localWords(engine: Engine): Completion[] {
  const builtins = builtinsFor(engine);
  const base =
    engine === "clickhouse" ? standardKeywords : dictionary(dialectFor(engine));
  const all: Completion[] = [
    ...base,
    ...builtins.keywords.map((label) => ({ label, type: "keyword" })),
    ...builtins.types.map((label) => ({ label, type: "type" })),
    ...builtins.functions.map((label) => ({ label, type: "function" })),
  ];
  const byName = new Map<string, Completion>();
  for (const word of all) {
    const key = word.label;
    const known = byName.get(key);
    if (!known || (rank[word.type ?? ""] ?? 0) > (rank[known.type ?? ""] ?? 0))
      byName.set(key, {
        label: word.label,
        type: word.type,
        boost: clauseWords.has(key) ? CLAUSE_BOOST : WORD_BOOST,
      });
  }
  return [...byName.values()];
}

const dollarDelimiter = /\$[A-Za-z_\d]*\$/y;

/** Check the edges of a parsed token without copying its body. */
function closed(
  state: EditorState,
  name: string,
  from: number,
  to: number,
  engine: Engine,
): boolean {
  const last = state.doc.lineAt(to - 1);
  const end = to - last.from;
  if (name === "BlockComment")
    return to - from >= 4 && last.text.endsWith("*/", end);
  const first = state.doc.lineAt(from);
  const start = from - first.from;
  dollarDelimiter.lastIndex = start;
  const tag = dollarDelimiter.exec(first.text)?.[0];
  if (tag && tag.length <= to - from)
    return to - from >= tag.length * 2 && last.text.endsWith(tag, end);
  const open = first.text.indexOf("'", start);
  if (open < 0 || first.from + open >= to) return true;
  const body = Math.max(0, first.from + open + 1 - last.from);
  if (body >= end || last.text[end - 1] !== "'") return false;
  // Quotes at the end may be doubled. An odd run of backslashes can also
  // escape the first quote, depending on the dialect and literal prefix.
  let quote = end - 1;
  while (quote > body && last.text[quote - 1] === "'") quote--;
  let quotes = end - quote;
  const escapes =
    engine === "clickhouse" ||
    engine === "redshift" ||
    (open === start + 1 && /^[eE]$/.test(first.text[start]));
  if (escapes) {
    let slash = quote;
    while (slash > body && last.text[slash - 1] === "\\") slash--;
    quotes -= (quote - slash) % 2;
  }
  return quotes % 2 === 1;
}

/**
 * Whether `pos` sits inside a comment or string literal, where no SQL hint
 * belongs — not even on an explicit request. An unfinished quoted identifier
 * is not a literal: naming a table there is exactly what completion is for.
 */
export function inCommentOrLiteral(
  state: EditorState,
  pos: number,
  engine: Engine,
): boolean {
  const tree = ensureSyntaxTree(state, pos, 5);
  if (!tree) {
    const kind = lexicalContextAtState(state, pos, engine);
    return kind === "comment" || kind === "string";
  }
  const node = tree.resolveInner(pos, -1);
  if (
    node.name !== "String" &&
    node.name !== "LineComment" &&
    node.name !== "BlockComment"
  )
    return false;
  if (node.from >= pos) return false;
  if (pos < node.to || node.name === "LineComment") return true;
  return !closed(state, node.name, node.from, node.to, engine);
}

const word = /[\w$]*$/;
const localSources = new Map<Engine, CompletionSource>();

/**
 * Keywords, types and functions of one engine, from the lists above and
 * never from the server, so they are there offline and never wait behind a
 * catalog read.
 */
export function localCompletionSource(engine: Engine): CompletionSource {
  let source = localSources.get(engine);
  if (!source) {
    const options = localWords(engine);
    source = (context) => {
      if (inCommentOrLiteral(context.state, context.pos, engine)) return null;
      const node = syntaxTree(context.state).resolveInner(context.pos, -1);
      if (node.name === "QuotedIdentifier" || node.name === ".") return null;
      if (
        !syntaxTreeAvailable(context.state, context.pos) &&
        lexicalContextAtState(context.state, context.pos, engine) === "quoted"
      )
        return null;
      const token = context.matchBefore(word);
      if (!token || (token.from === token.to && !context.explicit)) return null;
      if (context.state.sliceDoc(token.from - 1, token.from) === ".")
        return null;
      return { from: token.from, options, validFor: /^[\w$]*$/ };
    };
    localSources.set(engine, source);
  }
  return source;
}
