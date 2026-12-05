import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

/** The row remains the keyboard destination when its overflow button disappears. */
export function menuOpener(event: MouseEvent | KeyboardEvent) {
  const button = event.currentTarget as HTMLElement;
  return (
    button
      .closest(".tree-slot")
      ?.querySelector<HTMLElement>("[role=treeitem]") ?? button
  );
}

/** Clamp a fixed popup to the visual viewport even when the workbench is zoomed. */
export function contextPosition(
  element: HTMLElement,
  at: { x: number; y: number },
  margin = 4,
) {
  // Older WKWebView versions report zoomed DOM rectangles and innerWidth in
  // different units. Measure the viewport-sized root in the same units as the menu.
  const viewport = document.documentElement.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const scale = box.width / element.offsetWidth || 1;
  return {
    x:
      Math.max(margin, Math.min(at.x, viewport.right - box.width - margin)) /
      scale,
    y:
      Math.max(margin, Math.min(at.y, viewport.bottom - box.height - margin)) /
      scale,
  };
}
/**
 * What a popup menu owes over a row of buttons, shared by the sidebar's `+`
 * and a folder's own context menu: one open item at a time, a focus ring over
 * the items that are actually drawn, Escape and a click elsewhere closing it,
 * and the focus handed back to whatever the menu was opened from.
 *
 * `returnFocus` names that element, because the two menus are opened from
 * different things — a button, and the tree row that was right-clicked.
 */
export function useMenu(returnFocus: () => HTMLElement | null | undefined) {
  const root = ref<HTMLElement | null>(null);
  const menu = ref<HTMLElement | null>(null);
  const open = ref(false);
  /** The engines, open beside their item rather than under it. */
  const sub = ref(false);

  /** Arrow navigation stays inside the currently focused menu level. */
  function items(
    level = document.activeElement?.closest('[role="menu"]'),
  ): HTMLElement[] {
    if (!level || !menu.value?.contains(level)) level = menu.value;
    return [
      ...(level?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
    ].filter(
      (item) =>
        item.closest("[role=menu]") === level &&
        !item.matches(':disabled, [aria-disabled="true"]'),
    );
  }

  function move(step: number) {
    const list = items();
    if (!list.length) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    list[
      at < 0
        ? step < 0
          ? list.length - 1
          : 0
        : (at + step + list.length) % list.length
    ]?.focus();
  }

  async function openMenu(focusFirst = true) {
    sub.value = false;
    open.value = true;
    await nextTick();
    if (focusFirst) items(menu.value)[0]?.focus();
  }

  /** Closing returns the focus the menu took, unless it went somewhere itself. */
  function closeMenu(restoreFocus = true) {
    open.value = false;
    sub.value = false;
    if (restoreFocus) returnFocus()?.focus();
  }

  /** Measure in viewport pixels, then convert to the zoomed menu coordinates. */
  function positionSubmenu() {
    const parent = menu.value;
    const panel = parent?.querySelector<HTMLElement>(".submenu");
    const anchor = parent?.querySelector<HTMLElement>(
      "[aria-haspopup=menu][aria-expanded=true]",
    );
    if (!parent || !panel || !anchor) return;
    const box = parent.getBoundingClientRect(),
      item = anchor.getBoundingClientRect();
    const scale = box.width / (parent.offsetWidth || box.width) || 1;
    panel.style.maxHeight = `${(window.innerHeight - 8) / scale}px`;
    panel.style.maxWidth = `${(window.innerWidth - 8) / scale}px`;
    const size = panel.getBoundingClientRect();
    const x =
      box.right + size.width < window.innerWidth - 4
        ? box.right - 2
        : Math.max(
            4,
            Math.min(
              box.left - size.width + 2,
              window.innerWidth - size.width - 4,
            ),
          );
    const y = Math.max(
      4,
      Math.min(item.top - 5, window.innerHeight - size.height - 4),
    );
    panel.style.left = `${(x - box.left) / scale - parent.clientLeft}px`;
    panel.style.top = `${(y - box.top) / scale - parent.clientTop}px`;
  }
  watch(sub, positionSubmenu, { flush: "post" });
  onMounted(() => window.addEventListener("resize", positionSubmenu));
  onBeforeUnmount(() => window.removeEventListener("resize", positionSubmenu));
  async function openSub() {
    sub.value = true;
    await nextTick();
    menu.value
      ?.querySelector<HTMLElement>(".submenu [role^=menuitem]")
      ?.focus();
  }

  function closeSub(focus?: HTMLElement | null) {
    sub.value = false;
    focus?.focus();
  }

  /** Escape leaves one level at a time rather than the whole menu at once. */
  function onEscape(parentItem?: HTMLElement | null) {
    if (sub.value) closeSub(parentItem);
    else closeMenu();
  }

  /** A click anywhere else is a dismissal, and takes no focus with it. */
  function onPointerDown(event: PointerEvent) {
    if (open.value && !root.value?.contains(event.target as Node))
      closeMenu(false);
  }

  /** Tabbing out of the menu closes it where it stands, focus already gone. */
  function onFocusOut(event: FocusEvent) {
    const next = event.relatedTarget as Node | null;
    if (open.value && next && !root.value?.contains(next)) closeMenu(false);
  }

  onMounted(() => document.addEventListener("pointerdown", onPointerDown));
  onBeforeUnmount(() =>
    document.removeEventListener("pointerdown", onPointerDown),
  );

  return {
    root,
    menu,
    open,
    sub,
    move,
    openMenu,
    closeMenu,
    openSub,
    positionSubmenu,
    closeSub,
    onEscape,
    onFocusOut,
  };
}
