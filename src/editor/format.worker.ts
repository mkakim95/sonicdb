import { formatSqlText } from "./formatText";
import type { FormatRequest, FormatResponse } from "./formatClient";

// Use the common event shape so the app's DOM TypeScript configuration also
// checks the worker without adding conflicting DOM/WebWorker globals.
const worker = self as unknown as {
  onmessage: ((event: MessageEvent<FormatRequest>) => void) | null;
  postMessage(response: FormatResponse): void;
};
worker.onmessage = ({ data }) => {
  worker.postMessage({
    id: data.id,
    result: formatSqlText(data.text, data.engine),
  });
};
