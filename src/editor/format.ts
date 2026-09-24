import { clickhouse, formatDialect, postgresql } from "sql-formatter";
import { isolateHistory } from "@codemirror/commands";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { Engine } from "../connections/types";

/**
 * ⌥⌘L, DataGrip's Reformat Code, for the selection or — with nothing
 * selected — the whole tab. Loaded only when first asked for: the formatter
 * is larger than the editor, and most sessions never format anything.
 *
 * Keywords keep the case they were typed in; only layout changes. Text the
 * formatter cannot parse is left exactly as it was, and the reason returned.
 */
export function formatSql(
  state: EditorState,
  engine: Engine | undefined,
): { change: TransactionSpec } | { error: string } | null {
  const main = state.selection.main;
  const from = main.empty ? 0 : main.from;
  const to = main.empty ? state.doc.length : main.to;
  const text = state.sliceDoc(from, to);
  if (!text.trim()) return null;
  let formatted: string;
  try {
    formatted = formatDialect(text, {
      dialect: engine === "clickhouse" ? clickhouse : postgresql,
      tabWidth: 2,
      keywordCase: "preserve",
      linesBetweenQueries: 1,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : "";
    return { error: `Could not format this SQL. ${reason}`.trim() };
  }
  // A whole document keeps a trailing newline if it had one.
  if (main.empty && text.endsWith("\n")) formatted += "\n";
  if (formatted === text) return null;
  return {
    change: {
      changes: { from, to, insert: formatted },
      selection: main.empty
        ? { anchor: Math.min(main.head, formatted.length) }
        : { anchor: from, head: from + formatted.length },
      scrollIntoView: true,
      userEvent: "input.format",
      // Its own step of undo, never merged into the typing just before it.
      annotations: isolateHistory.of("full"),
    },
  };
}
