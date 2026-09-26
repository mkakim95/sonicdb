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
    onReset,
  }: {
    host: Readonly<Ref<HTMLElement | null>>;
    columns: Readonly<Ref<readonly ColumnDescriptor[]>>;
    rowCount: Readonly<Ref<number>>;
    offsets: Readonly<Ref<readonly number[]>>;
    onReset: () => void;
  },
) {
  const left = ref(0),
    top = ref(0),
    width = ref(900),
    height = ref(250);
  const data = shallowRef<ResultViewport | null>(null),
    error = ref("");
  const visible = computed(() => {
    const rowStart = Math.max(
      0,
      Math.min(rowCount.value, Math.floor(top.value / ROW_HEIGHT)),
    );
    const columnStart = columnAt(offsets.value, left.value);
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
        columnAt(offsets.value, left.value + width.value - ROW_LABEL_WIDTH) + 1,
      ),
    };
  });
  const rows = computed(() =>
    Array.from(
      { length: Math.max(0, visible.value.rowEnd - visible.value.rowStart) },
      (_, i) => visible.value.rowStart + i,
    ),
  );
  const visibleColumns = computed(() =>
    Array.from(
      {
        length: Math.max(
          0,
          visible.value.columnEnd - visible.value.columnStart,
        ),
      },
      (_, i) => visible.value.columnStart + i,
    ),
  );
  const cache = new WindowCache(
    (r) =>
      resultApi.viewport(
        props.result.resultId,
        props.setIndex,
        r.rowStart,
        r.rowCount,
        r.columnStart,
        r.columnCount,
      ),
    () => {
      data.value = cache.data;
      error.value = cache.error;
    },
  );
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
  }
  function scroll() {
    if (host.value) {
      left.value = host.value.scrollLeft;
      top.value = host.value.scrollTop;
    }
  }
  watch(visible, refresh);
  watch(
    [() => props.result.resultId, () => props.setIndex],
    () => {
      cache.reset();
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
      if (status === "evicted") cache.reset();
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
    cache.reset();
  });
  function cell(row: number, column: number) {
    const block = data.value;
    return block?.rows[row - block.rowStart]?.[column - block.columnStart];
  }

  return { data, error, visible, rows, visibleColumns, scroll, cell };
}
