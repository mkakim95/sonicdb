import { computed, ref, watch, type Ref } from "vue";
import type { ViewCell } from "./results";
import { resultValuePlaceholder } from "./resultValue";
import {
  columnWidths,
  CELL_PADDING,
  drawnWidths,
  fitWidth,
  shapeKey,
  type ColumnShape,
  type ColumnWidths,
} from "./columnSizing";

/** Persistent column widths and fitting against the cells already in memory. */
export function useResultColumnSizing(
  columns: Readonly<Ref<readonly ColumnShape[]>>,
  host: Readonly<Ref<HTMLElement | null>>,
  sortable: () => boolean,
  hasIndicator: (column: number) => boolean,
  constrainFits: (measured: Record<number, number>) => Record<number, number>,
) {
  /** Widths the user set for the shape on screen, read back from the store
   *  whenever the shape changes — which is how a dragged column is still that
   *  wide after a page, a sort, a re-run or a walk to another tab and back. */
  const sized = ref<ColumnWidths>({});
  const shape = computed(() => shapeKey(columns.value));
  watch(shape, (key) => (sized.value = columnWidths.read(key)), {
    immediate: true,
  });
  const widths = computed(() => drawnWidths(columns.value, sized.value));
  function resize(column: number, px: number) {
    sized.value = columnWidths.write(shape.value, column, px);
  }
  /** Text is measured in a canvas rather than by drawing it: a fit must not
   *  cost a layout pass per value, and the grid already holds every value it
   *  could show. */
  let ruler: CanvasRenderingContext2D | null | undefined;
  function measure(text: string, font: string): number {
    if (ruler === undefined)
      ruler = document.createElement("canvas").getContext("2d");
    if (!ruler) return text.length * 7;
    ruler.font = font;
    return ruler.measureText(text).width;
  }
  /** The fonts come from the drawn cells, so the stylesheet stays the one place
   *  that decides how the grid is typeset. */
  function fontOf(
    element: Element | null | undefined,
    fallback: string,
  ): string {
    if (!element) return fallback;
    const style = getComputedStyle(element);
    return `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  }
  /** Fits a column to the widest value the grid is holding for it. The window
   *  is a window: a wider value further down the relation is not measured,
   *  because it has not been read. */
  function fonts() {
    const head = host.value?.querySelector(".grid-column");
    const style = host.value && getComputedStyle(host.value);
    const inset = (property: string, fallback: number) =>
      parseFloat(style?.getPropertyValue(property) ?? "") || fallback;
    return {
      name: fontOf(head?.querySelector("strong"), "600 11px sans-serif"),
      type: fontOf(
        head?.querySelector(".grid-column-label > span"),
        "10px sans-serif",
      ),
      value: fontOf(host.value?.querySelector(".grid-cell"), "12px monospace"),
      start: inset("--grid-header-start", 9),
      control: inset("--grid-header-control-start", 24),
      end: inset("--grid-header-end", 9),
      indicator: inset("--grid-header-indicator-end", 18),
    };
  }
  function fitted(
    column: number,
    cells: readonly ViewCell[],
    font: ReturnType<typeof fonts>,
  ) {
    const info = columns.value[column]!;
    const hasControls = sortable();
    const padding =
      (hasControls ? font.control : font.start) +
      (hasControls || hasIndicator(column) ? font.indicator : font.end);
    const header =
      Math.max(
        measure(info.name, font.name),
        measure(info.nativeType, font.type),
      ) +
      padding +
      1 -
      CELL_PADDING;
    const values = cells.map(
      (value) =>
        measure(
          resultValuePlaceholder(value)?.label ??
            value.text.replace(/\r\n|\r|\n/g, " ↵ "),
          font.value,
        ) +
        // Keep room for the indicator that the value continues off-screen.
        (value.truncated ? 12 : 0) +
        (value.encoding === "hex" ? 28 : 0),
    );
    return fitWidth(header, values);
  }

  function fit(column: number, cells: readonly ViewCell[]) {
    sized.value = columnWidths.writeMany(
      shape.value,
      constrainFits({ [column]: fitted(column, cells, fonts()) }),
    );
  }
  function fitAll(cachedColumnValues: (column: number) => readonly ViewCell[]) {
    const measured: Record<number, number> = {},
      font = fonts();
    columns.value.forEach(
      (_, i) => (measured[i] = fitted(i, cachedColumnValues(i), font)),
    );
    sized.value = columnWidths.writeMany(shape.value, constrainFits(measured));
  }
  return { widths, resize, fit, fitAll };
}
