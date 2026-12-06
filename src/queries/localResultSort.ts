import { computed, shallowRef, toRaw, type ShallowRef } from "vue";
import { resultApi, type ResultDescriptor } from "./results";
import { resultErrorText } from "./resultError";

interface SortState {
  column: number | null;
  direction: "asc" | "desc" | "";
  busy: boolean;
  revision: number;
  error: string;
}

const states = new WeakMap<object, Map<number, ShallowRef<SortState>>>();

const pins = new WeakMap<object, Map<number, ShallowRef<number[]>>>();

const hidden = new WeakMap<object, Map<number, ShallowRef<number[]>>>();
export const resultHidden = (result: object, set: number) =>
  resultPins(result, set, hidden);
export function resultPins(result: object, set: number, store = pins) {
  result = toRaw(result);
  let bySet = store.get(result);
  if (!bySet) store.set(result, (bySet = new Map()));
  let pinned = bySet.get(set);
  if (!pinned) bySet.set(set, (pinned = shallowRef([])));
  return pinned;
}

function sortState(result: object, set: number) {
  result = toRaw(result);
  let bySet = states.get(result);
  if (!bySet) states.set(result, (bySet = new Map()));
  let state = bySet.get(set);
  if (!state)
    bySet.set(
      set,
      (state = shallowRef({
        column: null,
        direction: "",
        busy: false,
        revision: 0,
        error: "",
      })),
    );
  return state;
}

export function resultSortPending(result: object, set: number) {
  return sortState(result, set).value.busy;
}

export function useLocalResultSort(props: {
  result: ResultDescriptor;
  outcomeKey: object;
  setIndex: number;
}) {
  const current = computed(
    () => sortState(props.outcomeKey, props.setIndex).value,
  );
  async function cycle(column: number) {
    const resultId = props.result.resultId;
    const setIndex = props.setIndex;
    const state = sortState(props.outcomeKey, setIndex);
    const previous = state.value;
    if (previous.busy) return;
    const direction =
      previous.column !== column || !previous.direction
        ? "asc"
        : previous.direction === "asc"
          ? "desc"
          : "";
    state.value = { ...previous, busy: true, error: "" };
    try {
      await resultApi.sortRows(
        resultId,
        setIndex,
        direction ? column : undefined,
        direction === "desc",
      );
      state.value = {
        column: direction ? column : null,
        direction,
        revision: previous.revision + 1,
        busy: false,
        error: "",
      };
    } catch (error) {
      state.value = {
        ...previous,
        busy: false,
        error: resultErrorText(error, "Could not sort this result."),
      };
    }
  }
  return { current, cycle };
}
