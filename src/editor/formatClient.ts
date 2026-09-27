import type { EditorState } from "@codemirror/state";
import type { Engine } from "../connections/types";
import {
  captureFormat,
  formatChange,
  type FormatOutcome,
} from "./formatSelection";
import type { FormatTextResult } from "./formatText";

export interface FormatRequest {
  id: number;
  text: string;
  engine: Engine | undefined;
}
export interface FormatResponse {
  id: number;
  result: FormatTextResult;
}
interface FormatWorker {
  onmessage: ((event: MessageEvent<FormatResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(request: FormatRequest): void;
  terminate(): void;
}
export interface FormatTarget {
  tabId: string;
  state: EditorState;
  engine: Engine | undefined;
}

/** Effects such as completion or error highlights do not invalidate the text. */
export function sameFormatTarget(before: FormatTarget, after: FormatTarget) {
  return (
    before.tabId === after.tabId &&
    before.engine === after.engine &&
    before.state.doc === after.state.doc &&
    before.state.selection.eq(after.state.selection)
  );
}

/** One lazy worker per window; terminating it makes even a busy parser cancellable. */
export function createSqlFormatter(
  createWorker: () => FormatWorker = () =>
    new Worker(new URL("./format.worker.ts", import.meta.url), {
      type: "module",
    }),
) {
  let worker: FormatWorker | null = null;
  let nextId = 0;
  let pending: {
    id: number;
    resolve: (result: FormatTextResult | null) => void;
  } | null = null;

  function stopWorker() {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }
  function cancel() {
    const previous = pending;
    pending = null;
    stopWorker();
    previous?.resolve(null);
  }
  function failed(reason: string) {
    const previous = pending;
    pending = null;
    stopWorker();
    previous?.resolve({ error: `Could not format this SQL. ${reason}`.trim() });
  }
  async function format(
    state: EditorState,
    engine: Engine | undefined,
  ): Promise<FormatOutcome> {
    if (pending) cancel();
    const captured = captureFormat(state);
    if (!captured) return null;
    const id = ++nextId;
    const result = await new Promise<FormatTextResult | null>((resolve) => {
      pending = { id, resolve };
      try {
        if (!worker) {
          const current = createWorker();
          worker = current;
          current.onmessage = ({ data }) => {
            if (worker !== current || pending?.id !== data.id) return;
            const completed = pending;
            pending = null;
            completed.resolve(data.result);
          };
          current.onerror = (event) => {
            if (worker !== current) return;
            event.preventDefault();
            failed(event.message || "The formatter could not start.");
          };
          current.onmessageerror = () => {
            if (worker === current)
              failed("The formatter returned an unreadable result.");
          };
        }
        worker.postMessage({ id, text: captured.text, engine });
      } catch (error) {
        failed(
          error instanceof Error
            ? error.message
            : "The formatter could not start.",
        );
      }
    });
    return result ? formatChange(captured, result) : null;
  }
  return { format, cancel };
}
