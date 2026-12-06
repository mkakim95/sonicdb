import { nextTick, ref } from "vue";
import { formatCount } from "../formatCount";
import { resultErrorText } from "./resultError";
import { resultApi, type ResultDescriptor } from "./results";
import type { QueryOutputPanel } from "./useQueryAnalysis";

interface CellPosition {
  row: number;
  column: number;
}
export interface ResultSearchGrid {
  focusedCell(): CellPosition | null;
  reveal(row: number, column: number): void;
  focus(): void;
}

/** Search retained cells and reveal the match in the grid without loading them. */
export function useResultSearch(options: {
  result: () => ResultDescriptor | undefined;
  setIndex: () => number;
  hasData: () => boolean;
  previewing: () => boolean;
  panel: () => QueryOutputPanel;
  grid: () => ResultSearchGrid | null;
  input: () => Pick<HTMLInputElement, "focus" | "select"> | null;
  api?: Pick<typeof resultApi, "find">;
}) {
  const api = options.api ?? resultApi;
  const findOpen = ref(false);
  const findTerm = ref("");
  const findStatus = ref("");
  const found = ref<CellPosition | null>(null);
  let findToken = 0;
  let findDebounce: ReturnType<typeof setTimeout> | undefined;

  async function openFind(): Promise<boolean> {
    if (
      !options.hasData() ||
      options.previewing() ||
      options.panel() !== "results"
    )
      return false;
    findOpen.value = true;
    await nextTick();
    options.input()?.focus();
    options.input()?.select();
    return true;
  }

  function closeFind() {
    findOpen.value = false;
    findStatus.value = "";
    findToken++;
    clearTimeout(findDebounce);
    options.grid()?.focus();
  }

  /**
   * Enter searches past the focused cell, Shift-Enter searches before it,
   * and typing includes that cell so a longer term can keep the same match.
   */
  async function findNext(step: -1 | 0 | 1) {
    clearTimeout(findDebounce);
    const result = options.result();
    const setIndex = options.setIndex();
    const set = result?.sets[setIndex];
    const term = findTerm.value;
    if (!result || options.previewing() || !set || !term) {
      findStatus.value = "";
      return;
    }
    const width = set.columns.length;
    const from = options.grid()?.focusedCell() ?? found.value;
    const at = from ? from.row * width + from.column : step < 0 ? 0 : -1;
    const start = step === 0 ? Math.max(0, at) : at + step;
    const token = ++findToken;
    try {
      const hit = await api.find(
        result.resultId,
        setIndex,
        term,
        start,
        step < 0,
      );
      if (token !== findToken) return;
      if (!hit) {
        found.value = null;
        findStatus.value = "No matches";
        return;
      }
      found.value = { row: hit.row, column: hit.column };
      findStatus.value = `${formatCount(hit.index)} of ${formatCount(hit.matches)}`;
      options.grid()?.reveal(hit.row, hit.column);
    } catch (error) {
      if (token === findToken)
        findStatus.value = resultErrorText(
          error,
          "Could not search this result.",
        );
    }
  }

  function onFindInput(event: Event) {
    findTerm.value = (event.target as HTMLInputElement).value;
    resetSearch();
    if (findTerm.value) findDebounce = setTimeout(() => void findNext(0), 200);
  }

  function resetSearch() {
    findToken++;
    clearTimeout(findDebounce);
    found.value = null;
    findStatus.value = "";
  }

  return {
    findOpen,
    findTerm,
    findStatus,
    found,
    openFind,
    closeFind,
    findNext,
    onFindInput,
    resetSearch,
  };
}
