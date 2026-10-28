import { prepareJsonTree } from "./jsonTreeSearch";
import type {
  JsonPreparationRequest,
  JsonPreparationResponse,
} from "./jsonPreparation";

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<JsonPreparationRequest>) => void) | null;
  postMessage(response: JsonPreparationResponse): void;
};
worker.onmessage = ({ data }) => {
  const result = prepareJsonTree(data.text);
  if (!result.nodes) {
    worker.postMessage({ id: data.id, result });
    return;
  }
  // Bound browser deserialization as well as parsing; publish the tree atomically.
  const batchSize = 2048;
  for (let start = 0; start < result.nodes.length; start += batchSize) {
    worker.postMessage({
      id: data.id,
      result: { nodes: result.nodes.slice(start, start + batchSize) },
      done: start + batchSize >= result.nodes.length,
    });
  }
};
