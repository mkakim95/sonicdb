import { queryErrorField } from "./queryError";
import { executedStatementField } from "./executedStatement";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
  placeholder,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  LanguageSupport,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  HighlightStyle,
} from "@codemirror/language";
import {
  search,
  searchKeymap,
  highlightSelectionMatches,
} from "@codemirror/search";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type Completion,
  type CompletionSource,
} from "@codemirror/autocomplete";
import {
  dialectFor,
  inCommentOrLiteral,
  localCompletionSource,
} from "./sqlDialects";
import type { Engine } from "../connections/types";
import {
  namespacesOf,
  relationsIn,
  resolveRelation,
  visibleRelations,
  type RelationHint,
} from "../metadata/completion";
import {
  analyzeCompletion,
  bindingFor,
  type Binding,
  type CompletionRequestContext,
  type CompletionScope,
} from "./completionContext";
import { applyIdentifier } from "./completionApply";
import type {
  CompletionConfig,
  CompletionLoader,
} from "../metadata/useConsoleMetadata";
import { tags } from "@lezer/highlight";

const theme = EditorView.theme(
  {
    "&": {
      height: "100%",
      fontSize: "13px",
      backgroundColor: "var(--editor)",
      color: "var(--text)",
    },
    ".cm-scroller": {
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      lineHeight: "1.75",
      overflow: "auto",
    },
    ".cm-content": { padding: "20px 0", caretColor: "var(--accent)" },
    ".cm-line": { padding: "0 20px 0 12px" },
    ".cm-gutters": {
      backgroundColor: "var(--editor)",
      color: "var(--muted)",
      border: "none",
      padding: "0 6px 0 14px",
    },
    ".cm-activeLine": {
      backgroundColor: "var(--editor-active-line)",
    },
    ".cm-activeLineGutter": { backgroundColor: "var(--active-line)" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
    "&.cm-dark .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--editor-selection)",
    },
    "&.cm-dark.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
      { backgroundColor: "var(--editor-selection)" },
    ".cm-searchMatch": { backgroundColor: "var(--selection)" },
    ".cm-panels": {
      backgroundColor: "var(--surface)",
      color: "var(--text)",
      borderColor: "var(--border)",
    },
    ".cm-textfield, .cm-button": {
      background: "var(--editor)",
      color: "var(--text)",
      border: "1px solid var(--border)",
      borderRadius: "4px",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-placeholder": { color: "var(--muted)" },
    ".cm-tooltip": {
      backgroundColor: "var(--surface)",
      color: "var(--text)",
      border: "1px solid var(--border)",
      borderRadius: "4px",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul": {
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      fontSize: "12px",
      maxHeight: "16em",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 8px" },
    ".cm-tooltip-autocomplete ul li[aria-selected]": {
      backgroundColor: "var(--selection)",
      color: "var(--text)",
    },
    ".cm-completionDetail": {
      color: "var(--muted)",
      fontStyle: "normal",
      marginLeft: "1.5em",
    },
    ".cm-completionMatchedText": {
      textDecoration: "none",
      color: "var(--accent)",
    },
    ".cm-completionIcon-table:after": { content: "'▦'" },
    ".cm-completionIcon-view:after": { content: "'◫'" },
    ".cm-completionIcon-namespace:after": { content: "'▢'" },
    ".cm-completionIcon-keyword:after": { content: "'k'" },
  },
  { dark: true },
);
const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--syntax-keyword)" },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--syntax-string)",
  },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [tags.operator, tags.punctuation], color: "var(--secondary)" },
]);

/**
 * The SQL language is held in a compartment of its own, because what it
 * completes depends on the database the tab runs in — which is chosen after
 * the document exists, and can change while it is open.
 */
export const sqlLanguage = new Compartment();
const hintless = new Map<Engine, Extension>();
const configured = new Map<Engine, WeakMap<CompletionLoader, Extension>>();

const names = /^[\p{L}\p{N}_$]*$/u;
const insideQuotes = { '"': /^[^"]*$/, "`": /^[^`]*$/ };

/** What the context's own apply would insert, when that is not the label. */
function applied(
  request: CompletionRequestContext,
  name: string,
): string | undefined {
  const text = applyIdentifier(request, name);
  return text === name ? undefined : text;
}

const describe = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(" · ");

/** The columns of a binding that names a table or view the catalog knows. */
async function columnsOf(
  hints: CompletionConfig,
  binding: Binding | null,
): Promise<Completion[] | null> {
  if (!binding || binding.kind !== "relation") return null;
  const relation = resolveRelation(hints.schemaInfo, binding.parts);
  return relation ? hints.columns(relation) : null;
}

function relationOptions(
  request: CompletionRequestContext,
  scope: CompletionScope,
  hints: CompletionConfig,
): Completion[] | null {
  const schema = hints.schemaInfo;
  const option = (relation: RelationHint): Completion => ({
    label: relation.name,
    type: relation.kind,
    detail: describe(relation.kind, relation.namespace),
    apply: applied(request, relation.name),
  });
  if (request.qualifier.length === 1) {
    const found = relationsIn(schema, request.qualifier[0]);
    return found.length ? found.map(option) : null;
  }
  if (request.qualifier.length) return null;
  return [
    ...scope.ctes.map((name) => ({
      label: name,
      type: "table",
      detail: "CTE",
      apply: applied(request, name),
      boost: 1,
    })),
    ...visibleRelations(schema)
      .filter((relation) => !scope.ctes.includes(relation.name))
      .map(option),
    ...namespacesOf(schema).map((name) => ({
      label: name,
      type: "namespace",
      apply: applied(request, name),
    })),
  ];
}

/**
 * Columns of the relations the block actually names. A name two of them
 * share is offered qualified — `o.id`, `u.id` — and never bare, unless a
 * USING merged it into one.
 */
async function expressionOptions(
  request: CompletionRequestContext,
  scope: CompletionScope,
  hints: CompletionConfig,
): Promise<Completion[] | null> {
  const column = (binding: Binding, found: Completion): Completion => ({
    label: found.label,
    type: "property",
    detail: describe(found.detail, binding.name),
    apply: applied(request, found.label),
    boost: 1,
  });
  if (request.qualifier.length) {
    let binding = bindingFor(scope, request.qualifier);
    if (!binding && request.qualifier.length > 1) {
      const wanted = resolveRelation(hints.schemaInfo, request.qualifier);
      binding =
        (wanted &&
          scope.bindings.find(
            (candidate) =>
              !candidate.aliased &&
              candidate.kind === "relation" &&
              resolveRelation(hints.schemaInfo, candidate.parts) === wanted,
          )) ||
        null;
    }
    const found = await columnsOf(hints, binding);
    return found && found.map((item) => column(binding!, item));
  }
  const sources = await Promise.all(
    scope.bindings.map(async (binding) => ({
      binding,
      columns: (await columnsOf(hints, binding)) ?? [],
    })),
  );
  const count = new Map<string, number>();
  for (const { columns } of sources)
    for (const name of new Set(columns.map(({ label }) => label)))
      count.set(name, (count.get(name) ?? 0) + 1);
  const options: Completion[] = scope.bindings
    .filter((binding) => binding.name)
    .map((binding) => ({
      label: binding.name,
      type: "variable",
      detail: binding.parts.join(".") || binding.kind,
      apply: applied(request, binding.name),
      boost: 2,
    }));
  const bare = new Set<string>();
  for (const { binding, columns } of sources)
    for (const found of columns) {
      const name = found.label;
      if ((count.get(name) ?? 0) > 1 && !scope.using.has(name)) {
        // Inside a quote the user opened, only a bare name can be finished.
        if (request.quote) continue;
        options.push({
          ...column(binding, found),
          displayLabel: `${binding.name}.${name}`,
          apply: applyIdentifier(request, name, binding.name),
        });
      } else if (!bare.has(name)) {
        bare.add(name);
        options.push(column(binding, found));
      }
    }
  return options;
}

/**
 * Tables, views and columns from the catalog, for the clause and scope the
 * cursor is in. Keywords are a source of their own and never wait on this
 * one, so a slow catalog delays only the names it is reading.
 */
function hintSource(
  engine: Engine,
  loader: CompletionLoader,
): CompletionSource {
  return async (context) => {
    if (inCommentOrLiteral(context.state, context.pos, engine)) return null;
    const { context: request, scope } = analyzeCompletion(
      context.state.doc.toString(),
      context.pos,
      engine,
    );
    if (request.mode === "none" || request.mode === "type") return null;
    if (
      !context.explicit &&
      !request.prefix &&
      !request.qualifier.length &&
      !request.quote
    )
      return null;
    const hints = await loader();
    // Hints read for another engine are another server's names.
    if (!hints || hints.engine !== engine || context.aborted) return null;
    const options =
      request.mode === "relation"
        ? relationOptions(request, scope, hints)
        : request.mode === "targetColumn"
          ? await columnsOf(hints, scope.target).then(
              (found) =>
                found &&
                found.map((item) => ({
                  label: item.label,
                  type: "property",
                  detail: describe(item.detail, scope.target!.name),
                  apply: applied(request, item.label),
                })),
            )
          : await expressionOptions(request, scope, hints);
    if (!options || context.aborted) return null;
    return {
      from: request.replaceFrom,
      to: request.replaceTo,
      options,
      validFor: request.quote ? insideQuotes[request.quote] : names,
    };
  };
}

/** One engine's language with its local words, and no catalog behind it. */
function languageOf(engine: Engine): Extension {
  let extension = hintless.get(engine);
  if (!extension) {
    const { language } = dialectFor(engine);
    extension = new LanguageSupport(language, [
      language.data.of({ autocomplete: localCompletionSource(engine) }),
    ]);
    hintless.set(engine, extension);
  }
  return extension;
}

/**
 * The language for an engine and a database's hints, built once per pair so
 * asking for the same ones again is recognisably the extension already
 * installed. The engine is always the connection's: a tab with no catalog
 * to read still speaks its server's dialect.
 */
export function sqlLanguageFor(
  engine: Engine,
  loader: CompletionLoader | null,
): Extension {
  if (!loader) return languageOf(engine);
  let loaders = configured.get(engine);
  if (!loaders) {
    loaders = new WeakMap();
    configured.set(engine, loaders);
  }
  let extension = loaders.get(loader);
  if (!extension) {
    extension = [
      languageOf(engine),
      dialectFor(engine).language.data.of({
        autocomplete: hintSource(engine, loader),
      }),
    ];
    loaders.set(loader, extension);
  }
  return extension;
}

export function createSqlState(doc = ""): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      queryErrorField,
      executedStatementField,
      lineNumbers(),
      history(),
      drawSelection(),
      rectangularSelection(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      search({ top: true }),
      highlightSelectionMatches(),
      sqlLanguage.of(languageOf("postgresql")),
      autocompletion({ icons: true }),
      syntaxHighlighting(highlight),
      theme,
      placeholder("Write a SQL query…"),
      EditorView.contentAttributes.of({
        "aria-label": "SQL editor",
        spellcheck: "false",
      }),
      keymap.of([
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        indentWithTab,
      ]),
    ],
  });
}
