import { expect, it } from "vitest";
import {
  planWindow,
  WindowCache,
  type WindowRequest,
} from "../src/queries/window";
import type { ResultViewport } from "../src/queries/results";

// Generate only a requested block. A million-row fixture array would hide the
// distinction between backend-owned results and frontend-owned viewport data.
function block(request: WindowRequest): ResultViewport {
  return {
    rowStart: request.rowStart,
    columnStart: request.columnStart,
    rows: Array.from({ length: request.rowCount }, (_, row) =>
      Array.from({ length: request.columnCount }, (_, column) => ({
        text: `r${request.rowStart + row}c${request.columnStart + column}`,
        isNull: false,
        truncated: false,
        encoding: "utf8" as const,
      })),
    ),
  };
}

it("keeps cached result data and transfer size bounded across 1000 distant million-row scroll targets", async () => {
  let calls = 0;
  let maxCells = 0;
  let maxBytes = 0;
  const cache = new WindowCache(async (request) => {
    calls++;
    expect(request.rowCount).toBeLessThanOrEqual(200);
    expect(request.columnCount).toBeLessThanOrEqual(64);
    expect(request.rowCount * request.columnCount).toBeLessThanOrEqual(2048);
    return block(request);
  });
  for (let i = 0; i < 1000; i++) {
    const row = (i * 7919) % 999_970;
    const column = (i * 37) % 990;
    const visible = {
      rowStart: row,
      rowEnd: row + 30,
      columnStart: column,
      columnEnd: column + 10,
    };
    const request = planWindow(visible, 1_000_000, 1000);
    await cache.load(request);
    const data = cache.data!;
    expect(
      data.rows[row - data.rowStart]?.[column - data.columnStart]?.text,
    ).toBe(`r${row}c${column}`);
    expect(
      data.rows[row + 29 - data.rowStart]?.[column + 9 - data.columnStart]
        ?.text,
    ).toBe(`r${row + 29}c${column + 9}`);
    const cells = data.rows.reduce((sum, row) => sum + row.length, 0);
    const bytes = new TextEncoder().encode(JSON.stringify(data)).length;
    maxCells = Math.max(maxCells, cells);
    maxBytes = Math.max(maxBytes, bytes);
    expect(cells).toBeLessThanOrEqual(2048);
    expect(bytes).toBeLessThan(200_000);
    const before = calls;
    expect(
      cache.useCached({
        rowStart: row,
        rowCount: 30,
        columnStart: column,
        columnCount: 10,
      }),
    ).toBe(true);
    await cache.load(request);
    expect(calls).toBe(before);
  }
  expect(calls).toBe(1000);
  cache.reset();
  expect(cache.data).toBeNull();
  expect(
    cache.contains({
      rowStart: 0,
      rowCount: 1,
      columnStart: 0,
      columnCount: 1,
    }),
  ).toBe(false);
  console.info("M1.5 WindowCache serialized accounting (not JS heap)", {
    targets: 1000,
    calls,
    maxCells,
    maxBytes,
    afterReset: cache.data,
  });
});

it("coalesces 10000 scroll targets and rejects an outstanding old result after reset", async () => {
  let resolve!: () => void;
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let lastRequest: WindowRequest | undefined;
  const cache = new WindowCache(async (request) => {
    calls++;
    lastRequest = request;
    maxActive = Math.max(maxActive, ++active);
    await new Promise<void>((done) => {
      resolve = done;
    });
    active--;
    return block(request);
  });
  const first = cache.load({
    rowStart: 0,
    rowCount: 64,
    columnStart: 0,
    columnCount: 16,
  });
  for (let i = 1; i <= 10_000; i++) {
    void cache.load({
      rowStart: i * 90,
      rowCount: 64,
      columnStart: i % 984,
      columnCount: 16,
    });
  }
  expect(calls).toBe(1);
  resolve();
  // Drain the completed transport and cache continuation without wall-clock timers.
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toBe(2);
  expect(lastRequest?.rowStart).toBe(900_000);
  expect(cache.data).toBeNull();
  resolve();
  await first;
  expect(cache.data?.rowStart).toBe(900_000);
  expect(maxActive).toBe(1);

  const old = cache.load({
    rowStart: 100,
    rowCount: 64,
    columnStart: 0,
    columnCount: 16,
  });
  cache.reset();
  expect(cache.data).toBeNull();
  // A new result can be requested before the old IPC completes. Only its data
  // may be installed, and closing it must discard its own late response too.
  void cache.load({
    rowStart: 0,
    rowCount: 64,
    columnStart: 100,
    columnCount: 16,
  });
  resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(cache.data).toBeNull();
  expect(lastRequest?.columnStart).toBe(100);
  cache.reset();
  resolve();
  await old;
  expect(cache.data).toBeNull();
  expect(maxActive).toBe(1);
});
