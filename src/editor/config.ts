import { expandTemplate } from "./liveTemplates";
import { builtinCallHighlight } from "./builtinCallHighlight";
import { queryErrorField } from "./queryError";
import { sqlEntryHint } from "../platform/shortcutLabels";
import { executedStatementField } from "./executedStatement";
import {
  Compartment,
  EditorState,
  type Extension,
  type TransactionSpec,
} from "@codemirror/state";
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
  insertCompletionText,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type Completion,
  type CompletionContext,
  type CompletionSource,
} from "@codemirror/autocomplete";
import {
  dialectFor,
  inCommentOrLiteral,
  localCompletionSource,
} from "./sqlDialects";
import type { Engine } from "../connections/types";
import {
  MAX_RELATION_OPTIONS,
  type CatalogRequest,
  type ColumnHint,
  type RelationHint,
} from "../metadata/completionCatalog";
import {
  bindingFor,
  type Binding,
  type CompletionRequestContext,
  type CompletionScope,
} from "./completionContext";
import {
  analyzeCompletionAt,
  completionDocumentField,
} from "./completionDocument";
import { enumOptions } from "./enumCompletion";
import { joinOptions } from "./joinCompletion";
import { aliasFor } from "./projectionSql";
import { applyIdentifier } from "./completionApply";
import type { CompletionLoader } from "../metadata/useConsoleMetadata";
import { tags } from "@lezer/highlight";

// Colours come from the page's tokens, so this one theme serves all palettes;
// what differs between them — the dark flag, the size, wrapping — is held in
// `editorAppearance` below.
const theme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--editor)",
    color: "var(--text)",
  },
  ".cm-scroller": {
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
    lineHeight: "1.75",
    overflow: "auto",
    overscrollBehavior: "contain",
  },
  ".cm-content": { padding: "20px 0", caretColor: "var(--accent)" },
  ".cm-line": { padding: "0 20px 0 12px" },
  ".cm-gutters": {
    backgroundColor: "var(--line-number-bg, var(--editor))",
    color: "var(--muted)",
    border: "none",
    padding: "0 6px 0 14px",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line)",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--active-line)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  // The base theme colours the selection per light/dark at exactly these
  // specificities, and this theme is mounted after it, so these win in
  // both. CodeMirror marks light and dark with generated classes, never
  // `cm-dark`, which is why a rule written against that never applied.
  "& .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--editor-selection)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-sql-builtin": { color: "var(--accent)" },
  ".cm-searchMatch": { backgroundColor: "var(--selection)" },
  "&.cm-focused .cm-matchingBracket": {
    outline: "1px solid var(--accent)",
    backgroundColor: "var(--selection)",
  },
  ".cm-selectionMatch": { boxShadow: "inset 0 -2px var(--accent)" },
  ".cm-searchMatch.cm-searchMatch-selected": {
    outline: "2px solid var(--accent)",
    outlineOffset: "-1px",
  },
  ".cm-search button": { cursor: "pointer", padding: "2px 6px" },
  ".cm-search input[type=checkbox]": { accentColor: "var(--accent)" },
  ".cm-panels": {
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    borderColor: "var(--border)",
  },
  ".cm-textfield, .cm-button": {
    background: "var(--editor)",
    color: "var(--text)",
    border: "1px solid var(--control-border)",
    borderRadius: "4px",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-placeholder": { color: "var(--muted)" },
  ".cm-tooltip": {
    boxShadow: "var(--menu-shadow)",
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    animation: "ui-fade-in var(--motion-fast) var(--motion-ease)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
    fontSize: "12px",
    maxHeight: "16em",
    overscrollBehavior: "contain",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    padding: "2px 8px",
    display: "flex",
    alignItems: "baseline",
    gap: "4px",
    transition: "background-color var(--motion-fast) var(--motion-ease)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--selection)",
    color: "var(--text)",
  },
  ".cm-completionDetail": {
    color: "var(--muted)",
    fontStyle: "normal",
    marginLeft: "auto",
    paddingLeft: "1em",
  },
  ".cm-completionMatchedText": {
    textDecoration: "none",
    color: "var(--accent)",
  },
  ".cm-completionIcon-property:after": { content: "'·'" },
  ".cm-completionIcon-variable:after": { content: "'v'" },
  ".cm-completionIcon-function:after": { content: "'ƒ'" },
  ".cm-completionIcon-type:after": { content: "'T'" },
  ".cm-completionIcon-table:after": { content: "'▦'" },
  ".cm-completionIcon-view:after": { content: "'◫'" },
  ".cm-completionIcon-namespace:after": { content: "'▢'" },
  ".cm-completionIcon-keyword:after": { content: "'k'" },
});
const highlight = HighlightStyle.define([
  { tag: tags.typeName, color: "var(--syntax-number)" },
  {
    tag: [tags.standard(tags.name), tags.function(tags.variableName)],
    color: "var(--accent)",
  },
  { tag: tags.keyword, color: "var(--syntax-keyword)" },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--syntax-string)",
  },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [tags.operator, tags.punctuation], color: "var(--secondary)" },
]);

export const templateKeys = new Compartment();
export function templateBindings(engine: Engine, readOnly: boolean) {
  return keymap.of([{ key: "Tab", run: expandTemplate(engine, readOnly) }]);
}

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

/**
 * The columns of a binding: a table or view from the catalog; a CTE or
 * derived table from its column list, or else the names its SELECT states
 * and the catalog columns its stars stand for — each name once. Never the
 * catalog columns of a table that merely shares a CTE's name.
 */
async function columnsOf(
  catalog: CatalogRequest,
  binding: Binding | null,
): Promise<ColumnHint[] | null> {
  if (!binding) return null;
  if (binding.kind === "relation") {
    const relation = await catalog.resolve(binding.parts);
    return relation ? catalog.columns(relation) : null;
  }
  if (binding.columnList)
    return unambiguousColumns(
      binding.columnList.map((name) => ({ name, type: "" })),
    );
  if (!binding.projection) return null;
  const found: ColumnHint[] = [];
  for (const item of binding.projection.items) {
    if ("name" in item) found.push({ name: item.name, type: "" });
    else {
      const expanded = await Promise.all(
        item.star.map((source) => columnsOf(catalog, source)),
      );
      if (expanded.some((columns) => columns === null)) return null;
      const merged = new Set(
        item.star.length === 2
          ? (item.using ?? []).filter((name) =>
              expanded.every((columns) =>
                columns!.some((column) => column.name === name),
              ),
            )
          : [],
      );
      const seenInStar = new Set<string>();
      for (const columns of expanded)
        for (const column of columns!) {
          if (merged.has(column.name) && seenInStar.has(column.name)) continue;
          found.push(column);
          seenInStar.add(column.name);
        }
    }
  }
  return unambiguousColumns(found);
}

/** A derived relation can expose a name twice, but SQL cannot resolve it. */
function unambiguousColumns(columns: ColumnHint[]): ColumnHint[] {
  const counts = new Map<string, number>();
  for (const { name } of columns) counts.set(name, (counts.get(name) ?? 0) + 1);
  return columns.filter(({ name }) => counts.get(name) === 1);
}

const sameRelation = (a: RelationHint | null, b: RelationHint | null) =>
  !!a && !!b && a.namespace === b.namespace && a.name === b.name;

function relationMatch(prefix: string) {
  const folded = prefix.toLowerCase();
  const ascii = /^[\x00-\x7f]*$/;
  const asciiPrefix = ascii.test(prefix);
  return (name: string) => {
    if (!prefix || name === prefix) return 0;
    if (name.startsWith(prefix)) return 1;
    const lower = name.toLowerCase();
    if (lower === folded) return 0;
    if (lower.startsWith(folded)) return 2;
    // Let CodeMirror do character-wise Unicode case matching itself.
    if (!asciiPrefix || !ascii.test(name)) return 3;
    if (prefix.length === 1) return -1;
    let from = 0;
    for (const letter of folded) {
      const match = lower.indexOf(letter, from);
      if (match < 0) return -1;
      from = match + 1;
    }
    return 3;
  };
}

async function relationOptions(
  request: CompletionRequestContext,
  scope: CompletionScope,
  catalog: CatalogRequest,
  aliases?: { used: string[]; apply: (text: string) => Completion["apply"] },
): Promise<Completion[] | null> {
  if (request.qualifier.length > 1) return null;
  const rank = relationMatch(request.prefix);
  const qualified = request.qualifier.length === 1;
  const ctes = new Set(qualified ? [] : scope.ctes);
  const [relations, namespaces] = qualified
    ? [await catalog.relationsIn(request.qualifier[0]!), []]
    : await Promise.all([
        catalog.visibleRelations((name) => !ctes.has(name) && rank(name) >= 0),
        catalog.namespaces(),
      ]);
  type Match = { name: string; source: RelationHint | "cte" | "namespace" };
  const ranked: Match[][] = [[], [], [], []];
  let matches = 0;
  function collect(name: string, source: Match["source"]) {
    const score = rank(name);
    if (score < 0) return;
    matches++;
    const bucket = ranked[score]!;
    if (bucket.length < MAX_RELATION_OPTIONS) bucket.push({ name, source });
  }
  for (const name of ctes) collect(name, "cte");
  for (const name of namespaces) collect(name, "namespace");
  for (const relation of relations) collect(relation.name, relation);
  if (matches > MAX_RELATION_OPTIONS) catalog.reasons.add("matches");
  const matchesShown = ranked.flat().slice(0, MAX_RELATION_OPTIONS);
  const options: Completion[] = matchesShown.map(({ name, source }) => ({
    label: name,
    type:
      source === "cte"
        ? "table"
        : source === "namespace"
          ? "namespace"
          : source.kind,
    detail:
      source === "cte"
        ? "CTE"
        : source === "namespace"
          ? undefined
          : describe(source.kind, source.namespace),
    apply: applied(request, name),
    boost: source === "cte" ? 1 : undefined,
  }));
  if (aliases && !catalog.reasons.size) {
    for (const { name, source } of matchesShown) {
      if (options.length >= MAX_RELATION_OPTIONS) break;
      if (typeof source === "string") continue;
      const suffix = " AS " + aliasFor(name, aliases.used);
      options.push({
        label: name + suffix,
        type: source.kind,
        boost: -5,
        apply: aliases.apply(applyIdentifier(request, name) + suffix),
      });
    }
  }
  return options;
}

/**
 * Columns of the relations the block actually names. A name two of them
 * share is offered qualified — `o.id`, `u.id` — and never bare, unless a
 * USING merged it into one.
 */
async function expressionOptions(
  request: CompletionRequestContext,
  scope: CompletionScope,
  catalog: CatalogRequest,
): Promise<Completion[] | null> {
  const column = (binding: Binding, found: ColumnHint): Completion => ({
    label: found.name,
    type: "property",
    detail: describe(found.type, binding.name),
    apply: applied(request, found.name),
    boost: 1,
  });
  if (request.qualifier.length) {
    let binding = bindingFor(scope, request.qualifier);
    if (!binding && request.qualifier.length > 1) {
      const wanted = await catalog.resolve(request.qualifier);
      for (const candidate of scope.bindings)
        if (
          !candidate.aliased &&
          candidate.kind === "relation" &&
          sameRelation(await catalog.resolve(candidate.parts), wanted)
        ) {
          binding = candidate;
          break;
        }
    }
    const found = await columnsOf(catalog, binding);
    return found && found.map((item) => column(binding!, item));
  }
  const sources = await Promise.all(
    scope.bindings.map(async (binding) => ({
      binding,
      columns: await columnsOf(catalog, binding),
    })),
  );
  const uncertain = sources.some(({ columns }) => columns === null);
  const count = new Map<string, number>();
  for (const { columns } of sources)
    for (const name of new Set((columns ?? []).map(({ name }) => name)))
      count.set(name, (count.get(name) ?? 0) + 1);
  const options: Completion[] = [
    ...scope.bindings
      .filter((binding) => binding.name)
      .map((binding) => ({
        label: binding.name,
        type: "variable",
        detail: binding.parts.join(".") || binding.kind,
        apply: applied(request, binding.name),
        boost: 2,
      })),
    // ClickHouse's `WITH expression AS name`: a name, of no known type.
    ...scope.scalars.map((name) => ({
      label: name,
      type: "variable",
      detail: "WITH",
      apply: applied(request, name),
      boost: 2,
    })),
  ];
  const bare = new Set<string>();
  for (const { binding, columns } of sources)
    for (const found of columns ?? []) {
      const name = found.name;
      const mergedByUsing =
        !uncertain &&
        scope.bindings.length === 2 &&
        count.get(name) === 2 &&
        scope.using.has(name);
      if (uncertain || ((count.get(name) ?? 0) > 1 && !mergedByUsing)) {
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
 * Whether the statement around the cursor still reads as it did when the
 * attempt began, apart from the name being typed. Anything else — a CTE's
 * projection edited while its columns were being read — makes the list an
 * answer about text that is gone.
 */
function unchanged(
  context: CompletionContext,
  request: CompletionRequestContext,
): boolean {
  const then = context.state.doc;
  const now = context.view?.state.doc;
  if (!now || now === then) return true;
  const shift = now.length - then.length;
  return (
    now.sliceString(request.statementFrom, request.replaceFrom) ===
      then.sliceString(request.statementFrom, request.replaceFrom) &&
    now.sliceString(request.replaceTo + shift, request.statementTo + shift) ===
      then.sliceString(request.replaceTo, request.statementTo)
  );
}

/**
 * Tables, views and columns from the catalog, for the clause and scope the
 * cursor is in. Keywords are a source of their own and never wait on this
 * one, so a slow catalog delays only the names it is reading — and for no
 * more than the catalog's deadline. `current` says whether the editor still
 * completes from this source once the reads settle: a list read for a tab,
 * engine, route, database or path the editor has since left is dropped.
 */
function hintSource(
  engine: Engine,
  loader: CompletionLoader,
  current: (context: CompletionContext) => boolean,
): CompletionSource {
  return async (context) => {
    if (inCommentOrLiteral(context.state, context.pos, engine)) return null;
    const {
      context: request,
      scope,
      site,
    } = analyzeCompletionAt(context.state, context.pos, engine);
    if (request.partial) {
      const hints = await loader();
      if (hints?.engine === engine) {
        const catalog = hints.request({ explicit: context.explicit });
        catalog.reasons.add("statement");
        catalog.finish();
      }
      return null;
    }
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
    const catalog = hints.request({ explicit: context.explicit });
    const guardedApply = (text: string): Completion["apply"] => {
      if (!context.view) return text;
      return (view, _completion, from, to) => {
        if (
          view !== context.view ||
          !view.dom.isConnected ||
          !current(context) ||
          catalog.current?.() === false ||
          view.state.doc !== context.state.doc ||
          !view.state.selection.eq(context.state.selection)
        )
          return;
        view.dispatch(insertCompletionText(view.state, text, from, to));
      };
    };
    // CodeMirror normally applies a completion at every cursor. Only the
    // current block's bindings were verified.
    const singleCursor =
      context.state.selection.ranges.length === 1 &&
      context.state.selection.main.empty;
    const value =
      singleCursor &&
      engine === "postgresql" &&
      site?.kind === "value" &&
      !request.quote &&
      context.pos === request.replaceTo &&
      (context.explicit || !!request.prefix);
    const join =
      singleCursor &&
      site?.kind === "join" &&
      context.pos === request.replaceTo &&
      !/^(true|false|null)$/i.test(request.prefix);
    let options: Completion[] | null;
    try {
      options =
        request.mode === "relation"
          ? await relationOptions(
              request,
              scope,
              catalog,
              singleCursor && context.explicit && site?.kind === "alias"
                ? {
                    used: site.used,
                    apply: guardedApply,
                  }
                : undefined,
            )
          : request.mode === "targetColumn"
            ? await columnsOf(catalog, scope.target).then(
                (found) =>
                  found &&
                  found.map((item) => ({
                    label: item.name,
                    type: "property",
                    detail: describe(item.type, scope.target!.name),
                    apply: applied(request, item.name),
                  })),
              )
            : await expressionOptions(request, scope, catalog);
      if (value && !context.aborted && current(context)) {
        const literals = await enumOptions(
          site,
          catalog,
          request.prefix,
          guardedApply,
        );
        if (literals.length)
          options = [
            ...literals,
            ...(options ?? []).map((option) => ({
              ...option,
              boost: Math.min(-1, option.boost ?? 0),
            })),
          ];
      }
      if (
        join &&
        !context.aborted &&
        current(context) &&
        !catalog.reasons.size
      ) {
        const predicates = await joinOptions(engine, site, catalog);
        if (predicates.length) {
          const separator = /\w/.test(
            context.state.sliceDoc(request.replaceTo, request.replaceTo + 1),
          )
            ? " "
            : "";
          options = [
            ...(options ?? []),
            ...predicates.map((option) => ({
              ...option,
              apply: guardedApply(option.label + separator),
            })),
          ];
        }
      }
    } finally {
      catalog.finish();
    }
    if (
      !options ||
      context.aborted ||
      !current(context) ||
      !unchanged(context, request)
    )
      return null;
    return {
      from: request.replaceFrom,
      to: request.replaceTo,
      options,
      // Relation options are capped and filtered by the current token.
      validFor:
        value || join || request.mode === "relation"
          ? undefined
          : request.quote
            ? insideQuotes[request.quote]
            : names,
    };
  };
}

/** One engine's language with its local words, and no catalog behind it. */
function languageOf(engine: Engine): Extension {
  let extension = hintless.get(engine);
  if (!extension) {
    const { language } = dialectFor(engine);
    extension = [
      completionDocumentField,
      builtinCallHighlight(engine),
      new LanguageSupport(language, [
        language.data.of({ autocomplete: localCompletionSource(engine) }),
      ]),
    ];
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
    const built: Extension = [
      languageOf(engine),
      dialectFor(engine).language.data.of({
        autocomplete: hintSource(
          engine,
          loader,
          ({ view }) => !view || sqlLanguage.get(view.state) === built,
        ),
      }),
    ];
    extension = built;
    loaders.set(loader, extension);
  }
  return extension;
}

export interface EditorAppearance {
  resolvedTheme: "dark" | "light" | "umber";
  /** Whole pixels, already validated by the preferences. */
  fontSize: number;
  lineWrapping: boolean;
}

const DEFAULT_APPEARANCE: EditorAppearance = {
  resolvedTheme: "dark",
  fontSize: 13,
  lineWrapping: false,
};

/**
 * How the editor looks, apart from what it edits: held in a compartment of
 * its own, independent of `sqlLanguage`, so a setting reconfigures the open
 * view without a new state, a new language or a read of the catalog.
 */
export const editorAppearance = new Compartment();
const appearances = new Map<string, Extension>();

/** Built once per appearance, so asking again is the extension installed. */
export function editorAppearanceFor(appearance: EditorAppearance): Extension {
  const { resolvedTheme, fontSize, lineWrapping } = appearance;
  const key = `${resolvedTheme}:${fontSize}:${lineWrapping}`;
  let extension = appearances.get(key);
  if (!extension) {
    extension = [
      EditorView.theme(
        { "&": { fontSize: `${fontSize}px` } },
        { dark: resolvedTheme !== "light" },
      ),
      lineWrapping ? EditorView.lineWrapping : [],
    ];
    appearances.set(key, extension);
  }
  return extension;
}

/**
 * The transaction that brings a tab's state to an appearance, or null when
 * it already has it. It changes no text and records no undo step.
 */
export function appearanceChange(
  state: EditorState,
  appearance: EditorAppearance,
): TransactionSpec | null {
  const wanted = editorAppearanceFor(appearance);
  return editorAppearance.get(state) === wanted
    ? null
    : { effects: editorAppearance.reconfigure(wanted) };
}

export function createSqlState(
  doc = "",
  appearance: EditorAppearance = DEFAULT_APPEARANCE,
): EditorState {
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
      editorAppearance.of(editorAppearanceFor(appearance)),
      placeholder(sqlEntryHint()),
      EditorView.contentAttributes.of({
        "aria-label": "SQL editor",
        spellcheck: "false",
      }),
      templateKeys.of(templateBindings("postgresql", false)),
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

/** Loader identity includes the engine, route, database, path and catalog generation. */
export function captureEdit(
  view: EditorView,
  owner: () => string,
  loader: () => CompletionLoader | null | undefined,
): () => boolean {
  const { doc, selection } = view.state;
  const tab = owner(),
    source = loader();
  return () =>
    view.dom.isConnected &&
    owner() === tab &&
    loader() === source &&
    view.state.doc === doc &&
    view.state.selection.eq(selection);
}
