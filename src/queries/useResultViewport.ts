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
    offsets,
    pinned,
    scrolledOrder,
    pinnedWidth,
    onReset,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    offsets: Readonly<Ref<readonly number[]>>;
    pinned: Readonly<Ref<readonly number[]>>;
    scrolledOrder: Readonly<Ref<readonly number[]>>;
    pinnedWidth: Readonly<Ref<number>>;
    onReset: () => void;
  },
) {
  const left = ref(0),
    top = ref(0),
    width = ref(900),
    height = ref(250);
  const data = shallowRef<ResultViewport | null>(null),
    error = ref("");
  const visibleColumns = computed(() => {
    const from = columnAt(offsets.value, left.value);
    const through = columnAt(
      offsets.value,
      left.value +
        Math.max(0, width.value - ROW_LABEL_WIDTH - pinnedWidth.value),
    );
    const order = scrolledOrder.value;
    let lo = 0,
      hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (order[mid]! < from) lo = mid + 1;
      else hi = mid;
    }
    return order.slice(lo, lo + 32).filter((c) => c <= through);
  });
  const visible = computed(() => {
    const rowStart = Math.max(
      0,
      Math.min(rowCount.value, Math.floor(top.value / ROW_HEIGHT)),
    );
    const columnStart = visibleColumns.value[0] ?? 0;
    return {
      rowStart,
      rowEnd: Math.min(
        rowCount.value,
        rowStart +
          Math.min(
            64,
            Math.ceil(Math.max(0, height.value - HEADER_HEIGHT) / ROW_HEIGHT) +
              1,
          ),
      ),
      columnStart,
      columnEnd: Math.min(
        columns.value.length,
        columnStart + 32,
        (visibleColumns.value[visibleColumns.value.length - 1] ?? columnStart) +
          1,
      ),
    };
  });
  const rows = computed(() =>
    Array.from(
      { length: Math.max(0, visible.value.rowEnd - visible.value.rowStart) },
      (_, i) => visible.value.rowStart + i,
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

  function refreshPinned() {
    const extraColumns = [
      ...pinned.value,
      ...visibleColumns.value.filter((c) => c >= visible.value.columnEnd),
    ];
    for (const [column, window] of pinnedCaches) {
      if (extraColumns.includes(column)) continue;
      window.reset();
      pinnedCaches.delete(column);
    }
    const v = visible.value;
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
    if (
      !rowCount.value ||
      !columns.value.length ||
      props.result.status === "evicted"
    )
      return;
    const v = visible.value;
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
    refreshPinned();
  }
  function scroll() {
    if (host.value) {
      left.value = host.value.scrollLeft;
      top.value = host.value.scrollTop;
    }
  }
  watch([visible, pinned, visibleColumns], refresh);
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

  return {
    data,
    error,
    visible,
    rows,
    visibleColumns,
    scroll,
    cell,
    left,
    invalidate,
  };
}
