import {
  computed,
  onBeforeUnmount,
  onMounted,
  shallowRef,
  type Ref,
} from "vue";
import { rowOffsets, scrollToRow, visibleRange } from "./virtualRows";

/** How far past the viewport rows are drawn, so a short scroll needs no render. */
const MARGIN_PX = 400;

export interface VirtualRowsOptions<T> {
  rows: Readonly<Ref<readonly T[]>>;
  /** Stable across renders: a row's measured height is remembered by it. */
  key: (row: T) => string;
  /**
   * A row's shape, which stands for its height until it has been measured:
   * the first row of a kind that is measured sets the estimate for the rest.
   */
  kind: (row: T) => string;
  /** Heights to assume before any row of a kind has been measured. */
  estimates: Record<string, number>;
  /** The scrolling element the rows are drawn in. */
  host: Readonly<Ref<HTMLElement | null>>;
}

/**
 * Draw only the rows in or near the viewport of `host`, and stand the rest in
 * with two spacers. Each drawn row is measured as it renders, so rows of any
 * height scroll to where they are; a row never drawn is assumed to be as tall
 * as the last one of its kind.
 */
export function useVirtualRows<T>(options: VirtualRowsOptions<T>) {
  const { rows, key, kind, estimates, host } = options;
  const top = shallowRef(0);
  const viewport = shallowRef(0);
  /** Bumped when a measurement changes, which is all that moves the layout. */
  const measurements = shallowRef(0);
  const measured = new Map<string, number>();
  const byKind = new Map<string, number>();

  const offsets = computed(() => {
    void measurements.value;
    return rowOffsets(
      rows.value.map((row) => {
        const known = measured.get(key(row));
        if (known !== undefined) return known;
        const shape = kind(row);
        return byKind.get(shape) ?? estimates[shape] ?? 24;
      }),
    );
  });
  // The same range object while the drawn rows do not change, so a scroll
  // that stays inside the margin re-renders nothing.
  const range = computed<{ start: number; end: number }>((previous) => {
    const next = visibleRange(
      offsets.value,
      top.value,
      viewport.value,
      MARGIN_PX,
    );
    return previous &&
      previous.start === next.start &&
      previous.end === next.end
      ? previous
      : next;
  });
  /** The rows to draw, each with its index in the whole list. */
  const drawn = computed(() => {
    const { start, end } = range.value;
    return rows.value
      .slice(start, end)
      .map((row, offset) => ({ row, index: start + offset }));
  });
  const before = computed(() => offsets.value[range.value.start] ?? 0);
  const after = computed(() => {
    const all = offsets.value;
    return (all[all.length - 1] ?? 0) - (all[range.value.end] ?? 0);
  });

  const observed = new Map<string, Element>();
  const shapes = new WeakMap<Element, { key: string; kind: string }>();
  const refs = new Map<string, (element: unknown) => void>();
  let observer: ResizeObserver | undefined;

  function settle(entries: ResizeObserverEntry[]) {
    let changed = false;
    for (const entry of entries) {
      if (entry.target === host.value) {
        viewport.value = entry.contentRect.height;
        continue;
      }
      const shape = shapes.get(entry.target);
      if (!shape || observed.get(shape.key) !== entry.target) continue;
      const height =
        entry.borderBoxSize?.[0]?.blockSize ??
        entry.target.getBoundingClientRect().height;
      // A row that is not laid out, such as one in a hidden sidebar, says
      // nothing about its height.
      if (!height) continue;
      byKind.set(shape.kind, height);
      if (Math.abs((measured.get(shape.key) ?? -1) - height) > 0.5) {
        measured.set(shape.key, height);
        changed = true;
      }
    }
    if (changed) measurements.value++;
  }

  /**
   * The ref for a drawn row's element. One function per key, so a row that
   * stays drawn is not unobserved and observed again on every render.
   */
  function measure(row: T): (element: unknown) => void {
    const id = key(row);
    let ref = refs.get(id);
    if (!ref) {
      const shape = { key: id, kind: kind(row) };
      ref = (element: unknown) => {
        const previous = observed.get(id);
        if (element instanceof Element) {
          if (previous === element) return;
          if (previous) observer?.unobserve(previous);
          observed.set(id, element);
          shapes.set(element, shape);
          observer?.observe(element);
        } else if (previous) {
          observer?.unobserve(previous);
          observed.delete(id);
          refs.delete(id);
        }
      };
      refs.set(id, ref);
    }
    return ref;
  }

  function onScroll() {
    if (host.value) top.value = host.value.scrollTop;
  }

  /** Scroll as little as possible to bring row `index` into view. */
  function scrollToIndex(index: number) {
    const element = host.value;
    if (!element) return;
    const target = scrollToRow(
      offsets.value,
      index,
      element.scrollTop,
      viewport.value || element.clientHeight,
    );
    if (target === null) return;
    element.scrollTop = target;
    top.value = element.scrollTop;
  }

  onMounted(() => {
    observer = new ResizeObserver(settle);
    if (host.value) {
      viewport.value = host.value.clientHeight;
      observer.observe(host.value);
    }
    // Rows drawn before the observer existed are measured now.
    for (const element of observed.values()) observer.observe(element);
  });
  onBeforeUnmount(() => {
    observer?.disconnect();
    observer = undefined;
  });

  return { drawn, before, after, measure, onScroll, scrollToIndex };
}
