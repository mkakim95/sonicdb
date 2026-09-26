import { isolateHistory } from "@codemirror/commands";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { FormatTextResult } from "./formatText";

export type FormatOutcome =
  { change: TransactionSpec } | { error: string } | null;

/** Capture immutable text and selection before the worker starts. */
export function captureFormat(state: EditorState) {
  const main = state.selection.main;
  const from = main.empty ? 0 : main.from;
  const to = main.empty ? state.doc.length : main.to;
  const text = state.sliceDoc(from, to);
  return text.trim() ? { main, from, to, text } : null;
}

export function formatChange(
  captured: NonNullable<ReturnType<typeof captureFormat>>,
  result: FormatTextResult,
): FormatOutcome {
  if ("error" in result) return result;
  const { main, from, to, text } = captured;
  let formatted = result.formatted;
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
