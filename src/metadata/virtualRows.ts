/**
 * The arithmetic of drawing only the rows in view, kept free of the DOM so it
 * can be tested on its own. Rows may differ in height: a connection row is two
 * lines, and a marker or an error can wrap.
 */

/**
 * Where each row starts: `offsets[i]` is the top of row `i`, and the last
 * entry, one past the rows, is the height of them all.
 */
export function rowOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < heights.length; i++)
    offsets[i + 1] = offsets[i]! + heights[i]!;
  return offsets;
}

/** The first row whose bottom lies below `y`: the row that holds `y`. */
function rowAt(offsets: readonly number[], y: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid + 1]! > y) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * The rows `[start, end)` that overlap the viewport, widened by `margin`
 * pixels on each side so a short scroll finds its rows already drawn.
 */
export function visibleRange(
  offsets: readonly number[],
  top: number,
  viewport: number,
  margin: number,
): { start: number; end: number } {
  const rows = offsets.length - 1;
  if (rows <= 0) return { start: 0, end: 0 };
  // A scroll position past the end — a branch above just collapsed, and the
  // browser has not clamped it yet — draws the last viewport, not nothing.
  const view = Math.max(0, Math.min(top, offsets[rows]! - viewport));
  const from = Math.max(0, view - margin);
  const to = view + viewport + margin;
  const start = Math.min(rows, rowAt(offsets, from));
  // A row that starts exactly where the view ends is out of it, as one that
  // ends exactly where it starts is.
  let end = rowAt(offsets, to);
  if (end < rows && offsets[end]! < to) end++;
  return { start, end: Math.max(start, end) };
}

/**
 * The scroll position that brings row `index` wholly into view by moving as
 * little as possible, or `null` when it already is. A row taller than the
 * viewport is aligned by its top.
 */
export function scrollToRow(
  offsets: readonly number[],
  index: number,
  top: number,
  viewport: number,
): number | null {
  const from = offsets[index];
  const to = offsets[index + 1];
  if (from === undefined || to === undefined) return null;
  if (from < top || to - from > viewport) return from;
  if (to > top + viewport) return to - viewport;
  return null;
}
