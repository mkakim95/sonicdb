import { computed, nextTick, ref, type Ref } from "vue";
import type { SidebarRow } from "./sidebar";

interface KeyboardTree {
  rows: Readonly<Ref<readonly SidebarRow[]>>;
  drawn: Readonly<Ref<readonly { row: SidebarRow }[]>>;
  host: Ref<HTMLElement | null>;
  scrollToIndex: (index: number) => void;
  selectRow: (row: SidebarRow) => void;
  toggleRow: (row: SidebarRow) => void;
  openRow: (row: SidebarRow) => void;
}

/** One tab stop for a tree whose focused row may be outside its rendered window. */
export function useTreeKeyboard({
  rows,
  drawn,
  host,
  scrollToIndex,
  selectRow,
  toggleRow,
  openRow,
}: KeyboardTree) {
  const focusKey = ref("");
  const focusable = (row: SidebarRow) =>
    row.kind !== "object" || row.row.kind === "node";
  const tabStop = computed(
    () =>
      drawn.value.find(({ row }) => row.key === focusKey.value)?.row.key ??
      drawn.value.find(({ row }) => focusable(row))?.row.key,
  );
  const depth = (row: SidebarRow) =>
    row.kind === "folder"
      ? 0
      : row.kind === "connection"
        ? row.depth
        : row.row.depth;
  const itemPositions = computed(() => {
    const siblingSets: { size: number }[] = [];
    return rows.value.map((row) => {
      if (!focusable(row)) return;
      const level = depth(row);
      // A row starts a new group for its children. Its own siblings
      // share a count even when the virtual window draws only some of them.
      siblingSets.length = level + 1;
      const siblings = (siblingSets[level] ??= { size: 0 });
      return { siblings, position: ++siblings.size };
    });
  });
  function onRowFocus(row: SidebarRow, event: FocusEvent) {
    focusKey.value = row.key;
    // Selecting a different connection can reveal the search field and shift
    // the rows. Pointer focus must let the click or context-menu event finish.
    if ((event.currentTarget as HTMLElement).matches(":focus-visible"))
      selectRow(row);
  }
  async function focusIndex(index: number) {
    const row = rows.value[index];
    if (!row) return;
    focusKey.value = row.key;
    scrollToIndex(index);
    await nextTick();
    if (rows.value[index]?.key !== row.key) return;
    const item = host.value?.querySelector<HTMLElement>(
      `[data-tree-index="${index}"] [role=treeitem]`,
    );
    item?.focus({ preventScroll: true });
    if (item && item === document.activeElement) selectRow(row);
  }
  function treeKey(event: KeyboardEvent) {
    const item = event.target as HTMLElement;
    if (item.getAttribute("role") !== "treeitem") return;
    const index = Number(
      item.closest<HTMLElement>("[data-tree-index]")?.dataset.treeIndex,
    );
    const all = rows.value,
      row = all[index];
    if (!row || !focusable(row)) return;
    function next(
      start: number,
      step: number,
      accept: (r: SidebarRow) => boolean = focusable,
    ) {
      for (let i = start; i >= 0 && i < all.length; i += step)
        if (accept(all[i]!)) return i;
      return -1;
    }
    let to = -1;
    switch (event.key) {
      case "Home":
        to = next(0, 1);
        break;
      case "End":
        to = next(all.length - 1, -1);
        break;
      case "ArrowDown":
        to = next(index + 1, 1);
        break;
      case "ArrowUp":
        to = next(index - 1, -1);
        break;
      case "ArrowRight":
        if (item.getAttribute("aria-expanded") === "false") toggleRow(row);
        else if (
          item.getAttribute("aria-expanded") === "true" &&
          all[index + 1] &&
          depth(all[index + 1]!) > depth(row) &&
          focusable(all[index + 1]!)
        )
          to = index + 1;
        break;
      case "ArrowLeft":
        if (item.getAttribute("aria-expanded") === "true") toggleRow(row);
        else
          to = next(
            index - 1,
            -1,
            (r) => focusable(r) && depth(r) < depth(row),
          );
        break;
      case "Enter":
        openRow(row);
        break;
      default:
        return;
    }
    event.preventDefault();
    if (to >= 0) void focusIndex(to);
  }

  return { onRowFocus, itemPositions, tabStop, treeKey };
}
