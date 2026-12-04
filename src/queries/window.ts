import type { ResultViewport } from "./results";
import { resultErrorText } from "./resultError";
export const ROW_HEIGHT = 28;
export const HEADER_HEIGHT = 34;
export const ROW_LABEL_WIDTH = 72;
/** Keep visible cells in place, including a wide column spanning the viewport. */
export function nearestScrollOffset(
  offset: number,
  span: number,
  start: number,
  size: number,
): number {
  if (span <= 0) return offset;
  if (size >= span)
    return Math.max(start, Math.min(offset, start + size - span));
  return Math.max(start + size - span, Math.min(offset, start));
}
export interface VisibleRange {
  rowStart: number;
  rowEnd: number;
  columnStart: number;
  columnEnd: number;
}
export interface WindowRequest {
  rowStart: number;
  rowCount: number;
  columnStart: number;
  columnCount: number;
}
export function columnWidth(type: string): number {
  if (/bool/i.test(type)) return 96;
  if (/date|time/i.test(type)) return 240;
  if (/int|numeric|decimal|float|double|real/i.test(type)) return 176;
  return 224;
}
export function columnAt(offsets: readonly number[], x: number): number {
  let low = 0,
    high = Math.max(0, offsets.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (offsets[mid]! <= x) low = mid;
    else high = mid - 1;
  }
  return Math.min(low, Math.max(0, offsets.length - 2));
}
export function planWindow(
  visible: VisibleRange,
  rows: number,
  columns: number,
): WindowRequest {
  const columnCount = Math.min(
    columns,
    64,
    Math.floor(2048 / Math.max(1, visible.rowEnd - visible.rowStart)),
    Math.max(16, visible.columnEnd - visible.columnStart + 8),
  );
  const rowCount = columnCount
    ? Math.min(
        rows,
        200,
        Math.floor(2048 / columnCount),
        Math.max(64, visible.rowEnd - visible.rowStart + 24),
      )
    : 0;
  return {
    rowStart: Math.max(
      0,
      Math.min(
        rows - rowCount,
        visible.rowStart -
          Math.floor((rowCount - (visible.rowEnd - visible.rowStart)) / 2),
      ),
    ),
    rowCount,
    columnStart: Math.max(
      0,
      Math.min(
        columns - columnCount,
        visible.columnStart -
          Math.floor(
            (columnCount - (visible.columnEnd - visible.columnStart)) / 2,
          ),
      ),
    ),
    columnCount,
  };
}
function covers(a: WindowRequest, b: WindowRequest): boolean {
  return (
    a.rowStart <= b.rowStart &&
    a.columnStart <= b.columnStart &&
    a.rowStart + a.rowCount >= b.rowStart + b.rowCount &&
    a.columnStart + a.columnCount >= b.columnStart + b.columnCount
  );
}
/** One cache block + one IPC. Fast scrolls replace the queued target, never append requests. */
export class WindowCache {
  data: ResultViewport | null = null;
  error = "";
  private cached: WindowRequest | null = null;
  private generation = 0;
  private queued: { request: WindowRequest; generation: number } | null = null;
  private worker: Promise<void> | null = null;
  constructor(
    private fetch: (r: WindowRequest) => Promise<ResultViewport>,
    private changed = () => {},
  ) {}
  contains(request: WindowRequest) {
    return !!this.cached && covers(this.cached, request);
  }
  useCached(request: WindowRequest): boolean {
    if (!this.contains(request)) return false;
    this.generation++;
    this.queued = null;
    return true;
  }
  reset() {
    this.generation++;
    this.queued = null;
    this.cached = null;
    this.data = null;
    this.error = "";
    this.changed();
  }
  load(request: WindowRequest): Promise<void> {
    if (this.useCached(request)) return this.worker ?? Promise.resolve();
    this.queued = { request, generation: this.generation };
    if (!this.worker)
      this.worker = this.drain().finally(() => {
        this.worker = null;
      });
    return this.worker;
  }
  private async drain() {
    while (this.queued) {
      const target = this.queued;
      this.queued = null;
      try {
        const data = await this.fetch(target.request);
        if (target.generation === this.generation && !this.queued) {
          this.data = data;
          this.cached = target.request;
          this.error = "";
          this.changed();
        }
      } catch (error) {
        if (target.generation === this.generation && !this.queued) {
          this.error = resultErrorText(
            error,
            "Could not load results. Try again.",
          );
          this.changed();
        }
      }
    }
  }
}
