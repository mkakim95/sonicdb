import { prepareJsonTree, type JsonTreeNode } from "./jsonTreeSearch";
export { prepareJsonTree } from "./jsonTreeSearch";

export interface JsonPreparationResult {
  nodes: JsonTreeNode[] | null;
  error?: string;
}
export interface JsonPreparationRequest {
  id: number;
  text: string;
}
export interface JsonPreparationResponse {
  id: number;
  result: JsonPreparationResult;
  done?: boolean;
}
interface JsonWorker {
  onmessage: ((event: MessageEvent<JsonPreparationResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(request: JsonPreparationRequest): void;
  terminate(): void;
}

/** An inspector owns one lazy reusable worker, terminating busy work on cancellation. */
export function createJsonPreparer(
  createWorker: () => JsonWorker = () =>
    new Worker(new URL("./jsonPreparation.worker.ts", import.meta.url), {
      type: "module",
    }),
) {
  let worker: JsonWorker | null = null;
  let nextId = 0;
  let pending: {
    id: number;
    nodes: JsonTreeNode[];
    resolve: (result: JsonPreparationResult | null) => void;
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
    previous?.resolve({
      nodes: null,
      error: `Could not prepare JSON. ${reason}`.trim(),
    });
  }
  function prepare(text: string): Promise<JsonPreparationResult | null> {
    if (pending) cancel();
    // At most 64 Ki UTF-16 units are parsed inline; large values never fall back inline.
    if (text.length <= 65_536) return Promise.resolve(prepareJsonTree(text));
    const id = ++nextId;
    return new Promise((resolve) => {
      pending = { id, nodes: [], resolve };
      try {
        if (!worker) {
          const current = createWorker();
          worker = current;
          current.onmessage = ({ data }) => {
            if (worker !== current || pending?.id !== data.id) return;
            if (data.result.nodes) pending.nodes.push(...data.result.nodes);
            if (data.done === false) return;
            const completed = pending;
            pending = null;
            completed.resolve(
              data.result.nodes ? { nodes: completed.nodes } : data.result,
            );
          };
          current.onerror = (event) => {
            if (worker !== current) return;
            event.preventDefault();
            failed(event.message || "The JSON worker could not start.");
          };
          current.onmessageerror = () => {
            if (worker === current)
              failed("The JSON worker returned an unreadable result.");
          };
        }
        worker.postMessage({ id, text });
      } catch (error) {
        failed(
          error instanceof Error
            ? error.message
            : "The JSON worker could not start.",
        );
      }
    });
  }
  return { prepare, cancel };
}
