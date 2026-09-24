import { queryErrorField } from "./queryError";
import { EditorState } from "@codemirror/state";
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
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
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

export function createSqlState(doc = ""): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      queryErrorField,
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
      sql({ dialect: PostgreSQL }),
      syntaxHighlighting(highlight),
      theme,
      placeholder("Write a SQL query…"),
      EditorView.contentAttributes.of({
        "aria-label": "SQL editor",
        spellcheck: "false",
      }),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        indentWithTab,
      ]),
    ],
  });
}
