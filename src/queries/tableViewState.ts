import { reactive, toRaw } from "vue";
import type { PageState } from "./paging";
type Clauses = Pick<PageState, "filter" | "order">;
type TableView = { draft: Clauses; applied: Clauses };
const views = new WeakMap<PageState, TableView>();
export function tableView(page: PageState): TableView {
  const key = toRaw(page);
  let view = views.get(key);
  if (!view) {
    const applied = { filter: page.filter, order: page.order };
    view = reactive({ applied, draft: { ...applied } });
    views.set(key, view);
  }
  for (const field of ["filter", "order"] as const) {
    if (page[field] !== view.applied[field])
      view.draft[field] = view.applied[field] = page[field];
  }
  return view;
}
