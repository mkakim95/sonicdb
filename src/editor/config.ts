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
  type CompletionSource,
} from "@codemirror/autocomplete";
import { sql, PostgreSQL, schemaCompletionSource } from "@codemirror/lang-sql";
import { relationForQualifier } from "../metadata/completion";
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
const hintless = sql({ dialect: PostgreSQL });
const configured = new WeakMap<CompletionLoader, Extension>();
const sources = new WeakMap<CompletionConfig, CompletionSource>();

/**
 * Tables and views, completed from hints read the first time they are asked
 * for. Keywords are a source of their own and never wait on this one, so a
 * slow catalog delays only the names it is reading.
 */
function hintSource(loader: CompletionLoader): CompletionSource {
  return async (context) => {
    const hints = await loader();
    if (!hints || context.aborted) return null;
    const qualified = context.matchBefore(
      /(?:"(?:[^"]|"")*"|[A-Za-z_][\w$]*)\.[A-Za-z_0-9$]*$/,
    );
    if (qualified) {
      const dot = qualified.text.lastIndexOf(".");
      const qualifier = qualified.text.slice(0, dot);
      const relation = relationForQualifier(
        context.state.doc.toString(),
        context.pos,
        qualifier,
        hints.schemaInfo,
      );
      if (relation) {
        const columns = await hints.columns(relation);
        return context.aborted
          ? null
          : { from: qualified.from + dot + 1, options: columns };
      }
    }
    let source = sources.get(hints);
    if (!source) {
      source = schemaCompletionSource({ dialect: PostgreSQL, ...hints });
      sources.set(hints, source);
    }
    return source(context);
  };
}

/**
 * The language for a database's hints, built once per loader so asking for
 * the same database again is recognisably the extension already installed.
 */
export function sqlLanguageFor(loader: CompletionLoader | null): Extension {
  if (!loader) return hintless;
  let extension = configured.get(loader);
  if (!extension) {
    extension = [
      hintless,
      PostgreSQL.language.data.of({ autocomplete: hintSource(loader) }),
    ];
    configured.set(loader, extension);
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
      sqlLanguage.of(hintless),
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
