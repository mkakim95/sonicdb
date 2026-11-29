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
      byName.set(key, { label: word.label, type: word.type, boost: -1 });
  }
  return [...byName.values()];
}

/** Whether a literal or comment token's text is closed, not running on. */
function closed(name: string, text: string, engine: Engine): boolean {
  if (name === "BlockComment") return text.length >= 4 && text.endsWith("*/");
  const dollar = /^\$[A-Za-z_\d]*\$/.exec(text);
  if (dollar)
    return text.length >= dollar[0].length * 2 && text.endsWith(dollar[0]);
  const open = text.indexOf("'");
  if (open < 0) return true;
  const escapes =
    engine === "clickhouse" ||
    engine === "redshift" ||
    /^[eE]$/.test(text.slice(0, open));
  for (let i = open + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") i++;
    else if (text[i] === "'") {
      if (text[i + 1] === "'") i++;
      else return i === text.length - 1;
    }
  }
  return false;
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
  return !closed(node.name, state.sliceDoc(node.from, node.to), engine);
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
