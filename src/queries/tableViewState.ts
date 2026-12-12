import { reactive, toRaw } from "vue";
import type { PageState } from "./paging";
type Clauses = Pick<PageState, "filter" | "order">;
export type TableView = {
  recent: string[];
  undo: string[];
  draft: Clauses;
  applied: Clauses;
};
const views = new WeakMap<PageState, TableView>();
export function tableView(page: PageState): TableView {
  const key = toRaw(page);
  let view = views.get(key);
  if (!view) {
    const applied = { filter: page.filter, order: page.order };
    view = reactive({
      recent: [] as string[],
      undo: [] as string[],
      applied,
      draft: { ...applied },
    });
    views.set(key, view);
  }
  for (const field of ["filter", "order"] as const) {
    if (page[field] !== view.applied[field])
      view.draft[field] = view.applied[field] = page[field];
  }
  return view;
}

export function recordUndo(view: TableView, text: string) {
  view.undo.push(text);
  if (view.undo.length > 10) view.undo.shift();
}
export function stageFilter(view: TableView, text: string) {
  if (view.draft.filter === text) return;
  recordUndo(view, view.draft.filter);
  view.draft.filter = text;
}
export function remember(view: TableView, filter: string) {
  if (filter)
    view.recent = [filter, ...view.recent.filter((x) => x !== filter)].slice(
      0,
      10,
    );
}
export function undoFilter(view: TableView) {
  const previous = view.undo.pop();
  if (previous !== undefined) view.draft.filter = previous;
}
