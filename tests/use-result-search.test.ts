import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { FoundCell, ResultDescriptor } from "../src/queries/results";
import {
  useResultSearch,
  type ResultSearchGrid,
} from "../src/queries/useResultSearch";

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const result: ResultDescriptor = {
  resultId: "result-1",
  status: "completed",
  sets: [
    {
      columns: ["id", "name", "status"].map((name) => ({
        name,
        nativeType: "text",
        nativeTypeId: 25,
        typeModifier: null,
        nullable: true,
        representation: "utf8",
      })),
      rowCount: 20,
    },
  ],
  rowsRetained: 20,
  retainedBytes: 120,
  limitReason: null,
};

interface SearchRequest {
  resultId: string;
  set: number;
  term: string;
  start: number;
  backward: boolean;
}

function mount(
  reply: (request: SearchRequest) => Promise<FoundCell | null> = async () => ({
    row: 4,
    column: 2,
    index: 2,
    matches: 5,
  }),
) {
  const selected = ref<ResultDescriptor | undefined>(result);
  const setIndex = ref(0);
  const hasData = ref(true);
  const previewing = ref(false);
  const panel = ref<"results" | "messages" | "analysis">("results");
  let focused: { row: number; column: number } | null = { row: 2, column: 1 };
  const revealed: { row: number; column: number }[] = [];
  let gridFocus = 0;
  let inputFocus = 0;
  let inputSelection = 0;
  const grid: ResultSearchGrid = {
    focusedCell: () => focused,
    reveal: (row, column) => revealed.push({ row, column }),
    focus: () => gridFocus++,
  };
  const requests: SearchRequest[] = [];
  const controller = useResultSearch({
    result: () => selected.value,
    setIndex: () => setIndex.value,
    hasData: () => hasData.value,
    previewing: () => previewing.value,
    panel: () => panel.value,
    grid: () => grid,
    input: () => ({
      focus: () => inputFocus++,
      select: () => inputSelection++,
    }),
    api: {
      find: (resultId, set, term, start, backward) => {
        const request = { resultId, set, term, start, backward };
        requests.push(request);
        return reply(request);
      },
    },
  });
  function type(term: string) {
    controller.onFindInput({ target: { value: term } } as unknown as Event);
  }
  return {
    ...controller,
    selected,
    setIndex,
    hasData,
    previewing,
    panel,
    requests,
    revealed,
    type,
    focusCell: (cell: typeof focused) => (focused = cell),
    focusCounts: () => ({ gridFocus, inputFocus, inputSelection }),
  };
}

describe("retained result search", () => {
  it("opens only for completed grid data and restores grid focus when closed", async () => {
    const view = mount();
    view.hasData.value = false;
    expect(await view.openFind()).toBe(false);
    view.hasData.value = true;
    view.previewing.value = true;
    expect(await view.openFind()).toBe(false);
    view.previewing.value = false;
    view.panel.value = "messages";
    expect(await view.openFind()).toBe(false);
    expect(view.focusCounts()).toEqual({
      gridFocus: 0,
      inputFocus: 0,
      inputSelection: 0,
    });
    view.panel.value = "results";
    expect(await view.openFind()).toBe(true);
    expect(view.findOpen.value).toBe(true);
    expect(view.focusCounts()).toEqual({
      gridFocus: 0,
      inputFocus: 1,
      inputSelection: 1,
    });
    view.closeFind();
    expect(view.findOpen.value).toBe(false);
    expect(view.focusCounts().gridFocus).toBe(1);
  });

  it("searches past the focused cell for Enter, before it for Shift-Enter, and includes it while typing", async () => {
    const view = mount();
    view.findTerm.value = "paid";
    await view.findNext(1);
    await view.findNext(-1);
    await view.findNext(0);
    expect(view.requests).toEqual([
      { resultId: "result-1", set: 0, term: "paid", start: 8, backward: false },
      { resultId: "result-1", set: 0, term: "paid", start: 6, backward: true },
      { resultId: "result-1", set: 0, term: "paid", start: 7, backward: false },
    ]);
    expect(view.findStatus.value).toBe("2 of 5");
    expect(view.revealed).toEqual([
      { row: 4, column: 2 },
      { row: 4, column: 2 },
      { row: 4, column: 2 },
    ]);
  });

  it("starts at the grid boundary without focus and continues from the last match", async () => {
    const view = mount();
    view.findTerm.value = "paid";
    view.focusCell(null);
    await view.findNext(-1);
    await view.findNext(1);
    expect(
      view.requests.map(({ start, backward }) => ({ start, backward })),
    ).toEqual([
      { start: -1, backward: true },
      { start: 15, backward: false },
    ]);
  });

  it("debounces the latest typed term for 200 milliseconds and an explicit search cancels the pending one", async () => {
    vi.useFakeTimers();
    const view = mount();
    view.type("pa");
    await vi.advanceTimersByTimeAsync(150);
    view.type("paid");
    await vi.advanceTimersByTimeAsync(199);
    expect(view.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.requests).toEqual([
      { resultId: "result-1", set: 0, term: "paid", start: 7, backward: false },
    ]);
    view.type("paid order");
    await view.findNext(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(view.requests.map(({ term, start }) => ({ term, start }))).toEqual([
      { term: "paid", start: 7 },
      { term: "paid order", start: 8 },
    ]);
  });

  it("lets only the newest request reveal a match or change its status", async () => {
    const replies: ((hit: FoundCell | null) => void)[] = [];
    const view = mount(() => new Promise((resolve) => replies.push(resolve)));
    view.findTerm.value = "paid";
    const first = view.findNext(1);
    view.findTerm.value = "refunded";
    const second = view.findNext(0);
    replies[1]({ row: 9, column: 1, index: 1, matches: 1 });
    await second;
    replies[0]({ row: 2, column: 2, index: 4, matches: 5 });
    await first;
    expect(view.found.value).toEqual({ row: 9, column: 1 });
    expect(view.findStatus.value).toBe("1 of 1");
    expect(view.revealed).toEqual([{ row: 9, column: 1 }]);
  });

  it("closing find cancels its debounce and ignores an outstanding response", async () => {
    vi.useFakeTimers();
    let resolve!: (hit: FoundCell | null) => void;
    const view = mount(() => new Promise((yes) => (resolve = yes)));
    view.findTerm.value = "paid";
    const pending = view.findNext(1);
    view.type("refunded");
    view.closeFind();
    resolve({ row: 9, column: 1, index: 1, matches: 1 });
    await pending;
    await vi.advanceTimersByTimeAsync(500);
    expect(view.findStatus.value).toBe("");
    expect(view.revealed).toEqual([]);
    expect(view.requests).toHaveLength(1);
  });

  it.each(["", "refunded"])(
    "ignores the outstanding match when the input changes to %j",
    async (term) => {
      vi.useFakeTimers();
      let resolve!: (hit: FoundCell | null) => void;
      const view = mount(() => new Promise((yes) => (resolve = yes)));
      view.type("paid");
      const pending = view.findNext(1);
      view.type(term);
      if (!term) await vi.advanceTimersByTimeAsync(250);
      resolve({ row: 9, column: 1, index: 1, matches: 1 });
      await pending;
      expect(view.findStatus.value).toBe("");
      expect(view.found.value).toBeNull();
      expect(view.revealed).toEqual([]);
    },
  );

  it("clears the match on no results and shows a native search refusal", async () => {
    let response: FoundCell | null = {
      row: 4,
      column: 2,
      index: 2,
      matches: 5,
    };
    let fail = false;
    const view = mount(async () => {
      if (fail) throw "Result was cleared.";
      return response;
    });
    view.findTerm.value = "paid";
    await view.findNext(1);
    response = null;
    await view.findNext(1);
    expect(view.found.value).toBeNull();
    expect(view.findStatus.value).toBe("No matches");
    fail = true;
    await view.findNext(1);
    expect(view.findStatus.value).toBe("Result was cleared.");
  });
});
