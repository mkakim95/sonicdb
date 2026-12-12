import type { QueryOutcome } from "./sessions";
import { toRaw } from "vue";
import type { GridSelection } from "./gridCopy";
type GridView = {
  resultId: string;
  revision: number;
  shape: string;
  top: number;
  left: number;
  selection: GridSelection | null;
};
const positions = new WeakMap<object, Map<number, GridView>>();
export function saveGrid(owner: object, set: number, value: GridView) {
  const key = toRaw(owner);
  const map = positions.get(key) ?? new Map<number, GridView>();
  map.set(set, value);
  positions.set(key, map);
}
export function readGrid(owner: object, set: number) {
  return positions.get(toRaw(owner))?.get(set);
}

// A streaming result gets a new outcome for each progress report and at completion.
// Share only the small position map, so no snapshot retains a previous outcome.
export function carryGridPositions(
  previous: QueryOutcome | undefined,
  next: QueryOutcome,
) {
  if (
    !previous ||
    previous.result.resultId !== next.result.resultId ||
    next.result.status === "evicted"
  )
    return;
  const map = positions.get(toRaw(previous));
  if (map) positions.set(toRaw(next), map);
}
