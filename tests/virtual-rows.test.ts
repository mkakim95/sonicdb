import { describe, expect, it } from "vitest";
import {
  rowOffsets,
  scrollToRow,
  visibleRange,
} from "../src/metadata/virtualRows";

describe("drawing only the rows in view", () => {
  // A connection row, then object rows, with one that wraps.
  const offsets = rowOffsets([46, 25, 25, 50, 25, 25]);

  it("places every row after the ones above it, whatever their heights", () => {
    expect(offsets).toEqual([0, 46, 71, 96, 146, 171, 196]);
    expect(rowOffsets([])).toEqual([0]);
  });

  it("draws the rows that overlap the viewport, and no others", () => {
    // 60–120 px crosses rows 1, 2 and 3.
    expect(visibleRange(offsets, 60, 60, 0)).toEqual({ start: 1, end: 4 });
    // A row whose bottom is exactly the viewport's top is out of view.
    expect(visibleRange(offsets, 71, 25, 0)).toEqual({ start: 2, end: 3 });
    // The margin draws a little either side, and stops at the ends.
    expect(visibleRange(offsets, 60, 60, 30)).toEqual({ start: 0, end: 5 });
    expect(visibleRange(offsets, 0, 10_000, 400)).toEqual({ start: 0, end: 6 });
    expect(visibleRange(rowOffsets([]), 0, 500, 400)).toEqual({
      start: 0,
      end: 0,
    });
  });

  it("draws the last viewport when scrolled past the end", () => {
    // 196 px of rows in a 100 px view: the last view starts at 96.
    expect(visibleRange(offsets, 5000, 100, 0)).toEqual({ start: 3, end: 6 });
    // Rows shorter than the view are all drawn, from the top.
    expect(visibleRange(offsets, 5000, 1000, 0)).toEqual({ start: 0, end: 6 });
  });

  it("draws a bounded window of a hundred thousand rows", () => {
    const many = rowOffsets(Array(100_000).fill(25));
    const { start, end } = visibleRange(many, 1_000_000, 800, 400);
    expect(start).toBe(39_984);
    expect(end - start).toBe(64);
  });

  it("scrolls as little as possible to bring a row into view", () => {
    // Already in view: nothing moves.
    expect(scrollToRow(offsets, 2, 50, 100)).toBeNull();
    // Above the viewport: its top lines up with the viewport's.
    expect(scrollToRow(offsets, 1, 60, 100)).toBe(46);
    // Below: its bottom lines up with the viewport's.
    expect(scrollToRow(offsets, 4, 0, 100)).toBe(71);
    // Taller than the viewport: aligned by its top.
    expect(scrollToRow(offsets, 3, 0, 40)).toBe(96);
    expect(scrollToRow(offsets, 9, 0, 100)).toBeNull();
  });
});
