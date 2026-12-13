import { productivitySite, type ProductivitySite } from "./productivityContext";
import type { Text } from "@codemirror/state";
import type { Engine } from "../connections/types";

/**
 * What completion knows about the cursor, read from the SQL around it alone:
 * never from the server, and never requiring the statement to parse. Every
 * position is a CodeMirror position — a UTF-16 offset into the document.
 */
export interface CompletionRequestContext {
  engine: Engine;
  statementFrom: number;
  statementTo: number;
  /** What accepting a hint replaces: the name being typed, and no more. */
  replaceFrom: number;
  replaceTo: number;
  /** The part of that name before the cursor, as typed. */
  prefix: string;
  /** The names before the dot, decoded — `"a.b".x` has one, `a`/`b` two. */
  qualifier: string[];
  mode: "relation" | "expression" | "targetColumn" | "type" | "none";
  /** The quote the name being typed opened, if it did. */
  quote: '"' | "`" | null;
  /** Whether that quote is already closed after the cursor. */
  quoteClosed: boolean;
  /** Analysis stopped at a limit, so only local hints are dependable. */
  partial: boolean;
}

/**
 * A name a query block can qualify columns with: a table or view, a CTE, a
 * derived table or a table function, under its alias or its own name.
 */
export interface Binding {
  /** The name columns are qualified with, decoded; empty when unaliased. */
  name: string;
  aliased: boolean;
  kind: "relation" | "cte" | "derived" | "function";
  /** The relation reference as written, decoded — empty for a derived table. */
  parts: string[];
  /** Output names a column list gives it: `cte(a, b)`, `AS x(a, b)`. */
  columnList?: string[];
  /** What a CTE's or derived table's SELECT outputs, where the SQL says. */
  projection?: Projection;
}

/**
 * The output columns of a query block, in order: a name the SQL states —
 * `AS alias`, a bare column reference — or a star standing for every
 * column of the sources it covers. An expression without a name is left
 * out and makes the projection partial; nothing is guessed for it.
 */
export type ProjectionItem =
  { name: string } | { star: Binding[]; using?: string[] };
export interface Projection {
  items: ProjectionItem[];
  partial: boolean;
}

export interface CompletionScope {
  /** Visible bindings, innermost block first; a hidden outer one is absent. */
  bindings: Binding[];
  /** The table an INSERT or UPDATE writes to. */
  target: Binding | null;
  /** Columns a JOIN … USING merged into one. */
  using: Set<string>;
  /** CTE names a FROM here could name. */
  ctes: string[];
  /** ClickHouse `WITH expression AS name` names, which are not relations. */
  scalars: string[];
}

export interface CompletionAnalysis {
  site?: ProductivitySite;
  context: CompletionRequestContext;
  scope: CompletionScope;
}

/** Past these, completion keeps to local hints rather than guess a scope. */
export const MAX_STATEMENT_LENGTH = 100_000;
export const MAX_QUERY_BLOCKS = 32;

export interface Token {
  kind: "word" | "quoted" | "string" | "number" | "punct";
  from: number;
  to: number;
  text: string;
  /** A name as the engine resolves it: folded, or unquoted and unescaped. */
  value: string;
  /** A bare word, lowercase — `""` for anything else. */
  keyword: string;
  quote: '"' | "`" | null;
  closed: boolean;
}

const wordStart = /[A-Za-z_\u0080-￿]/;
const wordPart = /[A-Za-z0-9_$\u0080-￿]/;
/** Text after the cursor that reads as SQL clauses, not as part of a name. */
const pairedTooFar =
  /\s(?:from|where|join|as|on|group|order|select|union|limit|prewhere)\s/i;

type Character = (at: number) => string | undefined;

function characters(doc: string | Text): Character {
  if (typeof doc === "string") return (at) => doc[at];
  let from = 0;
  let page = "";
  return (at) => {
    if (at < 0 || at >= doc.length) return undefined;
    if (at < from || at >= from + page.length) {
      from = at;
      page = doc.sliceString(from, Math.min(from + 256, doc.length));
    }
    return page[at - from];
  };
}

function dollarTagEnd(charAt: Character, from: number) {
  let at = from + 1;
  if (/[A-Za-z_]/.test(charAt(at) ?? "")) {
    at++;
    while (/[A-Za-z0-9_]/.test(charAt(at) ?? "")) at++;
  }
  return charAt(at) === "$" ? at + 1 : from;
}

function closingDollarTag(
  doc: string | Text,
  charAt: Character,
  tag: string,
  from: number,
  to: number,
) {
  if (typeof doc === "string") {
    const end = doc.indexOf(tag, from);
    return end < 0 || end + tag.length > to ? undefined : end + tag.length;
  }
  // Delimiters contain dollars only at their ends, so failed comparisons
  // cannot overlap except at a dollar position.
  for (let at = from; at + tag.length <= to; at++) {
    if (charAt(at) !== "$") continue;
    let same = 1;
    while (same < tag.length && charAt(at + same) === tag[same]) same++;
    if (same === tag.length) return at + same;
    at += same - 1;
  }
}

/**
 * The lexical rules completion shares with `statementAt`: comments, string
 * literals and quoted names are single tokens, so a `;`, a dot or a keyword
 * inside one means nothing. `emit` also reports comments for callers that
 * need cursor context; tokenization ignores them. Returning false stops at
 * the emitted token. `cursor` recovers an unfinished quoted name there so
 * the rest of its line is still read as SQL.
 */
export function scanCompletionTokens(
  doc: string | Text,
  from: number,
  to: number,
  engine: Engine,
  cursor: number,
  emit: (
    kind: Token["kind"] | "comment",
    start: number,
    end: number,
    closed: boolean,
    first: string,
  ) => boolean | void,
) {
  const clickhouse = engine === "clickhouse";
  const charAt = characters(doc);
  const slice =
    typeof doc === "string"
      ? (start: number, end: number) => doc.slice(start, end)
      : (start: number, end: number) => doc.sliceString(start, end);
  let i = from;
  while (i < to) {
    const start = i;
    const char = charAt(i)!;
    const next = charAt(i + 1);
    let kind: Token["kind"] | "comment";
    let closed = true;
    let tagEnd: number;
    if (char === " " || char === "\n" || char === "\t" || char === "\r") {
      i++;
      continue;
    } else if (
      (char === "-" && next === "-") ||
      (clickhouse && ((char === "/" && next === "/") || char === "#"))
    ) {
      while (i < to && charAt(i) !== "\n") i++;
      kind = "comment";
      closed = false;
    } else if (char === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < to && depth) {
        const current = charAt(i);
        if (current === "/" && charAt(i + 1) === "*") {
          depth++;
          i += 2;
        } else if (current === "*" && charAt(i + 1) === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      kind = "comment";
      closed = depth === 0;
    } else if (
      char === "'" ||
      (/[eEbBxXnN]/.test(char) &&
        next === "'" &&
        !wordPart.test(charAt(i - 1) ?? " "))
    ) {
      const escapes =
        clickhouse || engine === "redshift" || char === "e" || char === "E";
      i = char === "'" ? i + 1 : i + 2;
      closed = false;
      while (i < to) {
        const current = charAt(i);
        if (escapes && current === "\\") i += 2;
        else if (current === "'") {
          if (charAt(i + 1) === "'") i += 2;
          else {
            i++;
            closed = true;
            break;
          }
        } else i++;
      }
      kind = "string";
      i = Math.min(i, to);
    } else if (char === '"' || (clickhouse && char === "`")) {
      i++;
      closed = false;
      while (i < to && charAt(i) !== "\n") {
        const current = charAt(i);
        if (clickhouse && current === "\\") i += 2;
        else if (current === char) {
          if (charAt(i + 1) === char) i += 2;
          else {
            i++;
            closed = true;
            break;
          }
        } else i++;
      }
      i = Math.min(i, to);
      if (!closed && start < cursor && cursor <= i) i = cursor;
      else if (
        closed &&
        start < cursor &&
        cursor < i - 1 &&
        wordStart.test(charAt(i) ?? "") &&
        pairedTooFar.test(slice(cursor, i - 1))
      ) {
        // The quote at the cursor is still open and this "closing" quote
        // opens a later name: `o."Tot| FROM orders AS "o"`. A name does not
        // hold a clause, so the rest of the line is read as SQL again.
        i = cursor;
        closed = false;
      }
      kind = "quoted";
    } else if (char === "$" && (tagEnd = dollarTagEnd(charAt, i)) > i) {
      const tag = slice(i, tagEnd);
      const end = closingDollarTag(doc, charAt, tag, tagEnd, to);
      closed = end !== undefined;
      i = end ?? to;
      kind = "string";
    } else if (wordStart.test(char)) {
      i++;
      while (i < to && wordPart.test(charAt(i)!)) i++;
      kind = "word";
    } else if (
      /[0-9]/.test(char) ||
      (char === "." && /[0-9]/.test(next ?? ""))
    ) {
      i++;
      while (i < to && /[0-9A-Za-z_.]/.test(charAt(i)!)) i++;
      kind = "number";
    } else {
      i += char === ":" && next === ":" ? 2 : 1;
      kind = "punct";
    }
    if (emit(kind, start, i, closed, char) === false) return i;
  }
  return i;
}

/** Cursor context when CodeMirror has not yet parsed this part of a script. */
export function lexicalContextAt(
  doc: string,
  pos: number,
  engine: Engine,
): "comment" | "string" | "quoted" | null {
  let context: "comment" | "string" | "quoted" | null = null;
  scanCompletionTokens(doc, 0, pos, engine, pos, (kind, start, end, closed) => {
    if (
      (kind === "comment" || kind === "string" || kind === "quoted") &&
      start < pos &&
      (pos < end || (pos === end && !closed))
    )
      context = kind;
  });
  return context;
}

function decode(text: string, engine: Engine): string {
  const quote = text[0];
  const closed = text.length > 1 && text.endsWith(quote);
  const inner = text.slice(1, closed ? -1 : undefined);
  if (engine === "clickhouse")
    return inner
      .replace(new RegExp(`${quote}${quote}`, "g"), quote)
      .replace(/\\(.)/g, "$1");
  return inner.replace(/""/g, '"');
}

/**
 * How many tokens analysis has built, for tests that prove only the active
 * statement is tokenized however long the script around it is.
 */
export const analysisCounters = { tokens: 0 };

function tokenize(
  doc: string,
  from: number,
  to: number,
  engine: Engine,
  cursor: number,
  onCommentAtCursor?: () => void,
): Token[] {
  const tokens: Token[] = [];
  scanCompletionTokens(
    doc,
    from,
    to,
    engine,
    cursor,
    (kind, start, end, closed) => {
      if (kind === "comment") {
        if (start < cursor && (cursor < end || (!closed && cursor === end)))
          onCommentAtCursor?.();
        return;
      }
      const text = doc.slice(start, end);
      const quoted = kind === "quoted";
      analysisCounters.tokens++;
      tokens.push({
        kind,
        from: start,
        to: end,
        text,
        value: quoted
          ? decode(text, engine)
          : kind === "word" && engine !== "clickhouse"
            ? text.toLowerCase()
            : text,
        keyword: kind === "word" ? text.toLowerCase() : "",
        quote: quoted ? (text[0] as '"' | "`") : null,
        closed,
      });
    },
  );
  return tokens;
}

/** The statement around `pos`: split at every `;`, as Run splits. */
function statementBounds(doc: string, pos: number, engine: Engine) {
  let from = 0;
  let to = doc.length;
  scanCompletionTokens(doc, 0, doc.length, engine, pos, (kind, start, end) => {
    if (kind !== "punct" || doc[start] !== ";") return;
    if (end <= pos) from = end;
    else if (start >= pos && to === doc.length) to = start;
  });
  return { from, to };
}

const isName = (token: Token | undefined) =>
  token?.kind === "word" || token?.kind === "quoted";

/** Words that end a FROM item rather than alias it. */
const ALIAS_STOP = new Set(
  `where join left right full inner outer cross natural on using group order
  limit offset having union intersect except minus window returning set final
  sample prewhere array global any all asof semi anti paste settings format
  qualify lateral tablesample for into values select from with fetch by
  partition straight_join`.split(/\s+/),
);
const SET_OPERATORS = new Set(["union", "intersect", "except", "minus"]);
const JOIN_WORDS = new Set([
  "left",
  "right",
  "full",
  "inner",
  "outer",
  "cross",
  "natural",
  "any",
  "all",
  "asof",
  "semi",
  "anti",
  "global",
  "paste",
]);
/** Clauses whose items are expressions over the block's columns. */
const EXPRESSION_CLAUSES = new Set([
  "select",
  "where",
  "on",
  "using",
  "having",
  "by",
  "qualify",
  "prewhere",
  "returning",
  "arrayjoin",
  "distinct",
]);
const CLAUSES = new Set([
  ...EXPRESSION_CLAUSES,
  "from",
  "join",
  "group",
  "order",
  "limit",
  "offset",
  "window",
  "set",
  "values",
  "into",
  "update",
  "delete",
  "insert",
  "sample",
  "settings",
  "format",
  "with",
  "fetch",
  "conflict",
  "table",
  "final",
]);

interface Cte {
  name: string;
  /** Index of the CTE body's `(`. */
  body: number;
  /** The explicit `name(a, b)` column list, if there is one. */
  columns: string[] | null;
  /** The CTEs its body can name: the ones before it, itself if recursive. */
  visible: () => Cte[];
}

/**
 * The tokens of one statement, with parentheses matched: `level[i]` is the
 * index of the `(` whose group holds token `i`, or -1 at the top.
 */
class Statement {
  readonly close: number[];
  readonly level: number[];
  constructor(readonly tokens: Token[]) {
    this.close = new Array(tokens.length).fill(-1);
    this.level = new Array(tokens.length).fill(-1);
    const stack: number[] = [];
    tokens.forEach((token, i) => {
      if (token.text === ")" && token.kind === "punct" && stack.length) {
        const open = stack.pop()!;
        this.close[open] = i;
        this.level[i] = this.level[open];
        return;
      }
      this.level[i] = stack.length ? stack[stack.length - 1] : -1;
      if (token.text === "(" && token.kind === "punct") stack.push(i);
    });
    for (const open of stack) this.close[open] = tokens.length;
  }
  /** Token indices directly inside a group, or at the top for -1. */
  children(group: number): number[] {
    const found: number[] = [];
    const end = group < 0 ? this.tokens.length : this.close[group];
    for (let i = group + 1; i < end; i++) {
      const token = this.tokens[i];
      if (this.level[i] !== group) continue;
      if (token.kind === "punct" && token.text === ")") continue;
      found.push(i);
      if (this.isOpen(i)) i = this.close[i];
    }
    return found;
  }
  isOpen(i: number) {
    const token = this.tokens[i];
    return token?.kind === "punct" && token.text === "(";
  }
  /** A group whose content is a query of its own. */
  isQuery(group: number): boolean {
    if (group < 0) return true;
    const first = this.tokens[group + 1];
    return (
      !!first &&
      this.level[group + 1] === group &&
      (first.keyword === "select" || first.keyword === "with")
    );
  }
}

interface Segment {
  items: number[];
  from: number;
  to: number;
}

/**
 * One query-level group, split into what completion treats as separate
 * blocks: the CTE list, the text before a statement's first SELECT, and
 * each branch of a UNION.
 */
function segmentsOf(statement: Statement, group: number, end: number) {
  const items = statement.children(group);
  const { tokens } = statement;
  const ctes: Cte[] = [];
  const scalars: string[] = [];
  let recursive = false;
  let start = 0;
  if (tokens[items[0]]?.keyword === "with") {
    let i = 1;
    if (tokens[items[i]]?.keyword === "recursive") {
      recursive = true;
      i++;
    }
    // `name [(columns)] AS [NOT] [MATERIALIZED] (query)`, or ClickHouse's
    // scalar `expression AS name`, until the query itself begins.
    let itemStart = i;
    for (; i < items.length; i++) {
      const token = tokens[items[i]];
      if (["select", "insert", "update", "delete"].includes(token.keyword))
        break;
      if (token.text === "," && token.kind === "punct") {
        itemStart = i + 1;
        continue;
      }
      if (token.keyword !== "as") continue;
      let body = i + 1;
      while (["not", "materialized"].includes(tokens[items[body]]?.keyword))
        body++;
      const listed =
        i === itemStart + 2 && statement.isOpen(items[itemStart + 1]);
      const named =
        isName(tokens[items[itemStart]]) && (i === itemStart + 1 || listed);
      if (named && statement.isOpen(items[body])) {
        ctes.push({
          name: tokens[items[itemStart]].value,
          body: items[body],
          columns: listed ? namesIn(statement, items[itemStart + 1]) : null,
          visible: () => [],
        });
        i = body;
      } else if (isName(tokens[items[i + 1]]))
        scalars.push(tokens[items[i + 1]].value);
    }
    start = i;
  }
  const segments: Segment[] = [];
  let current: number[] = [];
  const flush = () => {
    if (!current.length) return;
    segments.push({
      items: current,
      from: tokens[current[0]].from,
      to: end,
    });
    if (segments.length > 1)
      segments[segments.length - 2].to = tokens[current[0]].from;
    current = [];
  };
  for (let i = start; i < items.length; i++) {
    const token = tokens[items[i]];
    if (SET_OPERATORS.has(token.keyword)) {
      flush();
      if (["all", "distinct"].includes(tokens[items[i + 1]]?.keyword)) i++;
      continue;
    }
    if (
      token.keyword === "select" &&
      current.length &&
      !["select", "with"].includes(tokens[current[0]].keyword) &&
      !current.some((item) => tokens[item].keyword === "select")
    )
      flush();
    current.push(items[i]);
  }
  flush();
  return { segments, ctes, scalars, recursive };
}

/** The bare names listed in a group: `(a, b)`. */
function namesIn(statement: Statement, group: number): string[] {
  return statement
    .children(group)
    .map((index) => statement.tokens[index])
    .filter(isName)
    .map(({ value }) => value);
}

/**
 * Give each CTE of one WITH the CTEs its body can name, and return what the
 * query after the WITH can name: its own CTEs before the outer ones.
 */
function scoped(ctes: Cte[], recursive: boolean, outer: Cte[]): Cte[] {
  ctes.forEach((cte, i) => {
    cte.visible = () => [...ctes.slice(0, recursive ? i + 1 : i), ...outer];
  });
  return [...ctes, ...outer];
}

/** Words that end an expression rather than alias it. */
const NOT_ALIAS = new Set(
  "null true false end unknown asc desc nulls first last".split(" "),
);
/** These words take the next name as an operand, not as an implicit alias. */
const BEFORE_OPERAND = new Set(
  "not and or between is in like ilike similar escape when then else exists any all some".split(
    " ",
  ),
);
/** Where a SELECT list ends on its own level. */
const LIST_END = new Set(
  `from into where group having order limit offset window qualify prewhere
  settings format fetch`.split(/\s+/),
);

type Projector = (group: number, visible: Cte[]) => Projection;

interface Parsed {
  ends: number[];
  unsafe: boolean;
  bindings: Binding[];
  /** Group index of each derived table's `(`, bound or not. */
  derived: Set<number>;
  target: Binding | null;
  using: string[];
}

/** The FROM items, joins and DML targets of one block. */
function bindingsOf(
  statement: Statement,
  segment: Segment,
  ctes: Cte[],
  engine: Engine,
  project: Projector,
): Parsed {
  const { tokens } = statement;
  const items = segment.items;
  const parsed: Parsed = {
    ends: [],
    unsafe: false,
    bindings: [],
    derived: new Set(),
    target: null,
    using: [],
  };
  const at = (i: number) => tokens[items[i]];

  /** Read a FROM item at `i`; returns where it ends. */
  const item = (i: number, target: boolean): number => {
    if (!isName(at(i)) || ALIAS_STOP.has(at(i).keyword)) parsed.unsafe = true;
    while (["lateral", "only"].includes(at(i)?.keyword)) i++;
    let binding: Binding | null = null;
    if (statement.isOpen(items[i])) {
      if (statement.isQuery(items[i])) {
        parsed.derived.add(items[i]);
        binding = {
          name: "",
          aliased: false,
          kind: "derived",
          parts: [],
          projection: project(items[i], ctes),
        };
      }
      i++;
    } else if (isName(at(i)) && !ALIAS_STOP.has(at(i).keyword)) {
      const parts = [at(i).value];
      i++;
      while (at(i)?.text === "." && isName(at(i + 1))) {
        parts.push(at(i + 1).value);
        i += 2;
      }
      // The innermost CTE of that name hides any table of it.
      const cte =
        parts.length === 1 ? ctes.find(({ name }) => name === parts[0]) : null;
      let kind: Binding["kind"] = cte ? "cte" : "relation";
      // After an INSERT target the parenthesis lists its columns.
      if (statement.isOpen(items[i]) && !target) {
        kind = "function";
        i++;
      }
      binding = {
        name: parts[parts.length - 1],
        aliased: false,
        kind,
        parts,
      };
      if (cte && kind === "cte") {
        if (cte.columns) binding.columnList = cte.columns;
        else binding.projection = project(cte.body, cte.visible());
      }
    } else return i;
    if (engine === "clickhouse") {
      if (at(i)?.keyword === "final") i++;
      if (at(i)?.keyword === "sample") {
        i++;
        while (
          at(i) &&
          !CLAUSES.has(at(i).keyword) &&
          !JOIN_WORDS.has(at(i).keyword) &&
          at(i).text !== ","
        )
          i++;
      }
    }
    const explicit = at(i)?.keyword === "as";
    if (explicit) {
      i++;
      if (!isName(at(i)) || ALIAS_STOP.has(at(i).keyword)) parsed.unsafe = true;
    }
    if (isName(at(i)) && (explicit || !ALIAS_STOP.has(at(i).keyword))) {
      if (binding) {
        binding.name = at(i).value;
        binding.aliased = true;
      }
      i++;
      if (statement.isOpen(items[i])) {
        if (binding) binding.columnList = namesIn(statement, items[i]);
        i++;
      }
    }
    // An unaliased derived table still lends its columns to the block,
    // unqualified — ClickHouse allows one.
    if (binding) {
      if (at(i)?.text === ".") parsed.unsafe = true;
      parsed.ends.push(i);
      parsed.bindings.push(binding);
      if (target && !parsed.target) parsed.target = binding;
    }
    return i;
  };

  for (let i = 0; i < items.length; i++) {
    const token = at(i);
    const previous = at(i - 1)?.keyword ?? "";
    if (token.keyword === "from") {
      i = item(i + 1, false);
      while (at(i)?.text === ",") i = item(i + 1, false);
      i--;
    } else if (token.keyword === "join" && previous !== "array") {
      i = item(i + 1, false) - 1;
    } else if (token.keyword === "update" && i === 0) {
      i = item(i + 1, true) - 1;
    } else if (token.keyword === "into" && previous === "insert") {
      i = item(i + 1, true) - 1;
    } else if (token.keyword === "using" && statement.isOpen(items[i + 1])) {
      for (const inner of statement.children(items[i + 1]))
        if (isName(tokens[inner])) parsed.using.push(tokens[inner].value);
    }
  }
  return parsed;
}

/** The output columns of one SELECT, over the bindings of its block. */
function projectionOf(
  statement: Statement,
  segment: Segment,
  parsed: Parsed,
): Projection {
  const { tokens } = statement;
  const { bindings } = parsed;
  const items = segment.items;
  let i = items.findIndex((index) => tokens[index].keyword === "select") + 1;
  while (["distinct", "all"].includes(tokens[items[i]]?.keyword)) {
    i++;
    if (
      tokens[items[i - 1]].keyword === "distinct" &&
      tokens[items[i]]?.keyword === "on"
    )
      i += 2;
  }
  const parts: Token[][] = [[]];
  for (; i < items.length; i++) {
    const token = tokens[items[i]];
    if (token.kind === "word" && LIST_END.has(token.keyword)) break;
    if (token.kind === "punct" && token.text === ",") parts.push([]);
    else parts[parts.length - 1].push(token);
  }
  const projection: Projection = { items: [], partial: false };
  for (const part of parts) {
    const n = part.length;
    const last = part[n - 1];
    const chain =
      n % 2 === 1 &&
      part.every((token, k) =>
        k % 2 === 0
          ? isName(token)
          : token.kind === "punct" && token.text === ".",
      );
    if (n === 1 && last.kind === "punct" && last.text === "*")
      projection.items.push({ star: bindings, using: parsed.using });
    else if (
      n === 3 &&
      isName(part[0]) &&
      part[1].text === "." &&
      last.text === "*"
    ) {
      const source = bindings.filter(({ name }) => name === part[0].value);
      if (source.length) projection.items.push({ star: source });
      else projection.partial = true;
    } else if (n >= 2 && part[n - 2].keyword === "as" && isName(last))
      projection.items.push({ name: last.value });
    else if (chain && !(n === 1 && NOT_ALIAS.has(last.keyword)))
      projection.items.push({ name: last.value });
    else if (
      n >= 2 &&
      isName(last) &&
      !NOT_ALIAS.has(last.keyword) &&
      !BEFORE_OPERAND.has(part[n - 2].keyword) &&
      (part[n - 2].kind !== "punct" || part[n - 2].text === "(")
    )
      projection.items.push({ name: last.value });
    else if (n) projection.partial = true;
  }
  return projection;
}

export function emptyCompletionAnalysis(
  engine: Engine,
  pos: number,
  bounds: { from: number; to: number },
  partial: boolean,
): CompletionAnalysis {
  return {
    context: {
      engine,
      statementFrom: bounds.from,
      statementTo: bounds.to,
      replaceFrom: pos,
      replaceTo: pos,
      prefix: "",
      qualifier: [],
      mode: "none",
      quote: null,
      quoteClosed: false,
      partial,
    },
    scope: {
      bindings: [],
      target: null,
      using: new Set(),
      ctes: [],
      scalars: [],
    },
  };
}

/**
 * The statement, clause and scope at `pos` in `doc`, analysed locally and
 * within bounds: one statement, at most `MAX_STATEMENT_LENGTH` long and
 * `MAX_QUERY_BLOCKS` deep. Past either, or where the SQL does not say, the
 * mode is `none` — completion then offers no catalog names at all rather
 * than the columns of some table the cursor is not about.
 */
export function analyzeCompletion(
  doc: string,
  pos: number,
  engine: Engine,
): CompletionAnalysis {
  const bounds = statementBounds(doc, pos, engine);
  if (bounds.to - bounds.from > MAX_STATEMENT_LENGTH)
    return emptyCompletionAnalysis(engine, pos, bounds, true);
  let inComment = false;
  const tokens = tokenize(doc, bounds.from, bounds.to, engine, pos, () => {
    inComment = true;
  });
  const statement = new Statement(tokens);
  const result = emptyCompletionAnalysis(engine, pos, bounds, false);
  const { context, scope } = result;

  // The name being typed, and the qualifier chain before it.
  let edited = tokens.findIndex(
    (token) =>
      token.from < pos &&
      (pos < token.to ||
        (pos === token.to && (token.kind === "word" || !token.closed))),
  );
  if (edited >= 0 && !isName(tokens[edited])) {
    if (tokens[edited].kind === "string") return result;
    edited = -1;
  }
  let chainStart = edited;
  let before: number;
  if (edited >= 0) {
    const token = tokens[edited];
    context.quote = token.quote;
    context.quoteClosed = token.kind === "quoted" && token.closed;
    context.replaceFrom = token.quote ? token.from + 1 : token.from;
    context.replaceTo = token.to;
    context.prefix = doc.slice(context.replaceFrom, pos);
    before = edited - 1;
  } else {
    before = -1;
    for (let i = 0; i < tokens.length && tokens[i].to <= pos; i++) before = i;
    chainStart = before + 1;
  }
  const qualifier: string[] = [];
  while (tokens[before]?.text === "." && tokens[before].kind === "punct") {
    if (!isName(tokens[before - 1])) return result;
    qualifier.unshift(tokens[before - 1].value);
    chainStart = before - 1;
    before -= 2;
  }
  context.qualifier = qualifier;

  // The groups around the cursor, innermost first, and the query ones.
  const around: number[] = [];
  for (let i = tokens.length - 1; i >= 0; i--)
    if (
      statement.isOpen(i) &&
      tokens[i].to <= pos &&
      (statement.close[i] >= tokens.length ||
        tokens[statement.close[i]].from >= pos)
    )
      around.push(i);
  around.push(-1);
  const queries = around.filter((group) => statement.isQuery(group));
  if (queries.length > MAX_QUERY_BLOCKS) {
    context.partial = true;
    return result;
  }

  /** The item of `group`'s own level that holds the cursor position. */
  const anchorIn = (group: number) => {
    const index = around.indexOf(group);
    return index > 0 ? around[index - 1] : -1;
  };
  /** Which segment of `group` contains `position`. */
  const segmentAt = (segments: Segment[], position: number) => {
    let found = segments[0] ?? null;
    for (const segment of segments)
      if (segment.from <= position) found = segment;
    return found;
  };

  const groupEnd = (group: number) =>
    group < 0 ? bounds.to : (tokens[statement.close[group]]?.from ?? bounds.to);

  /**
   * What a query group outputs, from its first SELECT: memoised per group,
   * and partial rather than endless for a group already being projected —
   * a recursive CTE naming itself — or one nested past the block limit.
   */
  const projections = new Map<number, Projection>();
  const projecting = new Set<number>();
  const project = (group: number, outer: Cte[]): Projection => {
    const known = projections.get(group);
    if (known) return known;
    if (projecting.has(group) || projecting.size >= MAX_QUERY_BLOCKS)
      return { items: [], partial: true };
    projecting.add(group);
    try {
      const { segments, ctes, recursive } = segmentsOf(
        statement,
        group,
        groupEnd(group),
      );
      const visible = scoped(ctes, recursive, outer);
      const first = segments.find(
        (segment) => tokens[segment.items[0]]?.keyword === "select",
      );
      const projection = first
        ? projectionOf(
            statement,
            first,
            bindingsOf(statement, first, visible, engine, project),
          )
        : { items: [], partial: true };
      projections.set(group, projection);
      return projection;
    } finally {
      projecting.delete(group);
    }
  };

  // Every level on the way out, with the CTEs it can name: its own before
  // its ancestors', and only the earlier ones inside a CTE body.
  const levels = queries.map((group) => {
    const { segments, ctes, scalars, recursive } = segmentsOf(
      statement,
      group,
      groupEnd(group),
    );
    const anchor = anchorIn(group);
    return {
      group,
      segments,
      ctes,
      scalars,
      recursive,
      anchor,
      inBody: ctes.findIndex((cte) => cte.body === anchor),
      visible: [] as Cte[],
    };
  });
  for (let q = levels.length - 1; q >= 0; q--) {
    const level = levels[q];
    const outer = levels[q + 1]?.visible ?? [];
    const all = scoped(level.ctes, level.recursive, outer);
    level.visible = level.inBody < 0 ? all : level.ctes[level.inBody].visible();
  }
  scope.ctes = [...new Set(levels[0]?.visible.map(({ name }) => name))];
  if (engine === "clickhouse")
    scope.scalars = [...new Set(levels.flatMap(({ scalars }) => scalars))];

  const shadowed = new Set<string>();
  let current: {
    parsed: Parsed;
    segment: Segment;
    group: number;
  } | null = null;
  let allTarget: Binding | null = null;

  for (let q = 0; q < levels.length; q++) {
    const { group, segments, anchor, inBody, visible } = levels[q];
    const position = anchor >= 0 ? tokens[anchor].from : pos;
    // A CTE body sees no bindings of the query it belongs to.
    if (inBody >= 0) {
      if (q === 0) return finish();
      break;
    }
    const segment = segmentAt(segments, position);
    if (!segment) {
      if (q === 0) return finish();
      break;
    }
    const parsed = bindingsOf(statement, segment, visible, engine, project);
    if (q === 0) {
      current = { parsed, segment, group };
      for (const s of segments) {
        const other =
          s === segment
            ? parsed
            : bindingsOf(statement, s, visible, engine, project);
        if (other.target) {
          allTarget = other.target;
          break;
        }
      }
    } else {
      // An outer block: visible from a PostgreSQL correlated subquery, but
      // not from a derived table in its FROM, nor on ClickHouse at all.
      if (engine === "clickhouse" || parsed.derived.has(anchor)) break;
    }
    for (const binding of parsed.bindings) {
      if (binding.name && shadowed.has(binding.name)) continue;
      scope.bindings.push(binding);
    }
    for (const binding of parsed.bindings) shadowed.add(binding.name);
  }
  return finish();

  function finish(): CompletionAnalysis {
    if (!current) return result;
    scope.target = allTarget;
    scope.using = new Set(current.parsed.using);
    context.mode = modeAt(chainStart);
    if (!inComment && around[0] === current.group) {
      const { bindings, ends, unsafe } = current.parsed;
      const site = productivitySite(
        doc,
        pos,
        context,
        current.segment.items.map((i) => tokens[i]),
        bindings,
        ends,
        scope.ctes,
        unsafe,
      );
      if (site) result.site = site;
    }
    return result;
  }

  function modeAt(chain: number): CompletionRequestContext["mode"] {
    const { segment, group } = current!;
    const innermost = around[0];
    const previous = tokens[chain - 1];
    if (previous?.text === "::") return "type";
    if (
      previous?.keyword === "as" &&
      innermost >= 0 &&
      tokens[innermost - 1]?.keyword === "cast"
    )
      return "type";
    // The cursor's position on the block's own level: the item there, or
    // the last one before it.
    const anchor = anchorIn(group);
    const items = segment.items;
    const limit =
      anchor >= 0 ? tokens[anchor].from : (tokens[chain]?.from ?? pos);
    const earlier = items.filter(
      (index) => tokens[index].to <= limit && index !== anchor,
    );
    let clause = "";
    for (const index of earlier) {
      const token = tokens[index];
      if (token.keyword === "join")
        clause = tokens[index - 1]?.keyword === "array" ? "arrayjoin" : "join";
      else if (CLAUSES.has(token.keyword) && token.kind === "word")
        clause = token.keyword === "distinct" ? clause : token.keyword;
    }
    const last = tokens[earlier[earlier.length - 1]];
    if (anchor >= 0) {
      const opener = tokens[earlier[earlier.length - 1]];
      if (clause === "into" || opener?.keyword === "conflict")
        return "targetColumn";
      if (clause === "values") return "none";
      return EXPRESSION_CLAUSES.has(clause) ? "expression" : "none";
    }
    switch (clause) {
      case "from":
      case "join":
      case "update":
      case "into":
      case "table":
        if (
          last?.keyword === clause ||
          (clause === "from" && last?.text === ",") ||
          ["lateral", "only"].includes(last?.keyword ?? "")
        )
          return "relation";
        return "none";
      case "set":
        if (!allTarget) return "none";
        return last?.keyword === "set" || last?.text === ","
          ? "targetColumn"
          : "expression";
      case "select":
        return last?.keyword === "as" ? "none" : "expression";
      default:
        return EXPRESSION_CLAUSES.has(clause) ? "expression" : "none";
    }
  }
}

/**
 * The binding a qualifier names: an alias, or an unaliased relation by its
 * own name or `schema.name`. A table hidden behind an alias is not found by
 * its name, as the server would not find it either.
 */
export function bindingFor(
  scope: CompletionScope,
  qualifier: string[],
): Binding | null {
  if (qualifier.length === 1)
    return scope.bindings.find(({ name }) => name === qualifier[0]) ?? null;
  return (
    scope.bindings.find(
      (binding) =>
        !binding.aliased &&
        binding.parts.length === qualifier.length &&
        binding.parts.every((part, i) => part === qualifier[i]),
    ) ?? null
  );
}

export interface RelationReference {
  parts: string[];
  from: number;
  to: number;
}

/** A complete physical relation at the caret, never a prefix or a column. */
export function relationReferenceAt(
  doc: string,
  pos: number,
  engine: Engine,
): RelationReference | null {
  const bounds = statementBounds(doc, pos, engine);
  if (bounds.to - bounds.from > MAX_STATEMENT_LENGTH) return null;
  const tokens = tokenize(doc, bounds.from, bounds.to, engine, -1);
  // Prefer a name starting here, then a name ending here (caret at its end).
  let index = tokens.findIndex((t) => t.from <= pos && pos < t.to);
  if (index < 0 || !isName(tokens[index]))
    index = tokens.findIndex((t) => isName(t) && t.to === pos);
  if (index < 0 || !isName(tokens[index]) || !tokens[index].closed) return null;
  let first = index,
    last = index;
  while (tokens[first - 1]?.text === "." && isName(tokens[first - 2]))
    first -= 2;
  while (tokens[last + 1]?.text === "." && isName(tokens[last + 2])) last += 2;
  const chain = tokens.slice(first, last + 1).filter(isName);
  if (chain.some((t) => !t.closed)) return null;
  const probe = tokens[first].from + 1;
  const { context, scope } = analyzeCompletion(doc, probe, engine);
  if (context.partial) return null;
  const parts = chain.map((t) => t.value);
  if (context.mode === "relation") {
    const matches = scope.bindings.filter(
      (b) =>
        b.parts.length === parts.length &&
        b.parts.every((p, i) => p === parts[i]),
    );
    if (!matches.length || matches.some((b) => b.kind !== "relation"))
      return null;
    return { parts, from: tokens[first].from, to: tokens[last].to };
  }
  // Only the qualifier of alias.column / schema.table.column navigates.
  const wildcard =
    tokens[last + 1]?.text === "." && tokens[last + 2]?.text === "*";
  if (
    context.mode !== "expression" ||
    (!wildcard && (index === last || chain.length < 2))
  )
    return null;
  const qualifier = wildcard ? parts : parts.slice(0, -1);
  const matches = scope.bindings.filter((b) =>
    qualifier.length === 1
      ? b.name === qualifier[0]
      : !b.aliased &&
        b.parts.length === qualifier.length &&
        b.parts.every((p, i) => p === qualifier[i]),
  );
  if (matches.length !== 1 || matches[0].kind !== "relation") return null;
  return {
    parts: matches[0].parts,
    from: tokens[first].from,
    to: tokens[wildcard ? last : last - 2].to,
  };
}
