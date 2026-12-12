import {
  computed,
  ref,
  shallowRef,
  watch,
  onMounted,
  onBeforeUnmount,
  type Ref,
} from "vue";
import {
  resultApi,
  type ResultDescriptor,
  type ResultViewport,
  type ColumnDescriptor,
} from "./results";
import {
  columnAt,
  planWindow,
  WindowCache,
  ROW_HEIGHT,
  HEADER_HEIGHT,
  ROW_LABEL_WIDTH,
} from "./window";

/** Owns one bounded result window and retires it when its result changes. */
export function useResultViewport(
  props: { result: ResultDescriptor; setIndex: number },
  {
    host,
    columns,
    rowCount,
    displayCount,
    offsets,
    pinned,
    scrolledOrder,
    pinnedWidth,
    onMeasured,
    onReset,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    displayCount: Readonly<Ref<number>>;
    offsets: Readonly<Ref<readonly number[]>>;
    pinned: Readonly<Ref<readonly number[]>>;
    scrolledOrder: Readonly<Ref<readonly number[]>>;
    pinnedWidth: Readonly<Ref<number>>;
    onMeasured: () => void;
    onReset: () => void;
  },
) {
  const left = ref(0),
    top = ref(0),
    width = ref(900),
    height = ref(250);
  const data = shallowRef<ResultViewport | null>(null),
    error = ref("");
  // Only complete row and column boundaries invalidate the render window.
  // Native scrolling takes care of every pixel between those boundaries.
  const firstColumn = computed(() => columnAt(offsets.value, left.value));
  const lastColumn = computed(() =>
    columnAt(
      offsets.value,
      left.value +
        Math.max(0, width.value - ROW_LABEL_WIDTH - pinnedWidth.value),
    ),
  );
  const visibleColumns = computed<readonly number[]>((previous) => {
    const from = firstColumn.value;
    const through = lastColumn.value;
    const order = scrolledOrder.value;
    let lo = 0,
      hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (order[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    const next = order.slice(lo, lo + 32).filter((c) => c <= through);
    return previous?.length === next.length &&
      next.every((column, index) => column === previous[index])
      ? previous
      : next;
  });
  const rowStart = computed(() =>
    Math.max(
      0,
      Math.min(displayCount.value, Math.floor(top.value / ROW_HEIGHT)),
    ),
  );
  const rowEnd = computed(() =>
    Math.min(
      displayCount.value,
      rowStart.value +
        Math.min(
          64,
          Math.ceil(Math.max(0, height.value - HEADER_HEIGHT) / ROW_HEIGHT) + 1,
        ),
    ),
  );
  const columnRange = computed(() => {
    const drawn = visibleColumns.value;
    const columnStart = drawn[0] ?? 0;
    return {
      columnStart,
      columnEnd: Math.min(
        columns.value.length,
        columnStart + 32,
        (drawn[drawn.length - 1] ?? columnStart) + 1,
      ),
    };
  });
  // Staged inserts are part of the scrollable canvas. Only stored rows
  // belong to an IPC request, even when the window spans both kinds.
  const storedEnd = computed(() => Math.min(rowCount.value, rowEnd.value));
  const storedVisible = computed(() => {
    const start = rowStart.value;
    const end = storedEnd.value;
    if (start >= end) return null;
    return { rowStart: start, rowEnd: end, ...columnRange.value };
  });
  const rows = computed(() =>
    Array.from(
      { length: rowEnd.value - rowStart.value },
      (_, i) => rowStart.value + i,
    ),
  );
  const fetchWindow: ConstructorParameters<typeof WindowCache>[0] = (r) =>
    resultApi.viewport(
      props.result.resultId,
      props.setIndex,
      r.rowStart,
      r.rowCount,
      r.columnStart,
      r.columnCount,
    );
  const cache = new WindowCache(fetchWindow, () => {
    data.value = cache.data;
    error.value = cache.error;
  });
  const pinnedCaches = new Map<number, WindowCache>();
  const pinnedRevision = ref(0);

  function refreshPinned(v: NonNullable<typeof storedVisible.value>) {
    const extraColumns = [
      ...pinned.value,
      ...visibleColumns.value.filter((c) => c >= v.columnEnd),
    ];
    for (const [column, window] of pinnedCaches) {
      if (extraColumns.includes(column)) continue;
      window.reset();
      pinnedCaches.delete(column);
    }
    for (const column of extraColumns) {
      if (column >= v.columnStart && column < v.columnEnd) continue;
      let window = pinnedCaches.get(column);
      if (!window) {
        window = new WindowCache(fetchWindow, () => {
          pinnedRevision.value++;
        });
        pinnedCaches.set(column, window);
      }
      const guard = {
        rowStart: Math.max(0, v.rowStart - 4),
        rowCount:
          Math.min(rowCount.value, v.rowEnd + 4) - Math.max(0, v.rowStart - 4),
        columnStart: column,
        columnCount: 1,
      };
      if (!window.useCached(guard)) {
        const rowStart = Math.max(0, v.rowStart - 16);
        void window.load({
          ...guard,
          rowStart,
          rowCount: Math.min(rowCount.value, v.rowEnd + 24) - rowStart,
        });
      }
    }
  }

  function reset() {
    cache.reset();
    for (const window of pinnedCaches.values()) window.reset();
    pinnedCaches.clear();
  }

  function invalidate() {
    reset();
    onReset();
    refresh();
  }

  function refresh() {
    const v = storedVisible.value;
    if (!v || !columns.value.length || props.result.status === "evicted")
      return;
    const start = Math.max(0, v.rowStart - 4),
      col = Math.max(0, v.columnStart - 1);
    const guard = {
      rowStart: start,
      rowCount: Math.min(rowCount.value, v.rowEnd + 4) - start,
      columnStart: col,
      columnCount: Math.min(columns.value.length, v.columnEnd + 1) - col,
    };
    if (!cache.useCached(guard))
      void cache.load(planWindow(v, rowCount.value, columns.value.length));
    refreshPinned(v);
  }
  function scroll() {
    if (host.value) {
      left.value = host.value.scrollLeft;
      top.value = host.value.scrollTop;
    }
  }
  watch([storedVisible, rowCount, pinned, visibleColumns], refresh);
  watch(
    [() => props.result.resultId, () => props.setIndex],
    () => {
      reset();
      onReset();
      top.value = left.value = 0;
      if (host.value) host.value.scrollTop = host.value.scrollLeft = 0;
      refresh();
    },
    { immediate: true },
  );
  watch(
    () => props.result.status,
    (status) => {
      if (status === "evicted") reset();
      else refresh();
    },
  );
  let observer: ResizeObserver | undefined;
  onMounted(() => {
    observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        width.value = rect.width;
        height.value = rect.height;
        if (rect.width && rect.height) onMeasured();
      }
    });
    if (host.value) observer.observe(host.value);
    refresh();
  });
  onBeforeUnmount(() => {
    observer?.disconnect();
    reset();
  });
  function cell(row: number, column: number) {
    const block = data.value;
    const regular =
      block?.rows[row - block.rowStart]?.[column - block.columnStart];
    if (regular) return regular;
    void pinnedRevision.value;
    const extra = pinnedCaches.get(column)?.data;
    return extra?.rows[row - extra.rowStart]?.[0];
  }

  function cachedColumnValues(column: number) {
    const cells = [];
    for (const block of [data.value, pinnedCaches.get(column)?.data]) {
      if (!block) continue;
      const index = column - block.columnStart;
      if (index < 0 || index >= (block.rows[0]?.length ?? 0)) continue;
      for (const row of block.rows) {
        const cell = row[index];
        if (cell) cells.push(cell);
      }
    }
    return cells;
  }

  return {
    cachedColumnValues,
    error,
    rowStart,
    rows,
    width,
    visibleColumns,
    scroll,
    cell,
    invalidate,
  };
}
