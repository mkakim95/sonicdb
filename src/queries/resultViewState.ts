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
