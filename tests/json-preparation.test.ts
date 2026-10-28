import { describe, expect, it } from "vitest";
import {
  createJsonPreparer,
  prepareJsonTree,
  type JsonPreparationRequest,
  type JsonPreparationResponse,
} from "../src/queries/jsonPreparation";

class ControlledWorker {
  onmessage: ((event: MessageEvent<JsonPreparationResponse>) => void) | null =
    null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  sent: JsonPreparationRequest[] = [];
  terminated = false;
  postMessage(request: JsonPreparationRequest) {
    this.sent.push(request);
  }
  terminate() {
    this.terminated = true;
  }
  reply() {
    const request = this.sent.at(-1)!;
    this.onmessage?.({
      data: { id: request.id, result: prepareJsonTree(request.text) },
    } as MessageEvent<JsonPreparationResponse>);
  }
}
const large =
  '{"dup":9007199254740993,"dup":1e400,"\\u0061":true,"2":2,"1":1,"pad":"' +
  "x".repeat(70_000) +
  '"}';
function fixture() {
  const workers: ControlledWorker[] = [];
  const client = createJsonPreparer(() => {
    const worker = new ControlledWorker();
    workers.push(worker);
    return worker;
  });
  return { client, workers };
}
describe("JSON preparation", () => {
  it("prepares small values synchronously without starting a worker", async () => {
    const { client, workers } = fixture();
    expect(
      (await client.prepare('{"a":1}'))?.nodes?.map((n) => n.literal),
    ).toEqual(["", "1"]);
    expect(workers).toHaveLength(0);
    expect(await client.prepare("{")).toEqual({ nodes: null });
  });
  it("defers large parsing and returns only the lexical flat index, reusing its worker", async () => {
    const { client, workers } = fixture();
    const pending = client.prepare(large);
    expect(workers).toHaveLength(1);
    workers[0]!.reply();
    const result = await pending;
    expect(
      result?.nodes?.slice(1, 6).map((n) => [n.keyText, n.literal]),
    ).toEqual([
      ['"dup"', "9007199254740993"],
      ['"dup"', "1e400"],
      ['"\\u0061"', "true"],
      ['"2"', "2"],
      ['"1"', "1"],
    ]);
    expect(Object.keys(result!)).toEqual(["nodes"]);
    const next = client.prepare(large);
    workers[0]!.reply();
    await next;
    expect(workers).toHaveLength(1);
    client.cancel();
  });
  it("settles superseded work, terminates busy parsing, and rejects late replies", async () => {
    const { client, workers } = fixture();
    const old = client.prepare(large);
    const late = workers[0]!.onmessage!;
    const next = client.prepare(large.replace("1e400", "2e400"));
    expect(await old).toBeNull();
    expect(workers[0]!.terminated).toBe(true);
    late({
      data: { id: 1, result: { nodes: null } },
    } as MessageEvent<JsonPreparationResponse>);
    workers[1]!.onmessage?.({
      data: { id: 1, result: { nodes: null } },
    } as MessageEvent<JsonPreparationResponse>);
    workers[1]!.reply();
    expect((await next)?.nodes?.[2]?.literal).toBe("2e400");
    client.cancel();
    expect(workers[1]!.terminated).toBe(true);
  });
  it("publishes only a complete tree after bounded response batches", async () => {
    const { client, workers } = fixture();
    let settled = false;
    const pending = client.prepare(large).then((result) => {
      settled = true;
      return result;
    });
    const nodes = prepareJsonTree(large).nodes!;
    workers[0]!.onmessage!({
      data: { id: 1, result: { nodes: nodes.slice(0, 2) }, done: false },
    } as MessageEvent<JsonPreparationResponse>);
    await Promise.resolve();
    expect(settled).toBe(false);
    workers[0]!.onmessage!({
      data: { id: 1, result: { nodes: nodes.slice(2) }, done: true },
    } as MessageEvent<JsonPreparationResponse>);
    expect((await pending)?.nodes?.map((n) => n.literal)).toEqual([
      "",
      "9007199254740993",
      "1e400",
      "true",
      "2",
      "1",
      '"' + "x".repeat(70_000) + '"',
    ]);
    client.cancel();
  });
  it("cancels a large request when replaced by a small value", async () => {
    const { client, workers } = fixture();
    const old = client.prepare(large);
    expect((await client.prepare("[false]"))?.nodes?.[1]?.literal).toBe(
      "false",
    );
    expect(await old).toBeNull();
    expect(workers[0]!.terminated).toBe(true);
  });
  it("settles worker failures and permits retry without synchronous large parsing", async () => {
    const { client, workers } = fixture();
    const pending = client.prepare(large);
    workers[0]!.onerror!({
      message: "Worker failed",
      preventDefault() {},
    } as ErrorEvent);
    expect(await pending).toEqual({
      nodes: null,
      error: "Could not prepare JSON. Worker failed",
    });
    const next = client.prepare(large);
    workers[1]!.onmessageerror!({} as MessageEvent);
    expect(await next).toHaveProperty("error");
    const unavailable = createJsonPreparer(() => {
      throw new Error("Worker blocked");
    });
    expect(await unavailable.prepare(large)).toEqual({
      nodes: null,
      error: "Could not prepare JSON. Worker blocked",
    });
    const transport = new ControlledWorker();
    transport.postMessage = () => {
      throw new Error("Cannot send JSON");
    };
    expect(
      await createJsonPreparer(() => transport).prepare(large),
    ).toHaveProperty("error");
    expect(transport.terminated).toBe(true);
  });
});
