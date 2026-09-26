import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  captureFormat,
  formatChange,
  type FormatOutcome,
} from "./formatSelection";
import { formatSqlText } from "./formatText";

/** Synchronous entry point for non-UI consumers. The app uses formatClient. */
export function formatSql(
  state: EditorState,
  engine: Engine | undefined,
): FormatOutcome {
  const captured = captureFormat(state);
  return captured
    ? formatChange(captured, formatSqlText(captured.text, engine))
    : null;
}
