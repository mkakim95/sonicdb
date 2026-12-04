import { computed, ref, watch, type Ref } from "vue";
import type { ResultViewport } from "./results";
import {
  columnWidths,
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
    return {
      name: fontOf(head?.querySelector("strong"), "600 11px sans-serif"),
      type: fontOf(
        head?.querySelector(".grid-column-label > span"),
        "10px sans-serif",
      ),
      value: fontOf(host.value?.querySelector(".grid-cell"), "12px monospace"),
    };
  }
  function fitted(
    column: number,
    block: ResultViewport | null,
    font: ReturnType<typeof fonts>,
  ) {
    const info = columns.value[column]!;
    const header = Math.max(
      measure(info.name, font.name) + (sortable() ? 18 : 0),
      measure(info.nativeType, font.type),
    );
    const index = block ? column - block.columnStart : -1;
    const values: number[] = [];
    if (block && index >= 0)
      for (const row of block.rows) {
        const value = row[index];
        if (!value) continue;
        values.push(
          measure(value.isNull ? "NULL" : value.text || "(empty)", font.value) +
            // Room for the markers drawn beside a value, so fitting a column
            // does not clip the very sign that the value continues.
            (value.truncated ? 12 : 0) +
            (value.encoding === "hex" ? 28 : 0),
        );
      }
    return fitWidth(header, values);
  }

  function fit(column: number, block: ResultViewport | null) {
    resize(column, fitted(column, block, fonts()));
  }
  function fitAll(block: ResultViewport | null) {
    const measured: Record<number, number> = {},
      font = fonts();
    columns.value.forEach((_, i) => (measured[i] = fitted(i, block, font)));
    sized.value = columnWidths.writeMany(shape.value, measured);
  }
  return { widths, resize, fit, fitAll };
}
