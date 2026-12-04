import { describe, expect, it, vi } from "vitest";
import {
  nearestScrollOffset,
  columnWidth,
  planWindow,
  WindowCache,
} from "../src/queries/window";
import type { ResultViewport } from "../src/queries/results";
const viewport = (start: number): ResultViewport => ({
  rowStart: start,
  columnStart: 0,
  rows: [
    [
      {
        text: String(start),
        isNull: false,
        truncated: false,
        encoding: "utf8",
      },
    ],
  ],
});
describe("bounded result window", () => {
  it("moves only the distance needed to reveal a cell", () => {
    expect(nearestScrollOffset(40, 100, 60, 28)).toBe(40);
    expect(nearestScrollOffset(40, 100, 30, 28)).toBe(30);
    expect(nearestScrollOffset(40, 100, 133, 28)).toBe(61);
    expect(nearestScrollOffset(40, 100, 150, 180)).toBe(150);
    expect(nearestScrollOffset(60, 100, 50, 180)).toBe(60);
  });

  it("shows a clear message when the stored result was evicted", async () => {
    const cache = new WindowCache(async () => {
      throw "Result data was evicted to keep memory bounded. Rerun the query.";
    });
    await cache.load({
      rowStart: 0,
      rowCount: 1,
      columnStart: 0,
      columnCount: 1,
    });
    expect(cache.error).toBe("Results were cleared. Run the query again.");
  });

  it("plans two-dimensional read ahead under backend cell limits for a million rows and 1000 columns", () => {
    const window = planWindow(
      { rowStart: 900_000, rowEnd: 900_030, columnStart: 800, columnEnd: 810 },
      1_000_000,
      1000,
    );
    expect(window.rowStart).toBeLessThan(900_000);
    expect(window.columnStart).toBeLessThan(800);
    expect(window.rowCount * window.columnCount).toBeLessThanOrEqual(2048);
    expect(window.rowStart + window.rowCount).toBeGreaterThanOrEqual(900_030);
    expect(window.columnStart + window.columnCount).toBeGreaterThanOrEqual(810);
    expect(columnWidth("UInt256")).toBeLessThan(columnWidth("String"));
  });
  it("uses a cached window without another IPC and rejects stale responses after reset", async () => {
    let calls = 0;
    let finish!: (v: ResultViewport) => void;
    const cache = new WindowCache(async () => {
      calls++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const request = {
      rowStart: 0,
      rowCount: 64,
      columnStart: 0,
      columnCount: 8,
    };
    const first = cache.load(request);
    finish(viewport(0));
    await first;
    await cache.load(request);
    expect(calls).toBe(1);
    const old = cache.load({ ...request, rowStart: 100 });
    cache.reset();
    finish(viewport(100));
    await old;
    expect(cache.data).toBeNull();
  });
  it("coalesces scroll requests to one active IPC and only the latest requested window", async () => {
    const pending: ((v: ResultViewport) => void)[] = [];
    const seen: number[] = [];
    const cache = new WindowCache(async (r) => {
      seen.push(r.rowStart);
      return new Promise((resolve) => pending.push(resolve));
    });
    const r = { rowStart: 0, rowCount: 64, columnStart: 0, columnCount: 8 };
    const first = cache.load(r);
    void cache.load({ ...r, rowStart: 100 });
    const last = cache.load({ ...r, rowStart: 200 });
    expect(seen).toEqual([0]);
    pending.shift()!(viewport(0));
    await vi.waitFor(() => expect(seen).toEqual([0, 200]));
    pending.shift()!(viewport(200));
    await Promise.all([first, last]);
    expect(cache.data?.rowStart).toBe(200);
  });
});

it("keeps a cached target when scrolling back while an obsolete request is in flight", async () => {
  let finish!: (v: ResultViewport) => void;
  const cache = new WindowCache(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const a = { rowStart: 0, rowCount: 64, columnStart: 0, columnCount: 8 };
  const first = cache.load(a);
  finish(viewport(0));
  await first;
  const old = cache.load({ ...a, rowStart: 100 });
  await cache.useCached(a);
  finish(viewport(100));
  await old;
  expect(cache.data?.rowStart).toBe(0);
});

it("reserves the full visible rectangle before adding read-ahead", () => {
  const r = planWindow(
    { rowStart: 100, rowEnd: 164, columnStart: 100, columnEnd: 132 },
    1000,
    1000,
  );
  expect(r.rowStart).toBeLessThanOrEqual(100);
  expect(r.rowStart + r.rowCount).toBeGreaterThanOrEqual(164);
  expect(r.columnStart).toBeLessThanOrEqual(100);
  expect(r.columnStart + r.columnCount).toBeGreaterThanOrEqual(132);
  expect(r.rowCount * r.columnCount).toBeLessThanOrEqual(2048);
});
